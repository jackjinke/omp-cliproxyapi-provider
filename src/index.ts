import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { isRecord } from "@oh-my-pi/pi-utils";
import { gatewayRoot, type Overrides } from "./catalog.ts";
import { ensureLiveBridge, normalizeVoice, type LiveBridge } from "./live.ts";
import { connect, keyName, sameModelRoute, staleProviders } from "./omp.ts";

async function readOverrides(path: string): Promise<Overrides> {
  const file = Bun.file(path);
  if (!await file.exists()) return {};
  const config = Bun.YAML.parse(await file.text());
  if (!isRecord(config) || !isRecord(config.models) || !Object.values(config.models).every(isRecord)) {
    throw new Error(`Expected a models mapping in ${path}`);
  }
  return config.models as Overrides;
}

export default async function cliproxyapiOmpExtension(api: ExtensionAPI) {
  const key = process.env[keyName]?.trim();
  if (!key) return;
  const root = gatewayRoot(process.env.CLIPROXYAPI_BASE_URL?.trim() || "http://127.0.0.1:8317");
  const timeout = Number(process.env.CLIPROXYAPI_STARTUP_TIMEOUT_MS);
  const agentDir = api.pi.getAgentDir();
  const overrides = await readOverrides(join(agentDir, "cliproxyapi.yml"));
  const gateway = connect(
    api,
    root,
    key,
    Number.isSafeInteger(timeout) && timeout > 0 ? timeout : 15000,
    overrides,
    { cacheDir: join(agentDir, "cache", "cliproxyapi") },
  );
  const settings = api.pi.settings;
  const endpoint = lookup("live.endpoint");
  const bearer = lookup("live.apiKey");
  const voiceSetting = lookup("live.voice");
  let liveBridge: LiveBridge | undefined;
  let liveSyncInFlight: Promise<void> | undefined;
  let liveGen = 0;
  let ownsLive = false;
  let activeCtx: ExtensionContext | undefined;
  let backgroundAbort: AbortController | undefined;
  let refreshGen = 0;

  function applyLiveOverride(bridge: LiveBridge) {
    if (!endpoint || !bearer || !ownsLive) return;
    const rawVoice = voiceSetting?.get(settings);
    const voice = normalizeVoice(typeof rawVoice === "string" ? rawVoice : undefined);
    endpoint.override(settings, voice ? `${bridge.endpoint}?voice=${encodeURIComponent(voice)}` : bridge.endpoint);
    bearer.override(settings, keyName);
  }

  function stopLive() {
    liveGen++;
    liveSyncInFlight = undefined;
    liveBridge?.stop();
    liveBridge = undefined;
  }

  function scheduleLiveSync() {
    if (!endpoint || !bearer || !ownsLive || !activeCtx) return;
    if (liveBridge) {
      applyLiveOverride(liveBridge);
      return;
    }
    if (liveSyncInFlight) return;
    const gen = liveGen;
    liveSyncInFlight = ensureLiveBridge(root)
      .then(bridge => {
        if (gen !== liveGen || !ownsLive || !activeCtx) {
          bridge.stop();
          return;
        }
        liveBridge = bridge;
        applyLiveOverride(bridge);
      })
      .catch(error => {
        if (gen === liveGen && activeCtx) {
          console.warn(`[cliproxyapi] live bridge startup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      })
      .finally(() => {
        if (gen === liveGen) liveSyncInFlight = undefined;
      });
  }

  function updateLiveOwnership(providers: ReadonlyMap<string, string>, syncNow: boolean) {
    // Never pair a user-supplied Live destination with the gateway's bearer (or vice versa).
    if (endpoint && bearer && providers.has("openai-codex")) {
      if (ownsLive || (!endpoint.isConfigured(settings) && !bearer.isConfigured(settings) && !lookup("live.provider")?.isConfigured(settings))) {
        ownsLive = true;
        if (syncNow) scheduleLiveSync();
      }
    } else if (ownsLive) {
      endpoint?.clearOverride(settings);
      bearer?.clearOverride(settings);
      stopLive();
      ownsLive = false;
    }
  }

  // OMP can select a bundled model before extensions register. Replace that
  // selection before its first request, never mutate OMP's shared catalog.
  async function selectRoute(ctx: ExtensionContext) {
    const current = ctx.model;
    if (!current) return;
    const baseUrl = gateway.providers.get(current.provider);
    if (!baseUrl) return;
    const listed = ctx.modelRegistry.getProviderModels(current.provider).find(m => m.id === current.id)
      ?? ctx.modelRegistry.find(current.provider, current.id);
    // A saved model may have disappeared from the roster. Only the gateway
    // may reject that ID; never send the gateway key to the old endpoint.
    if (listed?.baseUrl === baseUrl) {
      if (sameModelRoute(current, listed, ctx.modelRegistry, settings)) return;
      if (!await api.setModel(listed)) throw new Error(`Cannot select ${current.provider}/${current.id} on CLIProxyAPI`);
      return;
    }
    if (current.baseUrl === baseUrl && current.remoteCompaction === undefined) return;
    const target = { ...current, baseUrl, remoteCompaction: undefined };
    if (!await api.setModel(target)) throw new Error(`Cannot select ${current.provider}/${current.id} on CLIProxyAPI`);
  }

  async function publish(ctx: ExtensionContext, forceProviders?: readonly string[]) {
    // OMP caches extension rosters by provider name. Refresh only groups whose
    // registry rows differ from our in-memory catalog (or changed on refresh).
    const toRefresh = new Set(staleProviders(ctx.modelRegistry, gateway.groups));
    if (forceProviders) {
      for (const name of forceProviders) if (gateway.providers.has(name)) toRefresh.add(name);
    }
    if (toRefresh.size > 0) {
      await ctx.modelRegistry.refreshDiscoverableProviders(toRefresh, "online");
    }
    await selectRoute(ctx);
  }

  async function backgroundRefresh() {
    const gen = ++refreshGen;
    const abort = new AbortController();
    backgroundAbort = abort;
    try {
      const result = await gateway.refresh(abort.signal);
      const ctx = activeCtx;
      if (!ctx || abort.signal.aborted || gen !== refreshGen) return;
      updateLiveOwnership(result.providers, true);
      if (result.changed.length > 0) await publish(ctx, result.changed);
    } catch (error) {
      if (!abort.signal.aborted && activeCtx) {
        console.warn(`[cliproxyapi] ${String(error)}; retry with /cliproxyapi-refresh`);
      }
    } finally {
      if (backgroundAbort === abort) backgroundAbort = undefined;
    }
  }

  const cached = gateway.loadCache();
  let pendingBackgroundRefresh = Boolean(cached);
  if (cached) {
    updateLiveOwnership(cached.providers, false);
  } else {
    try {
      const initial = await gateway.refresh();
      updateLiveOwnership(initial.providers, false);
    } catch (error) {
      // Keep OMP from caching this extension as startup-deferrable for 30 days.
      gateway.registerPlaceholder();
      console.warn(`[cliproxyapi] ${String(error)}; retry with /cliproxyapi-refresh`);
    }
  }

  api.on("session_start", async (_event, ctx) => {
    activeCtx = ctx;
    await publish(ctx);
    scheduleLiveSync();
    if (pendingBackgroundRefresh) {
      pendingBackgroundRefresh = false;
      void backgroundRefresh();
    }
  });
  api.on("session_switch", async (_event, ctx) => {
    activeCtx = ctx;
    await selectRoute(ctx);
    scheduleLiveSync();
  });
  api.on("session_shutdown", () => {
    activeCtx = undefined;
    refreshGen++;
    backgroundAbort?.abort();
    backgroundAbort = undefined;
    stopLive();
  });

  api.registerCommand("cliproxyapi-refresh", {
    description: "Refresh native providers from CLIProxyAPI",
    async handler(_args, ctx) {
      try {
        pendingBackgroundRefresh = false;
        refreshGen++;
        const result = await gateway.refresh();
        updateLiveOwnership(result.providers, true);
        await publish(ctx, result.changed);
        const notice = `CLIProxyAPI: ${[...result.providers.keys()].join(", ") || "no visible models"}`;
        ctx.ui.notify(notice, "info");
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });
}
