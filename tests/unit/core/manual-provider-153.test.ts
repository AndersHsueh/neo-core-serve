/**
 * #153（cli e67d914 内核切片）：手动 /provider 之后，切档不再换供应商。
 *
 * 只迁内核切片（config / tierApply / 命令层 / agent 分类 / loadConfig）：
 *  - 不带 manual 的 switchProvider 不动 manualProvider，路由表照常决定后续切档；
 *  - /provider（manual）之后，applyTier / 自动分类只改档位与该供应商自己的模型；
 *  - 手动供应商缺该档模型时档位照改、模型保持，返回非降级 note；
 *  - manualProvider 不写回 settings、不持久化，loadConfig 启动时为 null。
 * cli 面（execFileSync 跑 CLI、TTY 选择器、启动打印）留在 neo-cli 仓，不照搬。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyTier,
  loadConfig,
  switchProvider,
  type Config,
  type ModelTier,
  type ProviderConfig,
} from "../../../src/core/config.ts";
import { Agent, type AgentIO } from "../../../src/core/agent.ts";
import type { StreamResult } from "../../../src/core/llm.ts";
import type { Classifier } from "../../../src/core/classifier/index.ts";
import { findCommand, type CommandContext, type CommandResult } from "../../../src/core/commands/registry.ts";
import { DEFAULT_MAILBOX_CONFIG } from "../../../src/core/mailbox/types.ts";

const SANDBOX = mkdtempSync(join(tmpdir(), "neo-core-153-"));
afterAll(() => {
  rmSync(SANDBOX, { recursive: true, force: true });
});

function provider(
  name: string,
  models: Record<ModelTier, string>,
  extra: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    name,
    type: "openai",
    baseUrl: `http://${name}.invalid/v1`,
    apiKey: `sk-${name}`,
    models: { ...models },
    maxTokens: name === "unsloth-local" ? 4096 : 8192,
    temperature: 0.2,
    contextWindow: 8192,
    ...extra,
  };
}

const MINIMAX_MODELS: Record<ModelTier, string> = {
  default: "MiniMax-default",
  deep_reasoning: "MiniMax-M4",
  balanced: "MiniMax-balanced",
  fast: "MiniMax-fast",
};

const UNSLOTH_MODELS: Record<ModelTier, string> = {
  default: "gemma-default",
  deep_reasoning: "gemma-deep",
  balanced: "gemma-balanced",
  fast: "gemma-fast",
};

/** 路由表全部指向 minimax；当前可以停在任意一家。 */
function twoProviders(over: Partial<Config> = {}): Config {
  const minimax = provider("minimax", MINIMAX_MODELS);
  const local = provider("unsloth-local", UNSLOTH_MODELS);
  const route = (model: string | null) => ({ provider: "minimax", model, fallbackAllowed: true });
  return {
    providerName: "minimax",
    providerType: "openai",
    apiKey: minimax.apiKey,
    baseUrl: minimax.baseUrl,
    modelTier: "balanced",
    model: "MiniMax-balanced",
    providers: [minimax, local],
    routes: {
      default: route(null),
      deep_reasoning: route("MiniMax-M4"),
      balanced: route("MiniMax-balanced"),
      fast: route(null),
    },
    manualProvider: null,
    classifierModel: "cls",
    classifierProvider: "minimax",
    legacyFormat: false,
    maxTokens: 8192,
    temperature: 0.2,
    contextWindow: 8192,
    configuredContextWindow: 8192,
    contextWindowSource: "config",
    globalDefaults: { maxTokens: 8192, temperature: 0.6, contextWindow: 200_000 },
    compactThreshold: 0.8,
    maxToolIterations: 8,
    toolOutputLimit: 30_000,
    theme: "matrix",
    showReasoning: false,
    toolcallInfoDetails: false,
    paste: { foldLines: 3, foldChars: 300, imageMaxBytes: 8_388_608 },
    mailbox: DEFAULT_MAILBOX_CONFIG,
    crossSessionInbound: "auto",
    cwd: SANDBOX,
    modelFallback: [],
    settingsPath: null,
    skillsStore: join(SANDBOX, "skills"),
    memory: {
      enabled: false,
      userLevelDir: join(SANDBOX, "mem"),
      userWikiDir: join(SANDBOX, "wiki"),
      journalDir: join(SANDBOX, "journal"),
      autoRecall: { enabled: false, maxTokens: 900, projectPages: 2, userPages: 1 },
      autoCapture: {
        enabled: false,
        mode: "off",
        modelTier: "fast",
        maxOpsPerTurn: 2,
        maxPagesPerSession: 8,
        minConfidence: 0.65,
        minInferredConfidence: 0.75,
        journalRetentionDays: 7,
        flushTimeoutMs: 3000,
      },
      quiet: true,
    },
    ...over,
  };
}

