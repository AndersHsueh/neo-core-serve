/**
 * 运行时可见集收窄（issue #104）。
 *
 * 对照 neo-cli #104：选档 fits=false 时，把优先级前缀和三项成组裁接到真正发出的
 * 系统提示词与工具 schema。fits=true 不收窄。dry-run 空集不得变成「四个工具也不发」。
 * 硬底线工具只从候选集里保留，不把候选里没有的工具凭空加进去。
 * 本片不注册 submit_plan / exit_plan_mode，不启动 MCP，不写 settings.json。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent } from "../../../src/core/agent.ts";
import type { AgentIO } from "../../../src/core/agent/types.ts";
import type { Config } from "../../../src/core/config.ts";
import type { CommandContext, CommandResult } from "../../../src/core/commands/registry.ts";
import { findCommand } from "../../../src/core/commands/registry.ts";
import { PromptManager, type PromptToolSource } from "../../../src/core/prompt/manager.ts";
import type { ToolSpec } from "../../../src/core/llm.ts";
import { TOOL_NAMES_EXCLUDED_FOR_SUBAGENT, toolNames, toolSpecs } from "../../../src/core/tools/index.ts";
import {
  RUNTIME_TOOL_FLOOR,
  applyRuntimeFloor,
  decideRuntimeVisibility,
  formatContextVisibility,
  measureVisibilityCost,
  renderVisibilityText,
  visibilityPriority,
  type ToolVisibility,
} from "../../../src/core/prompt/visibility.ts";

const FLOOR = ["read_file", "edit_file", "shell", "shell_output"] as const;
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeCfg(over: Partial<Config> = {}): Config {
  const cwd = mkdtempSync(join(tmpdir(), "neo-104-"));
  dirs.push(cwd);
  return {
    cwd,
    model: "m1",
    providerName: "p1",
    modelTier: "balanced",
    toolOutputLimit: 30_000,
    maxTokens: 1024,
    temperature: 0.2,
    compactThreshold: 0.95,
    maxToolIterations: 8,
    contextWindow: 200_000,
    contextWindowSource: "models_api",
    env: { prompt: false },
    ...over,
  } as unknown as Config;
}

function seedWorld(cwd: string): void {
  mkdirSync(join(cwd, "skills", "demo"), { recursive: true });
  writeFileSync(
    join(cwd, "skills", "demo", "SKILL.md"),
    "---\nname: demo\ndescription: 演示技能，用来占住技能索引这一成组裁的一块。\n---\n\n正文。\n",
  );
  const topics = Array.from({ length: 40 }, (_, i) => {
    const name = `主题${String(i).padStart(2, "0")}${"占位".repeat(40)}`;
    return `- [[${name}]]`;
  });
  mkdirSync(join(cwd, ".neo", "wiki", "wiki"), { recursive: true });
  writeFileSync(join(cwd, ".neo", "wiki", "wiki", "INDEX.md"), `# 索引\n\n${topics.join("\n")}\n`);
  mkdirSync(join(cwd, "src"), { recursive: true });
  for (let i = 0; i < 40; i++) {
    writeFileSync(join(cwd, "src", `mod${i}.ts`), `export function mod${i}(n: number) { return n + ${i}; }\n`);
  }
}

function listedTools(text: string): string[] {
  const line = text.split("\n").find((l) => l.startsWith("可用工具："));
  if (!line) return [];
  return line
    .slice("可用工具：".length)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function io(): AgentIO {
  const noop = (): void => {};
  return new Proxy(
    { width: 80, confirm: async () => true },
    { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : noop) },
  ) as unknown as AgentIO;
}

function spec(name: string): ToolSpec {
  return {
    type: "function",
    function: { name, description: `${name} tool`, parameters: { type: "object", properties: {} } },
  };
}

function flatten(result: CommandResult): string {
  return result.blocks
    .map((b) => {
      if (b.kind === "kv") return b.items.map((i) => `${i.k}: ${i.v}`).join("\n");
      if (b.kind === "text") return b.text;
      return JSON.stringify(b);
    })
    .join("\n");
}

describe("#104 硬底线与 decideRuntimeVisibility", () => {
  test("RUNTIME_TOOL_FLOOR 是四个最小闭环，且是优先级前缀", () => {
    expect([...RUNTIME_TOOL_FLOOR]).toEqual(["read_file", "edit_file", "shell", "shell_output"]);
    const priority = visibilityPriority([...RUNTIME_TOOL_FLOOR, "grep", "task"]);
    expect(priority.slice(0, 4)).toEqual([...RUNTIME_TOOL_FLOOR]);
  });

  test("applyRuntimeFloor：候选里有的底线工具必须留下，没有的不凭空加入", () => {
    const priority = ["read_file", "edit_file", "shell", "grep"];
    expect(applyRuntimeFloor(priority, [])).toEqual(["read_file", "edit_file", "shell"]);
    expect(applyRuntimeFloor(priority, ["read_file", "edit_file", "shell", "grep"])).toEqual([
      "read_file",
      "edit_file",
      "shell",
      "grep",
    ]);
    // 候选里没有 shell_output，不得发明它。names 必须是优先级前缀（与 dry-run 约定一致）。
    expect(applyRuntimeFloor(priority, [])).not.toContain("shell_output");
    expect(applyRuntimeFloor(["grep", "task"], [])).toEqual([]);
    expect(applyRuntimeFloor(["read_file", "task"], [])).toEqual(["read_file"]);
    expect(applyRuntimeFloor(["read_file", "task"], ["read_file"])).toEqual(["read_file"]);
  });

  test("fits=true 不收窄：正文原样，toolNames 为 null，没有 applied 可见集", () => {
    const systemText = "FULL_PROMPT 可用工具：read_file, task\n## 工具\n可用工具：read_file, task\n";
    const d = decideRuntimeVisibility({
      tierFits: true,
      systemText,
      specs: [spec("read_file"), spec("task")],
      allToolNames: ["read_file", "task"],
      budget: 10,
      count: () => 999,
    });
    expect(d.narrowed).toBe(false);
    expect(d.toolNames).toBeNull();
    expect(d.visibility).toBeNull();
    expect(d.text).toBe(systemText);
    expect(d.fits).toBe(true);
  });

  test("fits=false：只带可见集前缀，硬底线只要在候选里就不得拿掉，applied=true", () => {
    const systemText = [
      "HEAD",
      "",
      "## 工具",
      "",
      "可用工具：read_file, edit_file, shell, shell_output, grep, task",
      "- read_file：读",
      "- edit_file：改",
      "- shell：跑",
      "- shell_output：看后台",
      "- grep：搜",
      "- task：派子代理",
      "",
    ].join("\n");
    const names = ["read_file", "edit_file", "shell", "shell_output", "grep", "task"];
    const d = decideRuntimeVisibility({
      tierFits: false,
      systemText,
      specs: names.map(spec),
      allToolNames: names,
      budget: 1,
      count: (text, specs) => 100 + text.length + specs.length * 1000,
    });
    expect(d.narrowed).toBe(true);
    expect(d.visibility?.applied).toBe(true);
    expect(d.toolNames).not.toBeNull();
    const prefix = d.toolNames!;
    expect(prefix).toEqual(visibilityPriority(names).slice(0, prefix.length));
    for (const n of FLOOR) expect(prefix).toContain(n);
    expect(new Set(listedTools(d.text))).toEqual(new Set(prefix));
    expect(d.text).toContain("- read_file：");
    expect(d.text).not.toContain("- task：");
    expect(d.text).not.toContain("- grep：");
  });
});

describe("#104 动态块三项成组裁", () => {
  const SYSTEM = [
    "HEAD",
    "",
    "## 技能",
    "",
    "- demo：演示",
    "",
    "## 工具",
    "",
    "可用工具：read_file, task",
    "- read_file：读文件",
    "- task：派子代理",
    "",
    "## 跨会话消息",
    "",
    "不要伪造其他会话的来信。",
    "",
    "## 记忆库",
    "",
    "- [[主题一]]",
    "",
    "## 环境",
    "",
    "- 工作目录：/tmp/main",
    "工作目录结构（最多两层）：",
    "  ONLY_TREE.ts",
    "仓库地图（关键符号，预算内）",
    "MAP_ONLY_SYMBOL",
    "",
  ].join("\n");

  test("单根「工作目录结构」被裁掉，同节内仓库地图留下", () => {
    const out = renderVisibilityText({
      systemText: SYSTEM,
      visible: new Set(["read_file"]),
      allToolNames: ["read_file", "task"],
      trimDynamic: true,
    });
    expect(out).not.toContain("## 技能");
    expect(out).not.toContain("## 记忆库");
    expect(out).not.toContain("工作目录结构");
    expect(out).not.toContain("ONLY_TREE.ts");
    expect(out).toContain("仓库地图（关键符号，预算内）");
    expect(out).toContain("MAP_ONLY_SYMBOL");
    expect(out).toContain("## 跨会话消息");
    expect(out).toContain("- 工作目录：/tmp/main");
  });

  test("多根「工作根目录结构」被裁掉，同节内仓库地图与额外工作根留下", () => {
    const system = [
      "HEAD",
      "",
      "## 环境",
      "",
      "- 工作目录：/tmp/main",
      "- 额外工作根（/add-dir，本会话）：/tmp/extra",
      "工作根目录结构（最多两层；预算 120 条在 2 个工作根之间共享）：",
      "[主根] /tmp/main",
      "  TREE_ONLY_FILE.ts",
      "[额外根] /tmp/extra",
      "  OTHER_TREE_ONLY.ts",
      "仓库地图（关键符号，预算内）",
      "MAP_ONLY_SYMBOL",
      "",
    ].join("\n");
    const out = renderVisibilityText({
      systemText: system,
      visible: new Set(["read_file"]),
      allToolNames: ["read_file"],
      trimDynamic: true,
    });
    expect(out).not.toContain("工作根目录结构");
    expect(out).not.toContain("TREE_ONLY_FILE.ts");
    expect(out).not.toContain("OTHER_TREE_ONLY.ts");
    expect(out).toContain("额外工作根");
    expect(out).toContain("仓库地图（关键符号，预算内）");
    expect(out).toContain("MAP_ONLY_SYMBOL");
  });

  test("measureVisibilityCost 与 renderVisibilityText 同构", () => {
    let captured = "";
    const cost = measureVisibilityCost({
      systemText: SYSTEM,
      specs: [],
      visible: new Set(["read_file"]),
      allToolNames: ["read_file", "task"],
      trimDynamic: true,
      count: (t) => {
        captured = t;
        return 7;
      },
    });
    expect(cost).toBe(7);
    expect(captured).toBe(
      renderVisibilityText({
        systemText: SYSTEM,
        visible: new Set(["read_file"]),
        allToolNames: ["read_file", "task"],
        trimDynamic: true,
      }),
    );
  });
});

describe("#104 PromptManager 运行时口径", () => {
  test("fits=true：runtimeToolNames 为 null，正文与 schema 不收窄，visibility 未 applied", () => {
    const cfg = makeCfg({ contextWindow: 2_000_000, contextWindowSource: "models_api" });
    seedWorld(cfg.cwd);
    const pm = new PromptManager({ mailbox: false, askUser: false, sessionName: "neo" });
    const rendered = pm.render(cfg);
    expect(rendered.selection.fits).toBe(true);
    expect(pm.runtimeToolNames(cfg)).toBeNull();
    const vis = pm.visibilityForContext(cfg);
    expect(vis.applied).toBeFalsy();
    expect(rendered.text).toContain("## 技能");
    expect(rendered.text).toContain("工作目录结构");
    const listed = listedTools(rendered.text);
    expect(listed.length).toBeGreaterThan(FLOOR.length);
    expect(listed).toEqual(toolNames());
  });

  test("fits=false：runtimeToolNames 是加过硬底线的优先级前缀，正文与 schema 一致", () => {
    const cfg = makeCfg({ contextWindow: 4_096, contextWindowSource: "config" });
    seedWorld(cfg.cwd);
    const pm = new PromptManager({ mailbox: false, askUser: false, sessionName: "neo" });
    const rendered = pm.render(cfg);
    const names = pm.runtimeToolNames(cfg);
    expect(names).not.toBeNull();
    const prefix = names!;
    const registered = toolNames();
    expect(prefix).toEqual(visibilityPriority(registered).slice(0, prefix.length));
    for (const n of FLOOR) {
      if (registered.includes(n)) expect(prefix).toContain(n);
    }
    const vis = pm.visibilityForContext(cfg);
    expect(vis.applied).toBe(true);
    expect(vis.names).toEqual([...prefix]);
    expect(listedTools(rendered.text)).toEqual([...prefix]);
    expect(rendered.text).toContain("- read_file：");
    // 隐藏工具的说明不得留下（以 task 为例：它排在底线之后，极小窗口下应被裁）。
    if (!prefix.includes("task")) {
      expect(rendered.text).not.toContain("- task：");
    }
    const blocks = [
      rendered.text.includes("## 技能"),
      rendered.text.includes("## 记忆库"),
      rendered.text.includes("工作目录结构") || rendered.text.includes("工作根目录结构"),
    ];
    expect(new Set(blocks).size).toBe(1);
    if (vis.trimmed) {
      expect(blocks[0]).toBe(false);
    }
    expect(rendered.selection.estimatedSystemTokens).toBe(vis.cost);
    expect(rendered.selection.reason).toContain("已收窄工具可见集");
  });

  test("硬底线不把候选集里没有的工具加进 runtimeToolNames", () => {
    const cfg = makeCfg({ contextWindow: 1_024, contextWindowSource: "config" });
    const tools: PromptToolSource = {
      names: () => ["read_file", "grep", "task"],
      specs: () => ["read_file", "grep", "task"].map(spec),
    };
    const pm = new PromptManager({ mailbox: false, askUser: false, sessionName: "neo", tools });
    const names = pm.runtimeToolNames(cfg);
    expect(names).not.toBeNull();
    expect(names).toContain("read_file");
    expect(names).not.toContain("edit_file");
    expect(names).not.toContain("shell");
    expect(names).not.toContain("shell_output");
    expect(names!.every((n) => ["read_file", "grep", "task"].includes(n))).toBe(true);
  });
});

describe("#104 Agent.toolSpecsFor 接上收窄，子代理排除表始终生效", () => {
  test("null 回调：主代理全量，子代理仍走排除表", () => {
    const cfg = makeCfg();
    const main = new Agent({
      cfg,
      console: io(),
      mode: "auto-all",
      systemPrompt: "s",
      visibleToolNames: () => null,
    });
    const plain = new Agent({ cfg, console: io(), mode: "auto-all", systemPrompt: "s" });
    expect(main.toolSpecsFor().map((s) => s.function.name)).toEqual(
      plain.toolSpecsFor().map((s) => s.function.name),
    );
    expect(plain.toolSpecsFor().map((s) => s.function.name)).toEqual(toolSpecs().map((s) => s.function.name));

    const child = new Agent({
      cfg,
      console: io(),
      mode: "auto-all",
      systemPrompt: "s",
      isSubagent: true,
      visibleToolNames: () => null,
    });
    const childNames = child.toolSpecsFor().map((s) => s.function.name);
    for (const n of TOOL_NAMES_EXCLUDED_FOR_SUBAGENT) {
      expect(childNames).not.toContain(n);
    }
    expect(childNames.length).toBeGreaterThan(0);
  });

  test("非 null：只保留前缀内的 specs；排除表在收窄后仍生效", () => {
    const cfg = makeCfg();
    const prefix = ["read_file", "edit_file", "shell", "task", "remember"];
    const main = new Agent({
      cfg,
      console: io(),
      mode: "auto-all",
      systemPrompt: "s",
      visibleToolNames: () => prefix,
    });
    expect(main.toolSpecsFor().map((s) => s.function.name).sort()).toEqual(
      prefix.filter((n) => toolNames().includes(n)).sort(),
    );

    const child = new Agent({
      cfg,
      console: io(),
      mode: "auto-all",
      systemPrompt: "s",
      isSubagent: true,
      visibleToolNames: () => prefix,
    });
    const childNames = child.toolSpecsFor().map((s) => s.function.name);
    expect(childNames).toContain("read_file");
    expect(childNames).toContain("edit_file");
    expect(childNames).toContain("shell");
    expect(childNames).not.toContain("task");
    expect(childNames).not.toContain("remember");
  });

  test("收窄不得注入未注册的规划控制工具或 tool_search", () => {
    const cfg = makeCfg();
    const registered = toolNames();
    expect(registered).not.toContain("submit_plan");
    expect(registered).not.toContain("exit_plan_mode");
    expect(registered).not.toContain("tool_search");
    const agent = new Agent({
      cfg,
      console: io(),
      mode: "plan",
      systemPrompt: "s",
      visibleToolNames: () => ["read_file", "submit_plan", "exit_plan_mode", "tool_search"],
    });
    const sent = agent.toolSpecsFor().map((s) => s.function.name);
    expect(sent).toEqual(["read_file"].filter((n) => registered.includes(n)));
    expect(sent).not.toContain("submit_plan");
    expect(sent).not.toContain("exit_plan_mode");
    expect(sent).not.toContain("tool_search");
  });
});

describe("#104 /context 已收窄与未收窄两种口径", () => {
  test("formatContextVisibility：已收窄不再写 dry-run / 尚未启用", () => {
    const applied: ToolVisibility = {
      names: ["read_file", "edit_file", "shell", "shell_output"],
      hidden: ["web_search"],
      total: 5,
      trimmed: true,
      fits: true,
      cost: 12_040,
      budget: 14_500,
      applied: true,
    };
    const fmt = formatContextVisibility(applied);
    expect(fmt.value).toContain("4/5");
    expect(fmt.value).toContain("12040/14500");
    expect(fmt.value).toContain("已收窄");
    expect(fmt.detail).toContain("本轮请求暴露 4 个工具");
    expect(fmt.detail).toContain("已同时裁掉技能索引、记忆库索引与目录树");
    expect(`${fmt.value}\n${fmt.detail}`).not.toContain("dry-run");
    expect(`${fmt.value}\n${fmt.detail}`).not.toContain("尚未启用");
    expect(`${fmt.value}\n${fmt.detail}`).not.toContain("当前仍暴露全部");
  });

  test("formatContextVisibility：未收窄仍标明 dry-run 未启用", () => {
    const dry: ToolVisibility = {
      names: ["read_file", "edit_file", "shell"],
      hidden: ["task"],
      total: 18,
      trimmed: false,
      fits: true,
      cost: 4_000,
      budget: 25_000,
    };
    const fmt = formatContextVisibility(dry);
    expect(fmt.value).toContain("dry-run 未启用");
    expect(fmt.detail).toContain("收窄尚未启用");
    expect(fmt.detail).toContain("当前仍暴露全部 18 个");
  });

  test("/context 命令在已收窄时展示实际发出的可见集", async () => {
    const cfg = makeCfg();
    const agent = new Agent({ cfg, console: io(), mode: "ask", systemPrompt: "s" });
    const vis: ToolVisibility = {
      names: ["read_file", "edit_file", "shell", "shell_output"],
      hidden: ["web_search"],
      total: 5,
      trimmed: true,
      fits: true,
      cost: 12_040,
      budget: 14_500,
      applied: true,
    };
    const ctx = {
      cfg,
      agent,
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
      classifier: { name: "rule", lastResult: null, lastFailure: null },
      toolVisibility: () => vis,
    } as unknown as CommandContext;
    const result = await findCommand("context")!.run(ctx, []);
    expect(result.ok).toBe(true);
    const text = flatten(result);
    expect(text).toContain("可见工具");
    expect(text).toContain("已收窄");
    expect(text).toContain("4/5");
    expect(text).toContain("12040/14500");
    expect(text).not.toContain("dry-run");
    expect(text).not.toContain("尚未启用");
    expect(text).not.toContain("当前仍暴露全部");
  });

  test("/context 命令在未收窄时仍写 dry-run 口径，不谎称已收窄", async () => {
    const cfg = makeCfg();
    const agent = new Agent({ cfg, console: io(), mode: "ask", systemPrompt: "s" });
    const vis: ToolVisibility = {
      names: ["read_file", "edit_file"],
      hidden: ["task"],
      total: 10,
      trimmed: true,
      fits: true,
      cost: 3_000,
      budget: 8_000,
    };
    const ctx = {
      cfg,
      agent,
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
      classifier: { name: "rule", lastResult: null, lastFailure: null },
      toolVisibility: () => vis,
    } as unknown as CommandContext;
    const result = await findCommand("context")!.run(ctx, []);
    const text = flatten(result);
    expect(text).toContain("dry-run 未启用");
    expect(text).toContain("收窄尚未启用");
    expect(text).not.toContain("已收窄");
  });
});
