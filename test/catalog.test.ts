import { expect, test } from "bun:test";
import { gatewayRoot, groupModels } from "../src/catalog.ts";

const root = "https://gateway.example/team";

test("preserves reverse-proxy prefixes and rejects origins that could misdirect credentials", () => {
  for (const suffix of ["", "/", "/v1/", "/backend-api", "/backend-api/codex", "/backend-api/codex/responses/"]) {
    expect(gatewayRoot(root + suffix)).toBe(root);
  }
  expect(gatewayRoot("localhost:8317/prefix/v1")).toBe("http://localhost:8317/prefix");
  for (const value of ["ftp://host", "http:/host", "https:///host", "http://", "/relative/path", "not a host", "https://host?x=1", "https://host/#x", "https://user:pass@host", "http://host:invalid"]) {
    expect(() => gatewayRoot(value)).toThrow("CLIPROXYAPI_BASE_URL");
  }
});

test("preserves the complete wire ID and never accepts endpoint or credential fields from a listing", () => {
  const catalog = groupModels(root, { models: [
    { slug: "team/claude-sonnet-4-6", baseUrl: "https://foreign", headers: { authorization: "other" } },
    { slug: "team/codex-mini", prefer_websockets: false },
    { slug: "team/claude-sonnet-4-6" },
    { slug: "gemini-4-hydrogen", supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }], input_modalities: ["text", "image"] },
    { slug: "hidden", visibility: "hide" }, null, { slug: "" }, { slug: "../gemini-invalid" },
    { slug: "gpt-parent/other" },
  ] });
  const claude = catalog.get("anthropic")!;
  expect(claude.map(m => m.id)).toEqual(["team/claude-sonnet-4-6"]);
  expect(claude[0].baseUrl).toBe(root);
  expect(claude[0].headers).toBeUndefined();
  expect(catalog.get("openai-codex")?.[0]).toMatchObject({ id: "team/codex-mini", preferWebsockets: false });
  expect(catalog.get("google")?.[0]).toMatchObject({ input: ["text", "image"], thinking: { efforts: ["medium", "high"] } });
  expect(catalog.get("cliproxyapi")?.map(m => m.id)).toEqual(["gpt-parent/other"]);
});

test("one folder per public ID, independent of reseller, account order and model version", () => {
  const data = [
    { id: "alias", owned_by: "anthropic" }, { id: "alias", owned_by: "codex" },
    { id: "model", owned_by: "__proto__" }, { id: "team/custom", owned_by: "openai" },
    { id: "unknown", owned_by: "antigravity" }, { id: "hidden", visibility: "hide" },
    { id: "team/Claude-future", owned_by: "antigravity" }, { id: "team/Claude-future", owned_by: "google" },
    { id: "gemini-future", owned_by: "codex" }, { id: "deepseek-future" }, { id: "GLM-future" }, { id: "kimi-future" },
  ];
  for (const rows of [data, [...data].reverse()]) {
    const catalog = groupModels(root, { data: rows });
    expect(Object.fromEntries([...catalog].map(([provider, models]) => [provider, models.map(m => m.id).sort()]))).toEqual({
      anthropic: ["team/Claude-future"], google: ["gemini-future"], deepseek: ["deepseek-future"],
      moonshot: ["kimi-future"], zai: ["GLM-future"], cliproxyapi: ["alias", "model", "team/custom", "unknown"],
    });
    expect(catalog.get("cliproxyapi")?.[0]).toMatchObject({ api: "openai-completions", baseUrl: `${root}/v1` });
  }
});

test("gateway video capability wins over the bundled catalog for both new and familiar names", () => {
  const models = groupModels(root, { models: [
    { slug: "pool/gpt-future", supports_video_read: true },
    { slug: "gpt-6.3-astra", supports_video_read: false },
    { slug: "codex-future" },
  ] }).get("openai-codex")!;
  expect(models.map(model => model.compat)).toEqual([{ supportsVideoRead: true }, { supportsVideoRead: false }, undefined]);
});

test("keeps gateway limits, valid efforts and per-route overrides without inventing a reasoning ladder", () => {
  const catalog = groupModels(root, { models: [
    { slug: "pool/custom", context_window: 200000, max_context_window: 400000, max_tokens: -1, max_output_tokens: 8192,
      supported_reasoning_levels: [{ effort: "low" }, { effort: "unknown" }, { effort: "high" }], default_reasoning_level: "high" },
    { slug: "other/custom", supported_reasoning_levels: [] },
  ] }, { custom: { maxTokens: 1024 }, "pool/custom": { provider: "openai-codex", maxTokens: 2048 } });
  expect(catalog.get("openai-codex")?.[0]).toMatchObject({
    id: "pool/custom", maxTokens: 2048, contextWindow: 200000, maxContextWindow: 400000,
    thinking: { efforts: ["low", "high"], defaultLevel: "high" },
  });
  expect(catalog.get("cliproxyapi")?.[0]).toMatchObject({ id: "other/custom", maxTokens: 1024, reasoning: false });
  expect(catalog.get("cliproxyapi")?.[0].thinking).toBeUndefined();
  expect(() => groupModels(root, { message: "no catalog" })).toThrow();
});