function silentIo(): AgentIO {
  return {
    line() {},
    blank() {},
    info() {},
    warn() {},
    error() {},
    toolHeader() {},
    toolResult() {},
    indent(body) {
      return body;
    },
    startSpinner() {},
    updateSpinner() {},
    stopSpinner() {},
    beginStream() {},
    writeStream() {},
    endStream() {},
    ensureStreamClosed() {},
    async confirm() {
      return false;
    },
    width: 80,
  };
}

function streamOnce(calls: Array<{ provider: string; model: string }>): (cfg: Config) => Promise<StreamResult> {
  return async (requestCfg: Config): Promise<StreamResult> => {
    calls.push({ provider: requestCfg.providerName, model: requestCfg.model });
    return {
      content: "ok",
      reasoning: "",
      toolCalls: [],
      finishReason: "stop",
      usage: null,
      raw: null,
    } as StreamResult;
  };
}

function deepClassifier(): Classifier {
  return {
    classify: async () => ({ tier: "deep_reasoning" as const, reason: "需要更深推理", source: "rule" }),
  } as unknown as Classifier;
}

function fakeCtx(cfg: Config, agent: Agent): CommandContext {
  return {
    cfg,
    agent,
    classifier: { name: "rule", lastResult: null, lastFailure: null },
    sessionId: "s",
    mode: "ask",
    now: () => 0,
    emit: () => {},
    emitMeta: () => {},
    contextState: () => ({ used: 0, limit: cfg.contextWindow, compactAt: cfg.compactThreshold }),
    usageCostMicros: () => 0,
    clearSession: () => {},
    setMode: async () => {},
    rename: () => {},
  } as unknown as CommandContext;
}

function blockText(r: CommandResult): string {
  return r.blocks
    .map((b) => ("text" in b ? (b as { text: string }).text : JSON.stringify(b)))
    .join("\n");
}

describe("#153 手动供应商与档位（config 层）", () => {
  test("未手动指定供应商时，applyTier 仍按路由表换供应商", () => {
    const cfg = twoProviders();
    const sw = switchProvider(cfg, "unsloth-local");
    expect(sw.ok).toBe(true);
    expect(cfg.manualProvider ?? null).toBeNull();
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-balanced");

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.degraded).toBe(false);
    expect(cfg.modelTier).toBe("deep_reasoning");
    expect(cfg.providerName).toBe("minimax");
    expect(cfg.model).toBe("MiniMax-M4");
    expect(cfg.baseUrl).toBe("http://minimax.invalid/v1");
  });

  test("手动指定供应商后，applyTier 升档不换供应商，并改用该供应商的新档模型", () => {
    const cfg = twoProviders();
    const sw = switchProvider(cfg, "unsloth-local", { manual: true });
    expect(sw.ok).toBe(true);
    expect(cfg.manualProvider).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-balanced");

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.degraded).toBe(false);
    expect(r.note).toBeUndefined();
    expect(cfg.modelTier).toBe("deep_reasoning");
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-deep");
    expect(cfg.baseUrl).toBe("http://unsloth-local.invalid/v1");
    expect(cfg.apiKey).toBe("sk-unsloth-local");
    expect(cfg.maxTokens).toBe(4096);
  });

  test("手动供应商在新档位没有模型时，保持该供应商与当前模型，并说明原因", () => {
    const cfg = twoProviders();
    const local = cfg.providers.find((p) => p.name === "unsloth-local");
    expect(local).toBeDefined();
    local!.models.deep_reasoning = "";
    switchProvider(cfg, "unsloth-local", { manual: true });
    const kept = cfg.model;

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.degraded).toBe(false);
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.modelTier).toBe("deep_reasoning");
    expect(cfg.model).toBe(kept);
    expect(cfg.model).toBe("gemma-balanced");
    expect(r.note ?? "").toContain("unsloth-local");
    expect(r.note ?? "").toContain("deep_reasoning");
    expect(cfg.providerName).not.toBe("minimax");
  });

  test("手动供应商协议未接入时切档报错，不降级到 default 路由的另一家", () => {
    const cfg = twoProviders();
    const local = cfg.providers.find((p) => p.name === "unsloth-local");
    expect(local).toBeDefined();
    local!.type = "anthropic";
    cfg.manualProvider = "unsloth-local";

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("unsloth-local");
    expect(r.error).toContain("未接入");
    // 档位与供应商都不变 —— 没有降级到 default 路由的 minimax。
    expect(cfg.modelTier).toBe("balanced");
    expect(cfg.providerName).toBe("minimax");
  });

  test("手动指定的 provider 不在列表时切档报错", () => {
    const cfg = twoProviders();
    cfg.manualProvider = "ghost";
    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("ghost");
  });

  test("已手动指定后再无 manual 切供应商：不清除 manualProvider（与 cli 一致）", () => {
    const cfg = twoProviders();
    expect(switchProvider(cfg, "unsloth-local", { manual: true }).ok).toBe(true);
    expect(cfg.manualProvider).toBe("unsloth-local");

    const sw = switchProvider(cfg, "minimax");
    expect(sw.ok).toBe(true);
    expect(cfg.providerName).toBe("minimax");
    expect(cfg.manualProvider).toBe("unsloth-local");
  });

  test("applyTier 不改写 manualProvider：子任务/提炼的浅拷贝不会写回主 cfg", () => {
    const cfg = twoProviders();
    switchProvider(cfg, "unsloth-local", { manual: true });
    const sub = { ...cfg };
    const r = applyTier(sub, "deep_reasoning");
    expect(r.ok).toBe(true);
    expect(sub.modelTier).toBe("deep_reasoning");
    expect(sub.manualProvider).toBe("unsloth-local");
    // 主 cfg 未被子任务浅拷贝污染。
    expect(cfg.manualProvider).toBe("unsloth-local");
    expect(cfg.modelTier).toBe("balanced");
  });
});

