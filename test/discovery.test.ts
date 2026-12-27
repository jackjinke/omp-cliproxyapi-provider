import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import cliproxyapiOmpExtension from "../src/index.ts";
import { connect, sameModelRoute, staleProviders } from "../src/omp.ts";

const key = "synthetic-test-key";

function host() {
  const providers = new Map<string, ProviderConfig>();
  const registerCalls: string[] = [];
  return {
    providers,
    registerCalls,
    registerProvider(name: string, config: ProviderConfig) {
      registerCalls.push(name);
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
    const gateway = connect(api, root, key, 1000, {});
    const [first, second] = await Promise.all([gateway.refresh(), gateway.refresh()]);
    expect(first.providers).toEqual(second.providers);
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
    const gateway = connect(api, server.url.origin, key, 1000, {});
    await gateway.refresh();
    await expect(gateway.refresh()).rejects.toThrow("503");
    await expect(gateway.refresh()).rejects.toThrow();
    expect(api.providers.get("openai-codex")?.models?.[0].id).toBe("gpt-5");
    expect(api.providers.get("cliproxyapi")?.models?.map(m => m.id)).toEqual(["pool/opaque"]);
    expect(api.providers.has("openai")).toBe(false);
    await gateway.refresh();
    expect([...api.providers.keys()].sort()).toEqual(["anthropic", "zai"]);
    expect(api.providers.get("anthropic")?.models?.map(m => m.id)).toEqual(["claude-sonnet-4-6"]);
    await gateway.refresh();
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
    await expect(connect(api, server.url.origin, key, 50, {}).refresh()).rejects.toThrow();
    expect([...api.providers]).toEqual([["google", { baseUrl: "https://my-endpoint" }]]);
  } finally { release.resolve(Response.json({ data: [] })); server.stop(true); }
});

test("disk cache hydrates warm startups without network and skips unchanged provider re-registrations", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "omp-cpa-cache-"));
  let calls = 0;
  let models = [{ slug: "claude-opus-4-6" }, { slug: "deepseek-chat" }];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    calls++;
    return Response.json({ models });
  } });
  try {
    // Cold boot fetches and writes cache.
    const coldApi = host();
    const cold = connect(coldApi, server.url.origin, key, 1000, {}, { cacheDir });
    expect(cold.loadCache()).toBeUndefined();
    const first = await cold.refresh();
    expect([...first.changed].sort()).toEqual(["anthropic", "deepseek"]);
    expect(calls).toBe(1);

    // Warm boot hydrates from cache with zero network requests.
    const warmApi = host();
    const warm = connect(warmApi, server.url.origin, key, 1000, {}, { cacheDir });
    const cached = warm.loadCache();
    expect(cached).toBeDefined();
    expect([...warmApi.providers.keys()].sort()).toEqual(["anthropic", "deepseek"]);
    expect(calls).toBe(1);

    // Unchanged refresh does not re-register any providers.
    const countAfterCache = warmApi.registerCalls.length;
    const same = await warm.refresh();
    expect(same.changed).toEqual([]);
    expect(warmApi.registerCalls.length).toBe(countAfterCache);

    // Changed refresh updates only the changed/removed providers.
    models = [{ slug: "claude-sonnet-4-6" }, { slug: "deepseek-chat" }];
    const updated = await warm.refresh();
    expect(updated.changed).toEqual(["anthropic"]);
    expect(warmApi.providers.get("anthropic")?.models?.map(m => m.id)).toEqual(["claude-sonnet-4-6"]);
  } finally {
    server.stop(true);
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("placeholder registration keeps OMP eager on cold-boot failure and cleans up after refresh", async () => {
  const api = host();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json({ models: [{ slug: "claude-opus-4-6" }] });
  } });
  try {
    const gateway = connect(api, server.url.origin, key, 1000, {});
    gateway.registerPlaceholder();
    expect(api.providers.has("cliproxyapi")).toBe(true);
    expect(api.providers.get("cliproxyapi")?.models).toEqual([]);

    const result = await gateway.refresh();
    expect(result.changed).toEqual(["anthropic"]);
    expect(api.providers.has("cliproxyapi")).toBe(false);
    expect(api.providers.has("anthropic")).toBe(true);
  } finally { server.stop(true); }
});

