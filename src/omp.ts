import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { groupModels, type Overrides } from "./catalog.ts";

export const keyName = "CLIPROXYAPI_API_KEY";

export function connect(
  api: Pick<ExtensionAPI, "registerProvider" | "unregisterProvider">,
  root: string,
  key: string,
  timeout: number,
  overrides: Overrides,
) {
  let registered = new Map<string, string>();
  let pending: Promise<Map<string, string>> | undefined;

  async function refresh() {
    const response = await fetch(`${root}/v1/models?client_version=pi`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error(`CLIProxyAPI model discovery: HTTP ${response.status}`);
    const groups = groupModels(root, await response.json(), overrides);
    const next = new Map<string, string>();
    for (const [name, models] of groups) {
      const { baseUrl } = models[0];
      next.set(name, baseUrl);
      // A model overlay alone doesn't move bundled or previously cached rows. Pin the
      // whole provider first, and never probe a vendor's catalog with the gateway key.
      const roster = async () => models;
      const route = { baseUrl, apiKey: keyName, discoverModels: roster };
      if (!registered.has(name)) api.registerProvider(name, route);
      // Static rows cover initial selection. The authoritative callback keeps
      // background discovery from adding the vendor's entire bundled catalog.
      api.registerProvider(name, { ...route, models, fetchDynamicModels: roster });
    }
    for (const name of registered.keys()) if (!next.has(name)) api.unregisterProvider(name);
    registered = next;
    return next;
  }

  return () => pending ??= refresh().finally(() => { pending = undefined; });
}