describe("#153 自动分类（agent 层）", () => {
  test("手动指定供应商后，自动分类升档不换供应商", async () => {
    const cfg = twoProviders();
    switchProvider(cfg, "unsloth-local", { manual: true });
    const seen: Array<{ provider: string; model: string }> = [];
    const agent = new Agent({
      cfg,
      console: silentIo(),
      mode: "auto-all",
      systemPrompt: "sys",
      chatStream: streamOnce(seen),
      classifier: deepClassifier(),
      sessionId: "sess-153-manual",
    });

    const stats = await agent.send("请深入分析这段架构");
    expect(stats.hadError).toBe(false);
    expect(stats.tierSwitch?.from).toBe("balanced");
    expect(stats.tierSwitch?.to).toBe("deep_reasoning");
    expect(seen).toEqual([{ provider: "unsloth-local", model: "gemma-deep" }]);
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-deep");
  });

  test("没有手动指定时，自动分类升档仍按路由表换供应商", async () => {
    const cfg = twoProviders();
    switchProvider(cfg, "unsloth-local");
    const seen: Array<{ provider: string; model: string }> = [];
    const agent = new Agent({
      cfg,
      console: silentIo(),
      mode: "auto-all",
      systemPrompt: "sys",
      chatStream: streamOnce(seen),
      classifier: deepClassifier(),
      sessionId: "sess-153-route",
    });

    const stats = await agent.send("请深入分析这段架构");
    expect(stats.hadError).toBe(false);
    expect(seen[0]).toEqual({ provider: "minimax", model: "MiniMax-M4" });
    expect(cfg.providerName).toBe("minimax");
  });

  test("自动分类切到手动供应商缺模型的档位时，tierSwitch 带非降级 note", async () => {
    const cfg = twoProviders();
    const local = cfg.providers.find((p) => p.name === "unsloth-local");
    expect(local).toBeDefined();
    local!.models.deep_reasoning = "";
    switchProvider(cfg, "unsloth-local", { manual: true });
    const seen: Array<{ provider: string; model: string }> = [];
    const agent = new Agent({
      cfg,
      console: silentIo(),
      mode: "auto-all",
      systemPrompt: "sys",
      chatStream: streamOnce(seen),
      classifier: deepClassifier(),
      sessionId: "sess-153-note",
    });

    const stats = await agent.send("请深入分析这段架构");
    expect(stats.hadError).toBe(false);
    expect(stats.tierSwitch?.from).toBe("balanced");
    expect(stats.tierSwitch?.to).toBe("deep_reasoning");
    expect(stats.tierSwitch?.degraded).toBeUndefined();
    expect(stats.tierSwitch?.note).toContain("unsloth-local");
    expect(stats.tierSwitch?.note).toContain("deep_reasoning");
    // 供应商与模型保持，只有档位变了。
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-balanced");
    expect(seen[0]).toEqual({ provider: "unsloth-local", model: "gemma-balanced" });
  });
});

