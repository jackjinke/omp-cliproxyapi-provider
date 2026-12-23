import { expect, test } from "bun:test";
import { ensureLiveBridge, normalizeVoice } from "../src/live.ts";

const cpaKey = "synthetic-cpa-key";

interface UpstreamFrame {
  type: string;
  channel?: string;
  delegation_item_id?: string;
  content?: Array<{ type: string; text: string }>;
}

function stopBridgeProcess(bridge: { pid?: number; stop(): void }) {
  bridge.stop();
  if (bridge.pid && bridge.pid !== process.pid) {
    try { process.kill(bridge.pid, "SIGTERM"); } catch {}
  }
}

test("bridges OMP live.endpoint signaling and sideband messages to CLIProxyAPI /v1/live", async () => {
  const seenSignaling: { headers: Record<string, string>; body: unknown }[] = [];
  const seenSidebandHeaders: Record<string, string>[] = [];
  const receivedByUpstream: UpstreamFrame[] = [];
  const allUpstreamReceived = Promise.withResolvers<void>();
  const upstreamConnected = Promise.withResolvers<void>();
  let upstreamSocket: Bun.ServerWebSocket<unknown> | undefined;

  const cpa = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (request.headers.get("authorization") !== `Bearer ${cpaKey}`) {
        return new Response("unauthorized", { status: 401 });
      }
      if (request.method === "POST" && url.pathname === "/team/v1/live") {
        const headers: Record<string, string> = {};
        for (const name of ["content-type", "openai-alpha", "originator", "x-session-id", "session-id", "thread-id"]) {
          const value = request.headers.get(name);
          if (value) headers[name] = value;
        }
        seenSignaling.push({ headers, body: await request.json() });
        return new Response("v=0\r\no=codex-answer\r\n", {
          status: 201,
          headers: { "Content-Type": "application/sdp", Location: "/v1/live/rtc_call_42" },
        });
      }
      if (request.method === "GET" && url.pathname === "/team/v1/live/rtc_call_42") {
        const headers: Record<string, string> = {};
        for (const name of ["openai-alpha", "originator", "x-session-id", "session-id", "thread-id"]) {
          const value = request.headers.get(name);
          if (value) headers[name] = value;
        }
        seenSidebandHeaders.push(headers);
        if (server.upgrade(request)) return undefined;
        return new Response("upgrade failed", { status: 426 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        upstreamSocket = ws;
        upstreamConnected.resolve();
        ws.send(JSON.stringify({ type: "session.started", session: { id: "sess_live_1" } }));
      },
      message(_ws, message) {
        if (typeof message !== "string") return;
        receivedByUpstream.push(JSON.parse(message));
        if (receivedByUpstream.length >= 7) allUpstreamReceived.resolve();
      },
    },
  });

  const bridge = await ensureLiveBridge(`${cpa.url.origin}/team`);

  try {
    expect(bridge.pid).toBeDefined();
    expect(bridge.pid).not.toBe(process.pid);
    const voice = normalizeVoice("Sol");
    expect(voice).toBe("glimmer");

    const signalRes = await fetch(`${bridge.endpoint}/realtime/calls?voice=${voice}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cpaKey}`, "Content-Type": "application/sdp" },
      body: "v=0\r\no=omp-offer\r\n",
    });
    expect(signalRes.status).toBe(201);
    expect(await signalRes.text()).toBe("v=0\r\no=codex-answer\r\n");
    expect(signalRes.headers.get("location")).toBe("/v1/realtime/calls/rtc_call_42");
    expect(seenSignaling[0].headers["content-type"]).toBe("application/json");
    expect(seenSignaling[0].headers["openai-alpha"]).toBe("quicksilver=v2");
    expect(seenSignaling[0].headers["originator"]).toBe("Codex Desktop");
    expect(seenSignaling[0].body).toEqual({
      sdp: "v=0\r\no=omp-offer\r\n",
      session: {
        model: "gpt-live-1.1-codex",
        delegation: { type: "client" },
        audio: { output: { voice: "glimmer" } },
      },
    });

    // Upstream sideband should already be pre-dialed before OMP opens GET /v1/realtime.
    await upstreamConnected.promise;
    expect(seenSidebandHeaders).toHaveLength(1);
    expect(seenSidebandHeaders[0]["openai-alpha"]).toBe("quicksilver=v2");
    expect(seenSidebandHeaders[0]["x-session-id"]).toBe(seenSignaling[0].headers["x-session-id"]);

    const sidebandUrl = new URL(`${bridge.endpoint}/realtime?call_id=rtc_call_42`);
    sidebandUrl.protocol = "ws:";
    const downstreamEvents: unknown[] = [];
    const downstreamOpened = Promise.withResolvers<void>();
    const downstreamEventWait = Promise.withResolvers<void>();
    const ws: WebSocket = Reflect.construct(WebSocket, [
      sidebandUrl.toString(),
      { headers: { Authorization: `Bearer ${cpaKey}` } },
    ]);
    ws.onopen = () => downstreamOpened.resolve();
    ws.onmessage = event => {
      if (typeof event.data === "string") {
        downstreamEvents.push(JSON.parse(event.data));
        if (downstreamEvents.length >= 2) downstreamEventWait.resolve();
      }
    };
    await downstreamOpened.promise;

    // Round-trip to the bridge so any eager open() flush would have landed; `session.started`
    // must still be held until OMP sends `session.update`.
    expect((await fetch(new URL("/healthz", bridge.endpoint))).ok).toBe(true);
    expect(downstreamEvents).toEqual([]);

    const longInstructions = "你".repeat(200) + "🚀";
    ws.send(JSON.stringify({
      type: "session.update",
      session: {
        type: "realtime",
        instructions: longInstructions,
        delegation: { type: "client" },
        initial_items: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the bug" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
        ],
      },
    }));
    ws.send(JSON.stringify({ type: "session.state.update", state: "running_tools: bash" }));
    ws.send(JSON.stringify({ type: "control.result", call_id: "c1", output: "ok" }));
    ws.send(JSON.stringify({ type: "response.speak", text: "All tests pass.", delegation_item_id: "del_1" }));
    ws.send(JSON.stringify({ type: "response.speak", text: "Heads up." }));
    ws.send(JSON.stringify({
      type: "delegation.context.append",
      delegation_item_id: "del_2",
      channel: "commentary",
      content: [{ type: "input_text", text: "Running build" }],
    }));
    ws.send(JSON.stringify({ type: "session.close" }));

    upstreamSocket?.send(JSON.stringify({
      type: "delegation.created",
      item: { type: "delegation", target: "client", id: "del_9", content: [{ type: "input_text", text: "check git status" }] },
    }));
    await downstreamEventWait.promise;
    expect(downstreamEvents).toEqual([
      { type: "session.started", session: { id: "sess_live_1" } },
      {
        type: "delegation.created",
        item: { type: "delegation", target: "client", id: "del_9", content: [{ type: "input_text", text: "check git status" }] },
      },
    ]);

    await allUpstreamReceived.promise;
    const types = receivedByUpstream.map(frame => frame.type);
    expect(types).not.toContain("session.update");
    expect(types).not.toContain("session.state.update");
    expect(types).not.toContain("control.result");
    expect(types).not.toContain("response.speak");

    const commentaryTexts = receivedByUpstream
      .filter(frame => frame.type === "session.context.append" && frame.channel === "commentary")
      .map(frame => frame.content?.[0]?.text ?? "");
    for (const chunk of commentaryTexts) expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(500);
    expect(commentaryTexts.slice(0, 2).join("")).toBe(longInstructions);
    expect(commentaryTexts[2]).toBe("Earlier conversation:\nUser: Fix the bug\nAssistant: Done.");
    expect(receivedByUpstream.slice(3)).toEqual([
      {
        type: "delegation.context.append",
        delegation_item_id: "del_1",
        content: [{ type: "input_text", text: "\"Agent Final Message\":\n\nAll tests pass." }],
      },
      { type: "session.context.append", channel: "speakable", content: [{ type: "input_text", text: "Heads up." }] },
      {
        type: "delegation.context.append",
        delegation_item_id: "del_2",
        channel: "commentary",
        content: [{ type: "input_text", text: "Running build" }],
      },
      { type: "session.close" },
    ]);
    ws.close(1000, "done");
  } finally {
    stopBridgeProcess(bridge);
    cpa.stop(true);
  }
});

