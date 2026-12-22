import { expect, test } from "bun:test";
import { connect } from "../src/omp.ts";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

const key = "synthetic-test-key";

function host() {
  const providers = new Map<string, ProviderConfig>();
  return {
    providers,
    registerProvider(name: string, config: ProviderConfig) {
      providers.set(name, { ...providers.get(name), ...config });
    },
    unregisterProvider(name: string) { providers.delete(name); },
  };
}

test("one gateway key supplies native routes, compaction endpoints and no per-provider network discovery", async () => {
  const api = host();
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push(request.url);
    if (request.headers.get("authorization") !== `Bearer ${key}`) return new Response(null, { status: 401 });
    return Response.json({ models: [
      { slug: "claude-opus-4-6" }, { slug: "gpt-6.3-astra" }, { slug: "gemini-2.5-pro" }, { slug: "deepseek-chat" },
    ] });
  } });
  try {
    const root = `${server.url.origin}/team`;
    const refresh = connect(api, root, key, 1000, {});
    const [first, second] = await Promise.all([refresh(), refresh()]);
    expect(first).toEqual(second);
    expect([...api.providers.keys()].sort()).toEqual(["anthropic", "deepseek", "google", "openai-codex"]);
    const claude = api.providers.get("anthropic")!;
    expect(claude.models?.[0]).toMatchObject({ api: "anthropic-messages", baseUrl: root,
      remoteCompaction: { enabled: false } });
    const codex = api.providers.get("openai-codex")!;
    expect(codex.models?.[0]).toMatchObject({ api: "openai-codex-responses", baseUrl: `${root}/backend-api`,
      remoteCompaction: { enabled: true, endpoint: `${root}/backend-api/codex/responses/compact`,
        v2StreamingEnabled: true, v2Endpoint: `${root}/backend-api/codex/responses` },
      compat: { supportsVideoRead: true } });
    expect(api.providers.get("google")?.models?.[0]).toMatchObject({ api: "google-generative-ai", baseUrl: `${root}/v1beta` });
    expect(api.providers.get("deepseek")?.models?.[0]).toMatchObject({ api: "openai-completions", baseUrl: `${root}/v1` });
    expect(requests).toEqual([`${root}/v1/models?client_version=pi`]);
  } finally { server.stop(true); }
});

test("a failed refresh retains the last providers; a successful refresh removes stale models and providers", async () => {
  const api = host();
  const replies = [
    Response.json({ data: [{ id: "claude-opus-4-6" }, { id: "gpt-5" }, { id: "pool/opaque", owned_by: "openai" }] }),
    new Response(null, { status: 503 }), Response.json({ error: "not a catalog" }),
    Response.json({ data: [{ id: "claude-sonnet-4-6" }, { id: "glm-5" }] }), Response.json({ data: [] }),
  ];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => replies.shift()! });
  try {
    const refresh = connect(api, server.url.origin, key, 1000, {});
    await refresh();
    await expect(refresh()).rejects.toThrow("503");
    await expect(refresh()).rejects.toThrow();
    expect(api.providers.get("openai-codex")?.models?.[0].id).toBe("gpt-5");
    expect(api.providers.get("cliproxyapi")?.models?.map(m => m.id)).toEqual(["pool/opaque"]);
    expect(api.providers.has("openai")).toBe(false);
    await refresh();
    expect([...api.providers.keys()].sort()).toEqual(["anthropic", "zai"]);
    expect(api.providers.get("anthropic")?.models?.map(m => m.id)).toEqual(["claude-sonnet-4-6"]);
    await refresh();
    expect(api.providers.size).toBe(0);
  } finally { server.stop(true); }
});

test.each(["headers", "body"])("timeout while waiting for %s leaves unrelated providers alone", async stage => {
  const api = host();
  api.providers.set("google", { baseUrl: "https://my-endpoint" });
  const release = Promise.withResolvers<Response>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    if (stage === "headers") return release.promise;
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"models":[')); } }));
  } });
  try {
    await expect(connect(api, server.url.origin, key, 50, {})()).rejects.toThrow();
    expect([...api.providers]).toEqual([["google", { baseUrl: "https://my-endpoint" }]]);
  } finally { release.resolve(Response.json({ data: [] })); server.stop(true); }
});