test("staleProviders and sameModelRoute ignore object identity and OMP context tiers while catching real diffs", async () => {
  const api = host();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json({ models: [
      { slug: "claude-opus-4-6", context_window: 1_000_000, max_output_tokens: 32000 },
      { slug: "deepseek-chat", context_window: 128_000, max_output_tokens: 8192 },
    ] });
  } });
  try {
    const gateway = connect(api, server.url.origin, key, 1000, {});
    const { groups } = await gateway.refresh();
    const claudeExpected = groups.get("anthropic")![0];
    const deepseekExpected = groups.get("deepseek")![0];

    // Registry holds distinct cloned instances, OMP-capped standard contextWindow (with tiers), and extra compat keys.
    const claudeRegistryModel = {
      ...claudeExpected,
      contextWindow: 200_000,
      compat: { ...claudeExpected.compat, supportsDeveloperRole: false },
    };
    const deepseekRegistryModel = { ...deepseekExpected };
    const registry = {
      getProviderModels(provider: string) {
        if (provider === "anthropic") return [claudeRegistryModel];
        if (provider === "deepseek") return [deepseekRegistryModel];
        return [];
      },
      contextWindowTiers(model: { id: string }) {
        return model.id === "claude-opus-4-6" ? { standard: 200_000, extended: 1_000_000 } : undefined;
      },
      fitContextWindow(model: typeof claudeRegistryModel) {
        return model.id === "claude-opus-4-6" ? { ...model, contextWindow: 1_000_000 } : model;
      },
    };

    expect(staleProviders(registry as never, groups)).toEqual([]);

    // Same route with distinct object instance and extended context window must NOT trigger setModel.
    const activeExtended = { ...claudeRegistryModel, contextWindow: 1_000_000 };
    expect(sameModelRoute(activeExtended as never, claudeRegistryModel as never, registry as never, {} as never)).toBe(true);

    // Bundled vendor URL MUST trigger setModel.
    const bundled = { ...claudeRegistryModel, baseUrl: "https://api.anthropic.com" };
    expect(sameModelRoute(bundled as never, claudeRegistryModel as never, registry as never, {} as never)).toBe(false);

    // Stale OMP SQLite cache (different model or baseUrl) MUST be reported by staleProviders.
    const staleRegistry = {
      ...registry,
      getProviderModels(provider: string) {
        if (provider === "anthropic") return [{ ...claudeRegistryModel, baseUrl: "https://api.anthropic.com" }];
        if (provider === "deepseek") return [deepseekRegistryModel];
        return [];
      },
    };
    expect(staleProviders(staleRegistry as never, groups)).toEqual(["anthropic"]);
  } finally { server.stop(true); }
});

