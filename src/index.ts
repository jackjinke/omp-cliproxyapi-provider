import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { isRecord } from "@oh-my-pi/pi-utils";
import { gatewayRoot, type Overrides } from "./catalog.ts";
import { ensureLiveBridge, normalizeVoice, type LiveBridge } from "./live.ts";
import { connect, keyName } from "./omp.ts";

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
  const overrides = await readOverrides(join(api.pi.getAgentDir(), "cliproxyapi.yml"));
  const discover = connect(api, root, key, Number.isSafeInteger(timeout) && timeout > 0 ? timeout : 15000, overrides);
  const settings = api.pi.settings;
  const endpoint = lookup("live.endpoint");
  const bearer = lookup("live.apiKey");
  const voiceSetting = lookup("live.voice");
  let liveBridge: LiveBridge | undefined;
  let ownsLive = false;
  let managed = new Map<string, string>();

  // OMP can select a bundled model before extensions register. Replace that
  // selection before its first request, never mutate OMP's shared catalog.
  async function selectRoute(ctx: ExtensionContext) {
    const current = ctx.model;
    if (!current) return;
    const baseUrl = managed.get(current.provider);
    if (!baseUrl) return;
    const listed = ctx.modelRegistry.find(current.provider, current.id);
    // A saved model may have disappeared from the roster. Only the gateway
    // may reject that ID; never send the gateway key to the old endpoint.
    const target = listed?.baseUrl === baseUrl ? listed : { ...current, baseUrl, remoteCompaction: undefined };
    if (target === current) return;
    const level = api.getThinkingLevel();
    if (!await api.setModel(target)) throw new Error(`Cannot select ${current.provider}/${current.id} on CLIProxyAPI`);
    if (level !== undefined && api.getThinkingLevel() !== level) api.setThinkingLevel(level);
  }
  async function publish(ctx: ExtensionContext) {
    // OMP caches extension rosters by provider name. Refresh only our groups
    // from memory, even when a different key's roster is still fresh.
    await ctx.modelRegistry.refreshDiscoverableProviders(managed.keys(), "online");
    await selectRoute(ctx);
  }
  async function syncLive() {
    if (!endpoint || !bearer || !ownsLive) return;
    if (!liveBridge || !liveBridge.owned) liveBridge = await ensureLiveBridge(root);
    const rawVoice = voiceSetting?.get(settings);
    const voice = normalizeVoice(typeof rawVoice === "string" ? rawVoice : undefined);
    endpoint.override(settings, voice ? `${liveBridge.endpoint}?voice=${encodeURIComponent(voice)}` : liveBridge.endpoint);
    bearer.override(settings, keyName);
  }
  api.on("session_start", async (_event, ctx) => {
    await publish(ctx);
    await syncLive();
  });
  api.on("session_switch", async (_event, ctx) => {
    await selectRoute(ctx);
    await syncLive();
  });
  api.on("session_shutdown", () => {
    liveBridge?.stop();
    liveBridge = undefined;
  });

  async function refresh() {
    const providers = await discover();
    managed = providers;
    // Never pair a user-supplied Live destination with the gateway's bearer (or vice versa).
    if (endpoint && bearer && providers.has("openai-codex")) {
      if (ownsLive || (!endpoint.isConfigured(settings) && !bearer.isConfigured(settings) && !lookup("live.provider")?.isConfigured(settings))) {
        ownsLive = true;
        await syncLive();
      }
    } else if (ownsLive) {
      endpoint?.clearOverride(settings);
      bearer?.clearOverride(settings);
      liveBridge?.stop();
      liveBridge = undefined;
      ownsLive = false;
    }
    return `CLIProxyAPI: ${[...providers.keys()].join(", ") || "no visible models"}`;
  }

  api.registerCommand("cliproxyapi-refresh", {
    description: "Refresh native providers from CLIProxyAPI",
    async handler(_args, ctx) {
      try {
        const notice = await refresh();
        await publish(ctx);
        ctx.ui.notify(notice, "info");
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });
  try {
    await refresh();
  } catch (error) {
    console.warn(`[cliproxyapi] ${String(error)}; retry with /cliproxyapi-refresh`);
  }
}
