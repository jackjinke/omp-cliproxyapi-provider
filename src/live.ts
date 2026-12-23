const LIVE_MODEL = "gpt-live-1.1-codex";
const CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SERVICE_ID = "omp-cliproxyapi-live";
const BRIDGE_VERSION = 2;
const PREDIAL_TTL_MS = 30_000;
const FLUSH_FALLBACK_MS = 250;
const VOICE_ALIASES: Readonly<Record<string, string>> = {
  arbor: "fathom",
  spruce: "orbit",
  sol: "glimmer",
};

export interface LiveBridge {
  readonly endpoint: string;
  readonly pid?: number;
  stop(): void;
}

interface SocketData {
  upstream: WebSocket;
  buffered: string[];
  closed?: { code: number; reason: string };
  downstream?: Bun.ServerWebSocket<SocketData>;
  ready?: boolean;
  flushTimer?: Timer;
}

interface Predial {
  auth: string | null;
  abort: AbortController;
  promise: Promise<SocketData>;
  reapTimer: Timer;
  data?: SocketData;
  claimed: boolean;
}

interface PendingCall {
  protoHeaders: Record<string, string>;
  predial?: Predial;
}

function flushDownstream(ws: Bun.ServerWebSocket<SocketData>) {
  if (ws.data.flushTimer) {
    clearTimeout(ws.data.flushTimer);
    ws.data.flushTimer = undefined;
  }
  ws.data.ready = true;
  for (const frame of ws.data.buffered) {
    if (ws.readyState === WebSocket.OPEN) ws.send(frame);
  }
  ws.data.buffered.length = 0;
  if (ws.data.closed && ws.readyState === WebSocket.OPEN) {
    ws.close(ws.data.closed.code, ws.data.closed.reason);
  }
}

function cancelPredial(predial: Predial) {
  clearTimeout(predial.reapTimer);
  if (predial.claimed) return;
  predial.claimed = true;
  predial.abort.abort();
  const upstream = predial.data?.upstream;
  if (upstream && (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING)) {
    upstream.close(1000, "unclaimed");
  }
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
    if (!item || typeof item !== "object" || !("content" in item) || !Array.isArray(item.content)) continue;
    const roleVal = "role" in item ? item.role : undefined;
    const role = roleVal === "assistant" ? "Assistant" : roleVal === "user" ? "User" : undefined;
    if (!role) continue;
    const parts: string[] = [];
    for (const part of item.content) {
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string" && part.text.trim()) {
        parts.push(part.text.trim());
      }
    }
    if (parts.length) lines.push(`${role}: ${parts.join("\n")}`);
  }
  return lines.length ? `Earlier conversation:\n${lines.join("\n")}` : "";
}

// ChatGPT Frameless Bidi rejects `session.update` with instructions (`immutable_field_update`)
// and OMP custom-endpoint events (`session.state.update`, `response.speak`, `control.result`).
function translateClientMessage(raw: string): string[] {
  let msg: unknown;
  try { msg = JSON.parse(raw); } catch { return [raw]; }
  if (!msg || typeof msg !== "object" || !("type" in msg) || typeof msg.type !== "string") return [raw];
  switch (msg.type) {
    case "session.update": {
      const session = "session" in msg && msg.session && typeof msg.session === "object" ? msg.session : undefined;
      if (!session) return [];
      const frames: string[] = [];
      if ("instructions" in session && typeof session.instructions === "string" && session.instructions.trim()) {
        frames.push(...appendFrames(session.instructions, { type: "session.context.append", channel: "commentary" }));
      }
      const prior = "initial_items" in session ? formatInitialItems(session.initial_items) : "";
      if (prior) frames.push(...appendFrames(prior, { type: "session.context.append", channel: "commentary" }));
      return frames;
    }
    case "session.state.update":
    case "control.result":
      return [];
    case "response.speak": {
      const text = "text" in msg && typeof msg.text === "string" ? msg.text : "";
      if (!text.trim()) return [];
      const delegationId = "delegation_item_id" in msg && typeof msg.delegation_item_id === "string" ? msg.delegation_item_id : "";
      if (delegationId) {
        return appendFrames(`"Agent Final Message":\n\n${text}`, {
          type: "delegation.context.append",
          delegation_item_id: delegationId,
        });
      }
      return appendFrames(text, { type: "session.context.append", channel: "speakable" });
    }
    default:
      return [raw];
  }
}

function wireCode(code?: number): number {
  return code === 1000 || code === 1001 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000;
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
    if (data.ready && data.downstream?.readyState === WebSocket.OPEN) data.downstream.send(event.data);
    else data.buffered.push(event.data);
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
    if (data.downstream?.readyState === WebSocket.OPEN) flushDownstream(data.downstream);
  };
  return promise;
}