test("shares one detached bridge across clients, survives first client exit, and forwards errors/retries", async () => {
  let sidebandAttempts = 0;
  const cpa = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (request.headers.get("authorization") !== `Bearer ${cpaKey}`) {
        return new Response("unauthorized", { status: 401 });
      }
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/v1/live") {
        return new Response("v=0\r\n", {
          status: 201,
          headers: { "Content-Type": "application/sdp", Location: "/v1/live/rtc_shared_1" },
        });
      }
      if (request.method === "GET" && url.pathname === "/v1/live/rtc_shared_1") {
        sidebandAttempts++;
        if (sidebandAttempts === 1) return new Response("temporary failure", { status: 502 });
        if (server.upgrade(request)) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: { message() {} },
  });

  // Simulate two separate OMP callers: first client exits shortly after; second stays alive.
  const shortLived = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
  await shortLived.exited;
  const first = await ensureLiveBridge(cpa.url.origin, { clientPid: shortLived.pid, idleMs: 100 });
  const second = await ensureLiveBridge(cpa.url.origin, { clientPid: process.pid, idleMs: 100 });
  try {
    expect(first.pid).toBeDefined();
    expect(first.pid).not.toBe(process.pid);
    expect(second.endpoint).toBe(first.endpoint);
    expect(second.pid).toBe(first.pid);

    // Calling stop() on the first caller must NOT close the shared detached bridge.
    first.stop();

    const unauth = await fetch(`${second.endpoint}/realtime/calls`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "Content-Type": "application/sdp" },
      body: "v=0\r\n",
    });
    expect(unauth.status).toBe(401);

    const okRes = await fetch(`${second.endpoint}/realtime/calls`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cpaKey}`, "Content-Type": "application/sdp" },
      body: "v=0\r\n",
    });
    expect(okRes.status).toBe(201);

    const wsUrl = new URL(`${second.endpoint}/realtime?call_id=rtc_shared_1`);
    wsUrl.protocol = "ws:";
    const wrongAuth = Promise.withResolvers<string>();
    const wsBad: WebSocket = Reflect.construct(WebSocket, [wsUrl.toString(), { headers: { Authorization: "Bearer wrong" } }]);
    wsBad.onerror = event => wrongAuth.resolve(event instanceof ErrorEvent ? event.message : "error");
    expect(await wrongAuth.promise).toContain("401");

    const failed = Promise.withResolvers<string>();
    const ws1: WebSocket = Reflect.construct(WebSocket, [wsUrl.toString(), { headers: { Authorization: `Bearer ${cpaKey}` } }]);
    ws1.onerror = event => failed.resolve(event instanceof ErrorEvent ? event.message : "error");
    expect(await failed.promise).toContain("502");

    const opened = Promise.withResolvers<void>();
    const ws2: WebSocket = Reflect.construct(WebSocket, [wsUrl.toString(), { headers: { Authorization: `Bearer ${cpaKey}` } }]);
    ws2.onopen = () => opened.resolve();
    await opened.promise;
    expect(sidebandAttempts).toBe(2);
    ws2.close(1000, "done");
  } finally {
    stopBridgeProcess(first);
    cpa.stop(true);
  }
});
