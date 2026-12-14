/**
 * issue #156：/clear（agent.reset()）回到普通会话 —— serve 切片。
 *
 * 只迁 cli #156 修复中 serve 有对应字段的部分（cli 提交 ade9fee 的派生计数切片）：
 * reset() 清派生计数 capabilityStreak / consecutiveFailures（读经 toolFailureStreak），
 * usage 累计（cumulative，/cost 用）保留，历史只剩 system，权限模式（mode）不变。
 *
 * cli 的 Debug / 规划态 / touchedPaths / loadedRules / loadedNestedAgents 面
 * serve 没有，对应测试 C1/C2/C3/C5/C6/C7 不迁（本文件只对应 C4 切片）。
 *
 * 只用 mkdtempSync 临时沙箱目录，不读写真实 HOME / ~/.neo。
 *
 * 运行：bun test tests/unit/core/clear-reset-156.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, type AgentIO, type PermissionMode } from "../../../src/core/agent.ts";
import type { Config } from "../../../src/core/config.ts";

const ROOT = mkdtempSync(join(tmpdir(), "core-clear156-"));
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function silentIO(): AgentIO {
  return {
    line(): void {},
    blank(): void {},
    info(): void {},
    warn(): void {},
    error(): void {},
    toolHeader(): void {},
    toolResult(): void {},
    indent(body: string, prefix = "│ "): string {
      return body
        .split("\n")
        .map((l) => prefix + l)
        .join("\n");
    },
    startSpinner(): void {},
    updateSpinner(): void {},
    stopSpinner(): void {},
    beginStream(): void {},
    writeStream(): void {},
    endStream(): void {},
    ensureStreamClosed(): void {},
    async confirm(): Promise<boolean> {
      return true;
    },
    width: 100,
  };
}

function makeAgent(mode: PermissionMode = "ask"): Agent {
  return new Agent({
    cfg: { cwd: ROOT, toolOutputLimit: 30_000 } as Config,
    console: silentIO(),
    mode,
    systemPrompt: "sys",
  });
}

/** consecutiveFailures / totalPrompt / totalCompletion / totalReasoning 均为私有字段，经 cast 读写。 */
function setCounters(agent: Agent, streak: number, failures: number): void {
  agent.capabilityStreak = streak;
  (agent as unknown as { consecutiveFailures: number }).consecutiveFailures = failures;
}

describe("#156 serve 切片：agent.reset() 回到普通会话", () => {
  test("C4 reset 清 capabilityStreak / consecutiveFailures，保留 usage 累计", () => {
    const agent = makeAgent();
    setCounters(agent, 5, 3);
    (agent as unknown as { totalPrompt: number }).totalPrompt = 100;
    (agent as unknown as { totalCompletion: number }).totalCompletion = 20;
    (agent as unknown as { totalReasoning: number }).totalReasoning = 5;
    const before = agent.cumulative;
    expect(before).toEqual({ prompt: 100, completion: 20, reasoning: 5 });

    agent.reset();

    expect(agent.capabilityStreak).toBe(0);
    expect(agent.toolFailureStreak).toBe(0);
    expect(agent.cumulative).toEqual(before);
  });

  test("reset 后历史只剩 system，权限模式（mode）不变", () => {
    const agent = makeAgent("auto-edit");
    agent.messages.push({ role: "user", content: "hi" });
    agent.messages.push({ role: "assistant", content: "hello" });
    setCounters(agent, 2, 1);

    agent.reset();

    expect(agent.messages.length).toBe(1);
    expect(agent.messages[0]?.role).toBe("system");
    expect(agent.messages[0]?.content).toBe("sys");
    expect(agent.mode).toBe("auto-edit");
  });

  test("reset(false) 同样清零两计数，历史完全清空", () => {
    const agent = makeAgent();
    setCounters(agent, 7, 2);
    agent.messages.push({ role: "user", content: "hi" });

    agent.reset(false);

    expect(agent.capabilityStreak).toBe(0);
    expect(agent.toolFailureStreak).toBe(0);
    expect(agent.messages).toEqual([]);
  });
});