function startPredial(root: string, callId: string, auth: string | null, protoHeaders: Record<string, string>): Predial {
  const wsUrl = new URL(`${root}/v1/live/${encodeURIComponent(callId)}`);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  const abort = new AbortController();
  const promise = dialUpstream(wsUrl.toString(), { ...(auth ? { Authorization: auth } : {}), ...protoHeaders }, abort.signal);
  const predial: Predial = {
    auth,
    abort,
    promise,
    reapTimer: setTimeout(() => cancelPredial(predial), PREDIAL_TTL_MS),
    claimed: false,
  };
  predial.reapTimer.unref?.();
  promise.then(
    data => {
      if (predial.claimed && abort.signal.aborted) {
        if (data.upstream.readyState === WebSocket.OPEN || data.upstream.readyState === WebSocket.CONNECTING) {
          data.upstream.close(1000, "unclaimed");
        }
        return;
      }
      predial.data = data;
    },
    () => {},
  );
  return predial;
}

function parsePid(raw: string | null | undefined): number | undefined {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 1 ? n : undefined;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error && typeof error === "object" && "code" in error && error.code === "ESRCH");
  }
}

async function probeBridge(port: number, root: string, clientPid?: number): Promise<number | undefined> {
  const query = clientPid ? `?pid=${clientPid}` : "";
  try {
    const res = await fetch(`http://127.0.0.1:${port}/healthz${query}`, { signal: AbortSignal.timeout(500) });
    if (!res.ok) return undefined;
    const body: unknown = await res.json();
    if (
      body && typeof body === "object"
      && "service" in body && body.service === SERVICE_ID
      && "version" in body && body.version === BRIDGE_VERSION
      && "root" in body && body.root === root
    ) {
      return "pid" in body && typeof body.pid === "number" ? body.pid : 0;
    }
  } catch {}
  return undefined;
}

function serveBridge(root: string, port: number, options?: { idleMs?: number; initialPid?: number }): Bun.Server<SocketData> {
  const calls = new Map<string, PendingCall>();
  const active = new Set<WebSocket>();
  const clients = new Set<number>();
  if (options?.initialPid) clients.add(options.initialPid);
  let lastActivity = Date.now();

  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port,
    async fetch(request, srv) {
      lastActivity = Date.now();
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/healthz") {
        const pid = parsePid(url.searchParams.get("pid"));
        if (pid) clients.add(pid);
        return Response.json({ service: SERVICE_ID, version: BRIDGE_VERSION, root, pid: process.pid });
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
        if (calls.size >= 32) {
          const oldestKey = calls.keys().next().value!;
          const oldest = calls.get(oldestKey);
          if (oldest?.predial) cancelPredial(oldest.predial);
          calls.delete(oldestKey);
        }
        // Pre-dial the upstream sideband while OMP negotiates WebRTC ICE so GET /v1/realtime
        // upgrades over loopback immediately instead of adding a remote RTT while oai-events is open.
        calls.set(callId, { protoHeaders, predial: startPredial(root, callId, auth, protoHeaders) });
        return new Response(body, {
          status: upstream.status,
          headers: { "Content-Type": "application/sdp", Location: `/v1/realtime/calls/${encodeURIComponent(callId)}` },
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/realtime") {
        const callId = url.searchParams.get("call_id")?.trim() ?? "";
        if (!CALL_ID_PATTERN.test(callId)) return new Response("Invalid call_id", { status: 400 });
        const entry = calls.get(callId);
        const protoHeaders = entry?.protoHeaders ?? { "OpenAI-Alpha": "quicksilver=v2", Originator: "Codex Desktop" };
        const wsUrl = new URL(`${root}/v1/live/${encodeURIComponent(callId)}`);
        wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
        let data: SocketData | undefined;
        const predial = entry?.predial && !entry.predial.claimed && entry.predial.auth === auth ? entry.predial : undefined;
        if (predial && entry) {
          entry.predial = undefined;
          predial.claimed = true;
          clearTimeout(predial.reapTimer);
          const onAbort = () => predial.abort.abort();
          if (request.signal.aborted) onAbort();
          else request.signal.addEventListener("abort", onAbort, { once: true });
          try {
            const candidate = await predial.promise;
            if (request.signal.aborted) {
              if (candidate.upstream.readyState === WebSocket.OPEN || candidate.upstream.readyState === WebSocket.CONNECTING) {
                candidate.upstream.close(1000, "aborted");
              }
              return new Response("Aborted", { status: 499 });
            }
            if (!candidate.closed && candidate.upstream.readyState === WebSocket.OPEN) {
              data = candidate;
            }
          } catch (error) {
            const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : 502;
            const message = error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : String(error);
            return new Response(message, { status });
          } finally {
            request.signal.removeEventListener("abort", onAbort);
          }
        }
        if (!data) {
          try {
            data = await dialUpstream(wsUrl.toString(), { ...(auth ? { Authorization: auth } : {}), ...protoHeaders }, request.signal);
          } catch (error) {
            const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : 502;
            const message = error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : String(error);
            return new Response(message, { status });
          }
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
      idleTimeout: 0,
      open(ws) {
        lastActivity = Date.now();
        ws.data.downstream = ws;
        if (ws.data.closed) {
          flushDownstream(ws);
          return;
        }
        // Hold upstream frames (e.g. `session.started`) until OMP sends its initial `session.update`
        // (immediately before setting LiveTransport.#state = "connected"), with a short fallback.
        ws.data.flushTimer = setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) flushDownstream(ws);
        }, FLUSH_FALLBACK_MS);
        ws.data.flushTimer.unref?.();
      },
      message(ws, message) {
        lastActivity = Date.now();
        if (typeof message === "string" && ws.data.upstream.readyState === WebSocket.OPEN) {
          for (const frame of translateClientMessage(message)) ws.data.upstream.send(frame);
        }
        if (!ws.data.ready) flushDownstream(ws);
      },
      close(ws, code, reason) {
        lastActivity = Date.now();
        if (ws.data.flushTimer) {
          clearTimeout(ws.data.flushTimer);
          ws.data.flushTimer = undefined;
        }
        active.delete(ws.data.upstream);
        if (ws.data.upstream.readyState === WebSocket.OPEN || ws.data.upstream.readyState === WebSocket.CONNECTING) {
          ws.data.upstream.close(wireCode(code), reason || "");
        }
      },
    },
  });

  let sweep: Timer | undefined;
  const idleMs = options?.idleMs;
  if (idleMs && idleMs > 0) {
    sweep = setInterval(() => {
      for (const pid of clients) if (!pidAlive(pid)) clients.delete(pid);
      if (active.size === 0 && clients.size === 0 && Date.now() - lastActivity >= idleMs) {
        clearInterval(sweep);
        server.stop(true);
        process.exit(0);
      }
    }, Math.min(idleMs, 30_000));
  } else {
    server.unref();
  }

  const stopServer = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    clearInterval(sweep);
    for (const call of calls.values()) if (call.predial) cancelPredial(call.predial);
    for (const upstream of active) try { upstream.close(1000, "bridge stopped"); } catch {}
    active.clear();
    calls.clear();
    return stopServer(closeActiveConnections);
  };
  return server;
}