test("warm extension startup does not block on network, skip-refreshes matching registry, and avoids redundant setModel", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-cpa-ext-"));
  let requests = 0;
  const serverGate = Promise.withResolvers<void>();
  let holdRequests = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    requests++;
    if (holdRequests) await serverGate.promise;
    return Response.json({ models: [{ slug: "claude-opus-4-6" }] });
  } });

  const prevKey = process.env.CLIPROXYAPI_API_KEY;
  const prevUrl = process.env.CLIPROXYAPI_BASE_URL;
  process.env.CLIPROXYAPI_API_KEY = key;
  process.env.CLIPROXYAPI_BASE_URL = server.url.origin;

  function makeExtApi(dir = agentDir) {
    const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
    const providers = new Map<string, ProviderConfig>();
    let setModelCalls = 0;
    const extApi = {
      pi: { getAgentDir: () => dir, settings: {} },
      registerProvider(name: string, config: ProviderConfig) {
        providers.set(name, { ...providers.get(name), ...config });
      },
      unregisterProvider(name: string) { providers.delete(name); },
      on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerCommand() {},
      getThinkingLevel: () => "medium" as const,
      setThinkingLevel() {},
      async setModel() { setModelCalls++; return true; },
    } as unknown as ExtensionAPI;
    return {
      extApi,
      providers,
      get setModelCalls() { return setModelCalls; },
      async emit(event: string, ctx: ExtensionContext) {
        for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
      },
    };
  }

  try {
    // 1. Cold boot populates disk cache.
    const cold = makeExtApi();
    await cliproxyapiOmpExtension(cold.extApi);
    expect(requests).toBe(1);
    expect(cold.providers.has("anthropic")).toBe(true);

    // 2. Warm boot must complete immediately even when the gateway is hanging!
    holdRequests = true;
    const warm = makeExtApi();
    await cliproxyapiOmpExtension(warm.extApi);
    expect(requests).toBe(1); // zero blocking network requests during extension load
    expect(warm.providers.has("anthropic")).toBe(true);

    // 3. session_start with an already-matching registry + routed model must NOT refresh or call setModel.
    const registeredClaude = warm.providers.get("anthropic")!.models![0];
    let refreshDiscoverableCalls = 0;
    const ctx = {
      model: { ...registeredClaude },
      modelRegistry: {
        getProviderModels: (p: string) => p === "anthropic" ? [{ ...registeredClaude }] : [],
        find: (p: string, id: string) => p === "anthropic" && id === registeredClaude.id ? { ...registeredClaude } : undefined,
        contextWindowTiers: () => undefined,
        fitContextWindow: (m: unknown) => m,
        async refreshDiscoverableProviders() { refreshDiscoverableCalls++; },
      },
    } as unknown as ExtensionContext;

    await warm.emit("session_start", ctx);
    expect(refreshDiscoverableCalls).toBe(0);
    expect(warm.setModelCalls).toBe(0);

    // Switching to a session carrying an unrouted vendor model MUST reroute it via setModel.
    const bundledCtx = {
      ...ctx,
      model: { ...registeredClaude, baseUrl: "https://api.anthropic.com" },
    } as unknown as ExtensionContext;
    await warm.emit("session_switch", bundledCtx);
    expect(warm.setModelCalls).toBe(1);

    // Background refresh was kicked off after session_start without blocking it.
    await warm.emit("session_shutdown", ctx);
    serverGate.resolve();

    // 4. Cold boot against a failing gateway still registers a placeholder so OMP stays eager.
    const failingDir = mkdtempSync(join(tmpdir(), "omp-cpa-fail-"));
    const deadServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 503 }) });
    process.env.CLIPROXYAPI_BASE_URL = deadServer.url.origin;
    try {
      const failed = makeExtApi(failingDir);
      await cliproxyapiOmpExtension(failed.extApi);
      expect(failed.providers.has("cliproxyapi")).toBe(true);
      expect(failed.providers.get("cliproxyapi")?.models).toEqual([]);
    } finally {
      deadServer.stop(true);
      rmSync(failingDir, { recursive: true, force: true });
    }
  } finally {
    serverGate.resolve();
    if (prevKey === undefined) delete process.env.CLIPROXYAPI_API_KEY;
    else process.env.CLIPROXYAPI_API_KEY = prevKey;
    if (prevUrl === undefined) delete process.env.CLIPROXYAPI_BASE_URL;
    else process.env.CLIPROXYAPI_BASE_URL = prevUrl;
    server.stop(true);
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("extension load does not touch api.pi.settings during plugin validation (cold or cached with openai-codex)", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-cpa-validate-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json({ models: [{ slug: "gpt-6.3-astra" }, { slug: "claude-opus-4-6" }] });
  } });

  const prevKey = process.env.CLIPROXYAPI_API_KEY;
  const prevUrl = process.env.CLIPROXYAPI_BASE_URL;
  process.env.CLIPROXYAPI_API_KEY = key;
  process.env.CLIPROXYAPI_BASE_URL = server.url.origin;

  function makeValidatingApi() {
    const providers = new Map<string, ProviderConfig>();
    const uninitializedSettings = new Proxy({}, {
      get() {
        throw new Error("Settings not initialized. Call Settings.init() first.");
      },
    });
    const extApi = {
      pi: {
        getAgentDir: () => agentDir,
        get settings() {
          return uninitializedSettings;
        },
      },
      registerProvider(name: string, config: ProviderConfig) {
        providers.set(name, { ...providers.get(name), ...config });
      },
      unregisterProvider(name: string) { providers.delete(name); },
      on() {},
      registerCommand() {},
    } as unknown as ExtensionAPI;
    return { extApi, providers };
  }

  try {
    // Cold load (populates disk cache) must not touch Settings or fall back to placeholder.
    const cold = makeValidatingApi();
    await cliproxyapiOmpExtension(cold.extApi);
    expect([...cold.providers.keys()].sort()).toEqual(["anthropic", "openai-codex"]);

    // Warm cached load (the path hit by `omp plugin upgrade` / `doctor --load-extensions`) must succeed.
    const warm = makeValidatingApi();
    await cliproxyapiOmpExtension(warm.extApi);
    expect([...warm.providers.keys()].sort()).toEqual(["anthropic", "openai-codex"]);
  } finally {
    if (prevKey === undefined) delete process.env.CLIPROXYAPI_API_KEY;
    else process.env.CLIPROXYAPI_API_KEY = prevKey;
    if (prevUrl === undefined) delete process.env.CLIPROXYAPI_BASE_URL;
    else process.env.CLIPROXYAPI_BASE_URL = prevUrl;
    server.stop(true);
    rmSync(agentDir, { recursive: true, force: true });
  }
});
