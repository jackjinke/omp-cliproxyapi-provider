import { isRecord } from "@oh-my-pi/pi-utils";

const LIVE_MODEL = "gpt-live-1.1-codex";
const CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SERVICE_ID = "omp-cliproxyapi-live";
const VOICE_ALIASES: Readonly<Record<string, string>> = {
  arbor: "fathom",
  spruce: "orbit",
  sol: "glimmer",
};

export interface LiveBridge {
  readonly endpoint: string;
  readonly owned: boolean;
  stop(): void;
}

interface SocketData {
  upstream: WebSocket;
  buffered: string[];
  closed?: { code: number; reason: string };
  downstream?: Bun.ServerWebSocket<SocketData>;
}

export function normalizeVoice(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const key = trimmed.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
  return VOICE_ALIASES[key] ?? key;
}

function bridgePort(root: string): number {
  let h = 2166136261;
  for (let i = 0; i < root.length; i++) h = Math.imul(h ^ root.charCodeAt(i), 16777619);
  return 49152 + ((h >>> 0) % 15000);
}

function parseCallId(location: string | null): string | undefined {
  const segment = location?.split(/[?#]/, 1)[0]?.split("/").filter(Boolean).at(-1);
  if (!segment) return undefined;
  try {
    const id = decodeURIComponent(segment);
    return CALL_ID_PATTERN.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function chunkUtf8(text: string, maxBytes = 500): string[] {
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes && i > start) {
      chunks.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += size;
    i += step;
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

function appendFrames(text: string, base: Record<string, unknown>): string[] {
  return chunkUtf8(text).map(chunk => JSON.stringify({ ...base, content: [{ type: "input_text", text: chunk }] }));
}

function formatInitialItems(items: unknown): string {
  if (!Array.isArray(items) || !items.length) return "";
  const lines: string[] = [];
  for (const item of items) {
    if (!isRecord(item) || !Array.isArray(item.content)) continue;
    const role = item.role === "assistant" ? "Assistant" : item.role === "user" ? "User" : undefined;
    if (!role) continue;
    const text = item.content
      .filter((c): c is { text: string } => isRecord(c) && typeof c.text === "string" && c.text.trim() !== "")
      .map(c => c.text.trim())
      .join("\n");
    if (text) lines.push(`${role}: ${text}`);
  }
  return lines.length ? `Earlier conversation:\n${lines.join("\n")}` : "";
}

// ChatGPT Frameless Bidi rejects `session.update` with instructions (`immutable_field_update`)
// and OMP custom-endpoint events (`session.state.update`, `response.speak`, `control.result`).
function translateClientMessage(raw: string): string[] {
  let msg: unknown;
  try { msg = JSON.parse(raw); } catch { return [raw]; }
  if (!isRecord(msg) || typeof msg.type !== "string") return [raw];
  switch (msg.type) {
    case "session.update": {
      const session = isRecord(msg.session) ? msg.session : undefined;
      if (!session) return [];
      const frames: string[] = [];
      if (typeof session.instructions === "string" && session.instructions.trim()) {
        frames.push(...appendFrames(session.instructions, { type: "session.context.append", channel: "commentary" }));
      }
      const prior = formatInitialItems(session.initial_items);
      if (prior) frames.push(...appendFrames(prior, { type: "session.context.append", channel: "commentary" }));
      return frames;
    }
    case "session.state.update":
    case "control.result":
      return [];
    case "response.speak": {
      if (typeof msg.text !== "string" || !msg.text.trim()) return [];
      if (typeof msg.delegation_item_id === "string" && msg.delegation_item_id) {
        return appendFrames(`"Agent Final Message":\n\n${msg.text}`, {
          type: "delegation.context.append",
          delegation_item_id: msg.delegation_item_id,
        });
      }
      return appendFrames(msg.text, { type: "session.context.append", channel: "speakable" });
    }
    default:
      return [raw];
  }
}

function wireCode(code?: number): number {
  return code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000;
}

function dialUpstream(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<SocketData> {
  const { promise, resolve, reject } = Promise.withResolvers<SocketData>();
  const upstream: WebSocket = Reflect.construct(WebSocket, [url, { headers }]);
  const data: SocketData = { upstream, buffered: [] };
  let settled = false;
  const finish = (err?: { status: number; message: string }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (err) reject(err);
    else resolve(data);
  };
  const onAbort = () => { upstream.close(1000, "aborted"); finish({ status: 499, message: "Aborted" }); };
  const timer = setTimeout(() => { upstream.close(1000, "timeout"); finish({ status: 504, message: "Sideband timeout" }); }, 15_000);
  timer.unref?.();
  if (signal.aborted) { onAbort(); return promise; }
  signal.addEventListener("abort", onAbort, { once: true });

  upstream.onopen = () => finish();
  upstream.onmessage = event => {
    if (typeof event.data !== "string") return;
    if (data.downstream?.readyState === WebSocket.OPEN) data.downstream.send(event.data);
    else if (!data.downstream) data.buffered.push(event.data);
  };
  upstream.onerror = event => {
    const detail = event instanceof ErrorEvent && event.message ? event.message : "sideband dial failed";
    const status = /Expected 101 status code: (\d{3})/.exec(detail)?.[1];
    finish({ status: status ? Number(status) : 502, message: detail });
  };
  upstream.onclose = event => {
    const code = wireCode(event.code);
    const reason = event.reason || "";
    if (!settled) return finish({ status: 502, message: `Sideband closed (${event.code})${reason ? `: ${reason}` : ""}` });
    data.closed = { code, reason };
    if (data.downstream?.readyState === WebSocket.OPEN) data.downstream.close(code, reason);
  };
  return promise;
}

async function isSameBridge(port: number, root: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) });
    if (!res.ok) return false;
    const body: unknown = await res.json();
    return isRecord(body) && body.service === SERVICE_ID && body.root === root;
  } catch {
    return false;
  }
}

function serveBridge(root: string, port: number): Bun.Server<SocketData> {
  const calls = new Map<string, Record<string, string>>();
  const active = new Set<WebSocket>();

  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/healthz") {
        return Response.json({ service: SERVICE_ID, root });
      }
      const auth = request.headers.get("authorization");

      if (request.method === "POST" && url.pathname === "/v1/realtime/calls") {
        const offer = await request.text();
        if (!offer.trim()) return new Response("Missing SDP offer", { status: 400 });
        const sessionId = crypto.randomUUID();
        const protoHeaders: Record<string, string> = {
          "OpenAI-Alpha": "quicksilver=v2",
          Originator: "Codex Desktop",
          "X-Session-Id": crypto.randomUUID(),
          "Session-Id": sessionId,
          "Thread-Id": sessionId,
        };
        const voice = normalizeVoice(url.searchParams.get("voice") ?? undefined);
        const session: Record<string, unknown> = {
          model: LIVE_MODEL,
          delegation: { type: "client" },
          ...(voice ? { audio: { output: { voice } } } : {}),
        };
        let upstream: Response;
        try {
          upstream = await fetch(`${root}/v1/live`, {
            method: "POST",
            headers: { ...(auth ? { Authorization: auth } : {}), "Content-Type": "application/json", Accept: "*/*", ...protoHeaders },
            body: JSON.stringify({ sdp: offer, session }),
            redirect: "error",
            signal: request.signal,
          });
        } catch (error) {
          return new Response(String(error), { status: 502 });
        }
        const body = await upstream.text();
        if (!upstream.ok) {
          return new Response(body, { status: upstream.status, headers: { "Content-Type": upstream.headers.get("content-type") || "text/plain" } });
        }
        const callId = parseCallId(upstream.headers.get("location"));
        if (!callId) return new Response("CLIProxyAPI live signaling returned no valid call ID", { status: 502 });
        if (calls.size >= 32) calls.delete(calls.keys().next().value!);
        calls.set(callId, protoHeaders);
        return new Response(body, {
          status: upstream.status,
          headers: { "Content-Type": "application/sdp", Location: `/v1/realtime/calls/${encodeURIComponent(callId)}` },
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/realtime") {
        const callId = url.searchParams.get("call_id")?.trim() ?? "";
        if (!CALL_ID_PATTERN.test(callId)) return new Response("Invalid call_id", { status: 400 });
        const protoHeaders = calls.get(callId) ?? { "OpenAI-Alpha": "quicksilver=v2", Originator: "Codex Desktop" };
        const wsUrl = new URL(`${root}/v1/live/${encodeURIComponent(callId)}`);
        wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
        let data: SocketData;
        try {
          data = await dialUpstream(wsUrl.toString(), { ...(auth ? { Authorization: auth } : {}), ...protoHeaders }, request.signal);
        } catch (error) {
          const status = isRecord(error) && typeof error.status === "number" ? error.status : 502;
          const message = isRecord(error) && typeof error.message === "string" ? error.message : String(error);
          return new Response(message, { status });
        }
        if (!srv.upgrade(request, { data })) {
          data.upstream.close(1000, "upgrade failed");
          return new Response("WebSocket upgrade required", { status: 426 });
        }
        calls.delete(callId);
        active.add(data.upstream);
        return undefined;
      }

      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.data.downstream = ws;
        for (const frame of ws.data.buffered) if (ws.readyState === WebSocket.OPEN) ws.send(frame);
        ws.data.buffered.length = 0;
        if (ws.data.closed) ws.close(ws.data.closed.code, ws.data.closed.reason);
      },
      message(ws, message) {
        if (typeof message !== "string" || ws.data.upstream.readyState !== WebSocket.OPEN) return;
        for (const frame of translateClientMessage(message)) ws.data.upstream.send(frame);
      },
      close(ws, code, reason) {
        active.delete(ws.data.upstream);
        if (ws.data.upstream.readyState === WebSocket.OPEN || ws.data.upstream.readyState === WebSocket.CONNECTING) {
          ws.data.upstream.close(wireCode(code), reason || "");
        }
      },
    },
  });
  server.unref();
  const stopServer = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    for (const upstream of active) try { upstream.close(1000, "bridge stopped"); } catch {}
    active.clear();
    calls.clear();
    return stopServer(closeActiveConnections);
  };
  return server;
}

// Share one loopback bridge per gateway root across OMP processes on this machine.
export async function ensureLiveBridge(root: string): Promise<LiveBridge> {
  const basePort = bridgePort(root);
  for (let offset = 0; offset < 8; offset++) {
    const port = basePort + offset;
    try {
      const server = serveBridge(root, port);
      return { endpoint: `${server.url.origin}/v1`, owned: true, stop: () => server.stop(true) };
    } catch {
      if (await isSameBridge(port, root)) {
        return { endpoint: `http://127.0.0.1:${port}/v1`, owned: false, stop() {} };
      }
    }
  }
  const server = serveBridge(root, 0);
  return { endpoint: `${server.url.origin}/v1`, owned: true, stop: () => server.stop(true) };
}