describe("#153 命令层与 loadConfig", () => {
  test("/provider 命令切换后写入 manualProvider，之后 /tier 不换供应商", async () => {
    const cfg = twoProviders();
    const agent = new Agent({ cfg, console: silentIo(), mode: "ask", systemPrompt: "s" });
    const result = await findCommand("provider")!.run(fakeCtx(cfg, agent), ["unsloth-local"]);
    expect(result.ok).toBe(true);
    expect(cfg.manualProvider).toBe("unsloth-local");
    expect(cfg.providerName).toBe("unsloth-local");

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(true);
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-deep");
  });

  test("/tier 切档：手动供应商缺该档模型时返回 info 提示块（非降级）", async () => {
    const cfg = twoProviders();
    const local = cfg.providers.find((p) => p.name === "unsloth-local");
    expect(local).toBeDefined();
    local!.models.deep_reasoning = "";
    switchProvider(cfg, "unsloth-local", { manual: true });
    const agent = new Agent({ cfg, console: silentIo(), mode: "ask", systemPrompt: "s" });
    const result = await findCommand("tier")!.run(fakeCtx(cfg, agent), ["deep"]);
    expect(result.ok).toBe(true);
    const notices = result.blocks.filter((b) => b.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toEqual({ kind: "notice", level: "info", text: expect.any(String) as unknown as string });
    expect((notices[0] as { text: string }).text).toContain("unsloth-local");
    expect(blockText(result)).toContain("档位 → deep (deep_reasoning)（unsloth-local / gemma-balanced）");
    expect(result.changes?.provider).toBe("unsloth-local");
  });

  test("/tier 无参数列表：手动指定后列出该供应商自己的模型，不列路由表", async () => {
    const cfg = twoProviders();
    const local = cfg.providers.find((p) => p.name === "unsloth-local");
    expect(local).toBeDefined();
    local!.models.fast = "";
    switchProvider(cfg, "unsloth-local", { manual: true });
    const agent = new Agent({ cfg, console: silentIo(), mode: "ask", systemPrompt: "s" });
    const result = await findCommand("tier")!.run(fakeCtx(cfg, agent), []);
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result.blocks);
    expect(text).toContain("unsloth-local / gemma-deep");
    expect(text).toContain("该档无模型，保持 gemma-balanced");
    expect(text).not.toContain("MiniMax-M4");
    expect(text).not.toContain("minimax / ");
  });

  test("/tier 无参数列表：未手动指定时仍按路由表列出", async () => {
    const cfg = twoProviders();
    const agent = new Agent({ cfg, console: silentIo(), mode: "ask", systemPrompt: "s" });
    const result = await findCommand("tier")!.run(fakeCtx(cfg, agent), []);
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result.blocks);
    expect(text).toContain("minimax / MiniMax-M4");
    expect(text).not.toContain("unsloth-local / ");
  });

  test("loadConfig 启动时 manualProvider 为 null", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-153-cfg-"));
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({
          default_provider: "minimax",
          default_model_tier: "balanced",
          providers: [
            {
              provider_name: "minimax",
              provider_type: "openai",
              base_url: "http://minimax.invalid/v1",
              api_key: "sk-minimax",
              default_model_name: "MiniMax-default",
              deep_reasoning_model_name: "MiniMax-M4",
              balanced_model_name: "MiniMax-balanced",
              fast_model_name: "MiniMax-fast",
            },
            {
              provider_name: "unsloth-local",
              provider_type: "openai",
              base_url: "http://unsloth-local.invalid/v1",
              api_key: "sk-unsloth-local",
              default_model_name: "gemma-default",
              deep_reasoning_model_name: "gemma-deep",
              balanced_model_name: "gemma-balanced",
              fast_model_name: "gemma-fast",
            },
          ],
          model_routes: {
            default: { provider: "minimax" },
            deep_reasoning: { provider: "minimax", model: "MiniMax-M4" },
            balanced: { provider: "minimax", model: "MiniMax-balanced" },
            fast: { provider: "minimax" },
          },
        }),
        "utf8",
      );
      const cfg = loadConfig(
        {},
        { settingsDir: dir, spawnDir: dir, pkgRoot: dir, homeDir: join(dir, "home"), env: {} },
      );
      expect(cfg.manualProvider).toBeNull();
      expect(cfg.providerName).toBe("minimax");
      expect(cfg.modelTier).toBe("balanced");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