async function spawnWorker(root: string, port: number, clientPid: number, idleMs: number): Promise<number | undefined> {
  const child = Bun.spawn([process.execPath, import.meta.path, root, String(port), String(clientPid), String(idleMs)], {
    env: { ...process.env, BUN_BE_BUN: "1" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  child.unref();

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const pid = await probeBridge(port, root, clientPid);
    if (pid !== undefined) return pid;
    if (child.exitCode !== null) return await probeBridge(port, root, clientPid);
    await Bun.sleep(25);
  }
  return undefined;
}

// Share one detached loopback bridge per gateway root across OMP processes on this machine.
// Exits automatically once all registered OMP clients have exited and no live calls remain.
export async function ensureLiveBridge(
  root: string,
  options?: { clientPid?: number; idleMs?: number },
): Promise<LiveBridge> {
  const clientPid = options?.clientPid ?? process.pid;
  const idleMs = options?.idleMs ?? 30_000;
  const basePort = bridgePort(root);
  for (let offset = 0; offset < 8; offset++) {
    const port = basePort + offset;
    const existing = await probeBridge(port, root, clientPid);
    if (existing !== undefined) {
      return { endpoint: `http://127.0.0.1:${port}/v1`, pid: existing || undefined, stop() {} };
    }
    const started = await spawnWorker(root, port, clientPid, idleMs);
    if (started !== undefined) {
      return { endpoint: `http://127.0.0.1:${port}/v1`, pid: started || undefined, stop() {} };
    }
  }
  const server = serveBridge(root, 0);
  return { endpoint: `${server.url.origin}/v1`, pid: process.pid, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const [root, rawPort, rawClientPid, rawIdleMs] = Bun.argv.slice(2);
  const port = Number(rawPort);
  if (!root || !Number.isSafeInteger(port) || port < 0 || port > 65535) process.exit(1);
  const idleMs = Number(rawIdleMs);
  let server: Bun.Server<SocketData>;
  try {
    server = serveBridge(root, port, {
      initialPid: parsePid(rawClientPid),
      idleMs: Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 30_000,
    });
  } catch {
    process.exit(2);
  }
  const shutdown = () => {
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
