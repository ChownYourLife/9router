import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionStore,
  resolveSessionAffinityKey,
  resolveSessionId,
} from "../../open-sse/utils/sessionManager.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { calculateCostBreakdownFromTokens } from "../../open-sse/providers/pricing.js";
import { buildUsageGroups } from "@/shared/utils/usageGrouping.js";

const authMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: authMocks.getProviderConnections,
  getSettings: authMocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: authMocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const {
  getProviderCredentials,
  setStickySessionConnection,
  clearStickySessionConnection,
  clearAllStickySessionConnections,
} = await import("@/sse/services/auth.js");

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionStore();
  clearAllStickySessionConnections();
  authMocks.resolveConnectionProxyConfig.mockResolvedValue({});
  authMocks.getSettings.mockResolvedValue({});
});

describe("Session affinity and cache-friendly session hashing", () => {
  it("separates threads sharing a 50-char assistant greeting via 512-char + first-user anchor", () => {
    const sharedPrefix = "Sure! Here is a detailed breakdown of your issue: ";
    const threadA = {
      messages: [
        { role: "user", content: "Inspect nginx upstream timeouts on node-a" },
        { role: "assistant", content: `${sharedPrefix}check keepalive_timeout in /etc/nginx/nginx.conf.` },
      ],
    };
    const threadB = {
      messages: [
        { role: "user", content: "Inspect postgres autovacuum bloat on db-b" },
        { role: "assistant", content: `${sharedPrefix}check autovacuum_vacuum_scale_factor in postgresql.conf.` },
      ],
    };

    const idA = resolveSessionId({ body: threadA, connectionId: "conn1", scope: "antigravity" });
    const idB = resolveSessionId({ body: threadB, connectionId: "conn1", scope: "antigravity" });
    expect(idA).not.toBe(idB);
    expect(resolveSessionId({ body: threadA, connectionId: "conn1", scope: "antigravity" })).toBe(idA);

    const affA = resolveSessionAffinityKey({ body: threadA, scope: "antigravity" });
    const affB = resolveSessionAffinityKey({ body: threadB, scope: "antigravity" });
    expect(affA).toBeTruthy();
    expect(affA).not.toBe(affB);
  });

  it("extracts session affinity from Antigravity request.contents format", () => {
    const body = {
      request: {
        contents: [
          { role: "user", parts: [{ text: "Analyze token usage across antigravity accounts" }] },
          { role: "model", parts: [{ text: "x".repeat(80) }] },
        ],
      },
    };
    const key1 = resolveSessionAffinityKey({ body, scope: "antigravity" });
    const key2 = resolveSessionAffinityKey({ body, scope: "antigravity" });
    expect(key1).toBeTruthy();
    expect(key1).toBe(key2);
  });

  it("pins a session to its last healthy account instead of bouncing back to fill-first primary", async () => {
    authMocks.getProviderConnections.mockResolvedValue([
      { id: "acc-primary", name: "primary", priority: 1, isActive: true },
      { id: "acc-backup", name: "backup", priority: 2, isActive: true },
    ]);

    // Session failed over to acc-backup and succeeded there
    setStickySessionConnection("antigravity", "sess-1", "acc-backup", "gemini-4-neon-xhigh");

    // Next turn stays on acc-backup even though acc-primary is healthy again
    const picked = await getProviderCredentials("antigravity", null, "gemini-4-neon-xhigh", {
      sessionKey: "sess-1",
    });
    expect(picked.connectionId).toBe("acc-backup");

    // Unrelated session still uses fill-first primary
    const other = await getProviderCredentials("antigravity", null, "gemini-4-neon-xhigh", {
      sessionKey: "sess-2",
    });
    expect(other.connectionId).toBe("acc-primary");

    // If acc-backup is excluded (fails), failover falls back to acc-primary
    clearStickySessionConnection("antigravity", "sess-1", "gemini-4-neon-xhigh");
    const failover = await getProviderCredentials("antigravity", new Set(["acc-backup"]), "gemini-4-neon-xhigh", {
      sessionKey: "sess-1",
    });
    expect(failover.connectionId).toBe("acc-primary");
  });
});

describe("Codex team/business priority tier", () => {
  it.each(["team", "business"])("sets service_tier=priority for ChatGPT %s plan", (plan) => {
    const body = new CodexExecutor().transformRequest("gpt-6.3-astra", {
      model: "gpt-6.3-astra",
      input: "hi",
    }, true, { providerSpecificData: { chatgptPlanType: plan } });

    expect(body.service_tier).toBe("priority");
  });

  it("does not force priority tier for plus plan", () => {
    const body = new CodexExecutor().transformRequest("gpt-6.3-astra", {
      model: "gpt-6.3-astra",
      input: "hi",
    }, true, { providerSpecificData: { chatgptPlanType: "plus" } });

    expect(body.service_tier).toBeUndefined();
  });
});

describe("Rate-accurate usage cost split", () => {
  it("computes uncached input, cached, and output costs separately", () => {
    const pricing = { input: 8.0, output: 40.0, cached: 0.4, reasoning: 40.0 };
    const breakdown = calculateCostBreakdownFromTokens({
      prompt_tokens: 1_000_000,
      cached_tokens: 950_000,
      completion_tokens: 10_000,
    }, pricing);

    // 50k uncached * $8/1M = $0.40, 950k cached * $0.40/1M = $0.38, 10k out * $40/1M = $0.40
    expect(breakdown.inputCost).toBeCloseTo(0.40, 6);
    expect(breakdown.cachedCost).toBeCloseTo(0.38, 6);
    expect(breakdown.outputCost).toBeCloseTo(0.40, 6);
    expect(breakdown.total).toBeCloseTo(1.18, 6);
  });

  it("preserves server-computed rate split in buildUsageGroups instead of blended average", () => {
    const groups = buildUsageGroups({
      "gpt-6.3-astra (codex)": {
        rawModel: "gpt-6.3-astra",
        provider: "codex",
        requests: 10,
        promptTokens: 1_000_000,
        cachedTokens: 950_000,
        completionTokens: 10_000,
        cost: 1.18,
        inputCost: 0.40,
        cachedCost: 0.38,
        outputCost: 0.40,
      },
    }, {}, "cost", "desc", "rawModel");

    expect(groups[0].summary.inputCost).toBeCloseTo(0.40, 6);
    expect(groups[0].summary.cachedCost).toBeCloseTo(0.38, 6);
    expect(groups[0].summary.outputCost).toBeCloseTo(0.40, 6);
  });
});
