import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec, ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";

const chat = ["openai-completions", "/v1"] as const;
const routes = {
  anthropic: ["anthropic-messages", ""],
  "openai-codex": ["openai-codex-responses", "/backend-api"],
  google: ["google-generative-ai", "/v1beta"],
  zai: ["anthropic-messages", ""],
  deepseek: chat, moonshot: chat, xai: chat, mistral: chat, openai: chat, cliproxyapi: chat,
} as const;

export type Provider = keyof typeof routes;
type Row = Record<string, unknown>;
export type GatewayModel = ModelSpec & { provider: Provider; contextWindow: number; maxTokens: number };
export type Overrides = Record<string, Row>;

export function gatewayRoot(value: string): string {
  const invalid = new Error("CLIPROXYAPI_BASE_URL must be an HTTP(S) URL without credentials, query or fragment");
  if (/[\s\\?#]/.test(value) || value.startsWith("/")) throw invalid;
  const address = /^[^/:]+:\d+(?:\/|$)/.test(value) || !value.includes(":") ? `http://${value}` : value;
  if (!/^https?:\/\/[^/]/i.test(address) || !URL.canParse(address)) throw invalid;
  const url = new URL(address);
  if (url.username || url.password) throw invalid;
  const path = url.pathname.replace(/\/+$/, "").replace(/\/(?:v1|backend-api(?:\/codex(?:\/responses)?)?)$/, "");
  return url.origin + path;
}

function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && Object.hasOwn(routes, value);
}

// CPA's owned_by identifies a serving account, not necessarily the model family.
function family(id: string): Provider {
  if (id.startsWith("claude-")) return "anthropic";
  if (/^(?:codex-|gpt-(?!image-))/.test(id)) return "openai-codex";
  if (/^(?:gemini-|gemma-)/.test(id)) return "google";
  if (id.startsWith("deepseek-")) return "deepseek";
  if (/^(?:kimi-|moonshot-)/.test(id)) return "moonshot";
  if (id.startsWith("glm-")) return "zai";
  if (id.startsWith("grok-")) return "xai";
  if (id.startsWith("mistral-")) return "mistral";
  return "cliproxyapi";
}

function positive(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  }
}

function thinkingFor(row: Row, override: Row, native?: ThinkingConfig): ThinkingConfig | undefined {
  const levels = override.efforts ?? row.supported_reasoning_levels;
  if (!Array.isArray(levels)) return native;
  const requested = levels.map(v => isRecord(v) ? v.effort : v);
  const efforts = THINKING_EFFORTS.filter(level => requested.includes(level));
  if (!efforts.length) return undefined;
  const defaultLevel = efforts.find(level => level === row.default_reasoning_level);
  return { mode: "effort", ...native, efforts, defaultLevel: defaultLevel ?? efforts.find(l => l === native?.defaultLevel) };
}

function modelFor(root: string, row: Row, id: string, overrides: Overrides): GatewayModel {
  const bare = id.slice(id.lastIndexOf("/") + 1);
  const override = { ...overrides["*"], ...overrides[bare], ...overrides[id] };
  const provider = isProvider(override.provider) ? override.provider : family(bare.toLowerCase());
  const [api, path] = routes[provider];
  const baseUrl = root + path;
  const native = getBundledModel(provider, bare);
  const modalities = Array.isArray(row.input_modalities) ? row.input_modalities.filter(
    (v): v is "text" | "image" | "audio" => v === "text" || v === "image" || v === "audio",
  ) : [];
  const thinking = thinkingFor(row, override, native?.thinking);
  const contextWindow = positive(override.contextWindow, row.context_window, row.max_context_window, native?.contextWindow) ?? 128000;
  const maxContextWindow = positive(row.max_context_window);
  // Project facts only. A model listing must never supply URLs, headers or executable key references.
  const model: GatewayModel = {
    provider, id, api, baseUrl,
    name: typeof row.display_name === "string" && row.display_name.trim() ? row.display_name : native?.name ?? id,
    input: modalities.length ? modalities : native?.input ?? ["text"],
    cost: native?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxContextWindow: maxContextWindow && maxContextWindow > contextWindow ? maxContextWindow : undefined,
    maxTokens: positive(override.maxTokens, row.max_tokens, row.max_output_tokens, row.max_completion_tokens, native?.maxTokens) ?? 16384,
    reasoning: !!thinking || (!Array.isArray(row.supported_reasoning_levels) && !!native?.reasoning),
    thinking,
  };
  if (provider === "anthropic") {
    model.remoteCompaction = { api, enabled: false };
    model.compat = { supportsLongCacheRetention: true, supportsEagerToolInputStreaming: true, replayUnsignedThinking: false };
  } else if (provider === "openai-codex") {
    const responses = `${baseUrl}/codex/responses`;
    model.remoteCompaction = { api, enabled: true, endpoint: `${responses}/compact`, v2StreamingEnabled: true, v2Endpoint: responses };
    if (typeof row.prefer_websockets === "boolean") model.preferWebsockets = row.prefer_websockets;
    const supportsVideoRead = typeof row.supports_video_read === "boolean"
      ? row.supports_video_read
      : getBundledModel<"openai-responses">("openai", bare)?.compat?.supportsVideoRead;
    if (supportsVideoRead !== undefined) model.compat = { supportsVideoRead };
  }
  return model;
}

export function groupModels(root: string, payload: unknown, overrides: Overrides = {}) {
  const rows = isRecord(payload) ? payload.models ?? payload.data : undefined;
  if (!Array.isArray(rows)) throw new Error("Invalid CLIProxyAPI model listing");
  const groups = new Map<Provider, GatewayModel[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row) || row.visibility === "hide") continue;
    const value = row.slug ?? row.id;
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (!id || seen.has(id) || /[?#\\]|(?:^|\/)\.{1,2}(?:\/|$)/.test(id)) continue;
    seen.add(id);
    const model = modelFor(root, row, id, overrides);
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  if (rows.length && !groups.size && !rows.every(row => isRecord(row) && row.visibility === "hide")) {
    throw new Error("CLIProxyAPI returned no valid models");
  }
  return groups;
}
