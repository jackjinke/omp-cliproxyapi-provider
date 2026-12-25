import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { isRecord } from "@oh-my-pi/pi-utils";
import { groupModels, type GatewayModel, type Overrides, type Provider } from "./catalog.ts";

export const keyName = "CLIPROXYAPI_API_KEY";

const CACHE_VERSION = 1;
const PLACEHOLDER_PROVIDER = "cliproxyapi";

type SessionModel = NonNullable<ExtensionContext["model"]>;
type RegistryLike = Pick<
  ExtensionContext["modelRegistry"],
  "getProviderModels" | "contextWindowTiers" | "fitContextWindow"
>;
type SettingsLike = ExtensionAPI["pi"]["settings"];

export interface GatewaySnapshot {
  readonly providers: Map<string, string>;
  readonly groups: Map<Provider, GatewayModel[]>;
  readonly changed: readonly string[];
}

export interface GatewayConnection {
  loadCache(): GatewaySnapshot | undefined;
  refresh(signal?: AbortSignal): Promise<GatewaySnapshot>;
  registerPlaceholder(): void;
  readonly providers: ReadonlyMap<string, string>;
  readonly groups: ReadonlyMap<Provider, GatewayModel[]>;
}


function readCachedPayload(path: string): { raw: string; payload: unknown } | undefined {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== CACHE_VERSION || !("payload" in parsed)) return undefined;
    return { raw, payload: parsed.payload };
  } catch {
    return undefined;
  }
}

function writeCachedPayload(path: string, serialized: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, serialized, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameThinking(a: SessionModel["thinking"], b: GatewayModel["thinking"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.mode === b.mode
    && a.defaultLevel === b.defaultLevel
    && sameStringArray(a.efforts, b.efforts);
}

function sameRemoteCompaction(
  a: SessionModel["remoteCompaction"],
  b: GatewayModel["remoteCompaction"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.enabled === b.enabled
    && a.api === b.api
    && a.endpoint === b.endpoint
    && a.v2StreamingEnabled === b.v2StreamingEnabled
    && a.v2Endpoint === b.v2Endpoint;
}

function sameGatewayCompat(
  actual: Record<string, unknown> | undefined,
  expected: Record<string, unknown> | undefined,
  strict: boolean,
): boolean {
  const keys = ["supportsVideoRead", "supportsLongCacheRetention", "supportsEagerToolInputStreaming", "replayUnsignedThinking"] as const;
  for (const key of keys) {
    const expectedValue = expected?.[key];
    if (!strict && expectedValue === undefined) continue;
    if (actual?.[key] !== expectedValue) return false;
  }
  return true;
}

/**
 * Return managed providers whose in-memory OMP registry rows do not match our
 * latest gateway groups (e.g. stale OMP SQLite cache from a different key).
 */
export function staleProviders(
  registry: Pick<RegistryLike, "getProviderModels" | "contextWindowTiers">,
  groups: ReadonlyMap<string, readonly GatewayModel[]>,
): string[] {
  const stale: string[] = [];
  for (const [provider, expected] of groups) {
    const actual = registry.getProviderModels(provider);
    if (actual.length !== expected.length) {
      stale.push(provider);
      continue;
    }
    const byId = new Map<string, SessionModel>();
    for (const model of actual) byId.set(model.id, model);
    let matches = true;
    for (const model of expected) {
      const current = byId.get(model.id);
      if (!current) {
        matches = false;
        break;
      }
      const tiers = current.contextWindow === model.contextWindow ? undefined : registry.contextWindowTiers?.(current);
      const contextMatches = current.contextWindow === model.contextWindow
        || (tiers !== undefined && (tiers.standard === model.contextWindow || tiers.extended === model.contextWindow));
      if (
        !contextMatches
        || current.api !== model.api
        || current.baseUrl !== model.baseUrl
        || current.name !== model.name
        || current.maxTokens !== model.maxTokens
        || current.reasoning !== model.reasoning
        || !sameStringArray(current.input, model.input)
        || !sameThinking(current.thinking, model.thinking)
        || !sameRemoteCompaction(current.remoteCompaction, model.remoteCompaction)
        || (model.preferWebsockets !== undefined && current.preferWebsockets !== model.preferWebsockets)
        || !sameGatewayCompat(
          current.compat as Record<string, unknown> | undefined,
          model.compat as Record<string, unknown> | undefined,
          false,
        )
      ) {
        matches = false;
        break;
      }
    }
    if (!matches) stale.push(provider);
  }
  return stale;
}

/**
 * Check whether the active session model already matches the target gateway
 * model semantically, avoiding redundant `api.setModel` calls when OMP rebuilt
 * fresh object instances.
 */
export function sameModelRoute(
  current: SessionModel,
  target: SessionModel,
  registry?: Pick<RegistryLike, "fitContextWindow" | "contextWindowTiers">,
  settings?: SettingsLike,
): boolean {
  if (current === target) return true;
  if (
    current.provider !== target.provider
    || current.id !== target.id
    || current.api !== target.api
    || current.baseUrl !== target.baseUrl
    || current.maxTokens !== target.maxTokens
    || current.reasoning !== target.reasoning
    || current.preferWebsockets !== target.preferWebsockets
    || !sameStringArray(current.input, target.input)
    || !sameThinking(current.thinking, target.thinking)
    || !sameRemoteCompaction(current.remoteCompaction, target.remoteCompaction)
    || !sameGatewayCompat(
      current.compat as Record<string, unknown> | undefined,
      target.compat as Record<string, unknown> | undefined,
      true,
    )
  ) {
    return false;
  }
  if (current.contextWindow === target.contextWindow) return true;
  if (registry && settings && registry.fitContextWindow) {
    if (registry.fitContextWindow(target, settings).contextWindow === current.contextWindow) return true;
  }
  const tiers = registry?.contextWindowTiers?.(target);
  return tiers !== undefined && (current.contextWindow === tiers.standard || current.contextWindow === tiers.extended);
}

export function connect(
  api: Pick<ExtensionAPI, "registerProvider" | "unregisterProvider">,
  root: string,
  key: string,
  timeout: number,
  overrides: Overrides,
  options?: { cacheDir?: string },
): GatewayConnection {
  const cachePath = options?.cacheDir
    ? join(options.cacheDir, `${createHash("sha256").update(JSON.stringify([CACHE_VERSION, root, key])).digest("hex")}.json`)
    : undefined;
  let registered = new Map<string, string>();
  let currentGroups = new Map<Provider, GatewayModel[]>();
  let placeholderRegistered = false;
  let lastSerializedCache: string | undefined;
  let pending: Promise<GatewaySnapshot> | undefined;

  function applyGroups(groups: Map<Provider, GatewayModel[]>): GatewaySnapshot {
    const next = new Map<string, string>();
    const changed: string[] = [];
    for (const [name, models] of groups) {
      const { baseUrl } = models[0];
      next.set(name, baseUrl);
      const prevModels = currentGroups.get(name);
      const isNew = !registered.has(name) || (name === PLACEHOLDER_PROVIDER && placeholderRegistered);
      if (isNew || !prevModels || !Bun.deepEquals(prevModels, models)) {
        // A model overlay alone doesn't move bundled or previously cached rows. Pin the
        // whole provider first, and never probe a vendor's catalog with the gateway key.
        const roster = async () => models;
        const route = { baseUrl, apiKey: keyName, discoverModels: roster };
        if (isNew) api.registerProvider(name, route);
        // Static rows cover initial selection. The authoritative callback keeps
        // background discovery from adding the vendor's entire bundled catalog.
        api.registerProvider(name, { ...route, models, fetchDynamicModels: roster });
        changed.push(name);
      }
      if (name === PLACEHOLDER_PROVIDER) placeholderRegistered = false;
    }
    for (const name of registered.keys()) {
      if (!next.has(name)) {
        api.unregisterProvider(name);
        changed.push(name);
      }
    }
    if (placeholderRegistered && !next.has(PLACEHOLDER_PROVIDER)) {
      api.unregisterProvider(PLACEHOLDER_PROVIDER);
      placeholderRegistered = false;
    }
    registered = next;
    currentGroups = groups;
    return { providers: next, groups, changed };
  }

  function loadCache(): GatewaySnapshot | undefined {
    if (!cachePath) return undefined;
    const cached = readCachedPayload(cachePath);
    if (!cached) return undefined;
    try {
      const groups = groupModels(root, cached.payload, overrides);
      if (!groups.size) return undefined;
      lastSerializedCache = cached.raw;
      return applyGroups(groups);
    } catch {
      return undefined;
    }
  }

  async function fetchAndApply(signal?: AbortSignal): Promise<GatewaySnapshot> {
    const timeoutSignal = AbortSignal.timeout(timeout);
    const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const response = await fetch(`${root}/v1/models?client_version=pi`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) throw new Error(`CLIProxyAPI model discovery: HTTP ${response.status}`);
    const payload: unknown = await response.json();
    const groups = groupModels(root, payload, overrides);
    if (cachePath) {
      const serialized = JSON.stringify({ version: CACHE_VERSION, payload });
      if (serialized !== lastSerializedCache) {
        try {
          writeCachedPayload(cachePath, serialized);
          lastSerializedCache = serialized;
        } catch (error) {
          console.warn(`[cliproxyapi] could not persist catalog cache: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return applyGroups(groups);
  }

  function refresh(signal?: AbortSignal): Promise<GatewaySnapshot> {
    if (pending) return pending;
    const run = fetchAndApply(signal).finally(() => {
      if (pending === run) pending = undefined;
    });
    pending = run;
    return run;
  }

  function registerPlaceholder(): void {
    if (registered.size > 0 || placeholderRegistered) return;
    api.registerProvider(PLACEHOLDER_PROVIDER, {
      baseUrl: `${root}/v1`,
      apiKey: keyName,
      models: [],
    });
    placeholderRegistered = true;
  }

  return {
    loadCache,
    refresh,
    registerPlaceholder,
    get providers() { return registered; },
    get groups() { return currentGroups; },
  };
}
