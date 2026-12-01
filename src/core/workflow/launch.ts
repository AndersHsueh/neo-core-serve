/**
 * 把一次 spawn 交给现有 runSubagent。
 * 不走后台任务槽，不占用 bg-N，不把用量记进主代理 /cost。
 * 本仓没有命名 agent 名册或 isolation 沙箱；这两个字段只进快照，启动仍走现有子代理。
 */
import type { Agent } from "../agent.ts";
import type { AgentIO } from "../agent/types.ts";
import { runSubagent } from "../tools/task.ts";
import type { ToolCtx } from "../tools/types.ts";
import { zeroUsage, type SpawnResult, type WorkflowAgentJob } from "./types.ts";

function stripUsageFooter(text: string): string {
  const mark = "\n\n— 子代理用量:";
  const i = text.lastIndexOf(mark);
  return i === -1 ? text.trim() : text.slice(0, i).trim();
}

function parseUsageFooter(text: string): { prompt: number; completion: number; thinking: number } {
  const usage = zeroUsage();
  const m = /prompt\s+(\d+)\s*\/\s*completion\s+(\d+)/.exec(text);
  if (m) {
    usage.prompt = Number(m[1]) || 0;
    usage.completion = Number(m[2]) || 0;
  }
  return usage;
}

class WorkflowSubConsole implements AgentIO {
  constructor(
    private readonly main: AgentIO,
    private readonly approve: (tool: string, detail: string, signal?: AbortSignal) => Promise<boolean>,
    private readonly signal: AbortSignal,
  ) {}
  line(): void {}
  blank(): void {}
  info(): void {}
  warn(msg: string): void {
    this.main.warn(msg);
  }
  error(): void {}
  toolHeader(): void {}
  toolResult(): void {}
  indent(body: string, prefix = "│ "): string {
    return body
      .split("\n")
      .map((l) => prefix + l)
      .join("\n");
  }
  startSpinner(): void {}
  updateSpinner(): void {}
  stopSpinner(): void {}
  beginStream(): void {}
  writeStream(): void {}
  endStream(): void {}
  ensureStreamClosed(): void {}
  confirm(question: string): Promise<boolean> {
    const idx = question.indexOf(" — ");
    const tool = idx === -1 ? question.trim() || "tool" : question.slice(0, idx).trim();
    const detail = idx === -1 ? "" : question.slice(idx + 3).trim();
    return this.approve(tool, detail, this.signal);
  }
  get width(): number {
    return this.main.width;
  }
}

export async function launchWorkflowAgent(main: Agent, job: WorkflowAgentJob): Promise<SpawnResult> {
  const usage = zeroUsage();
  const console = new WorkflowSubConsole(main.io, job.approve, job.signal);
  const ctx: ToolCtx = {
    cfg: main.config,
    approve: (tool, detail) => job.approve(tool, detail, job.signal),
    signal: job.signal,
    ...(main.opt.checkpoint ? { checkpoint: main.opt.checkpoint } : {}),
  };
  try {
    const text = await runSubagent(main, job.prompt, job.tier, ctx, { console });
    const parsed = parseUsageFooter(text);
    usage.prompt = parsed.prompt;
    usage.completion = parsed.completion;
    usage.thinking = parsed.thinking;
    if (job.signal.aborted) return { status: "cancelled", report: "", usage };
    return { status: "done", report: stripUsageFooter(text), usage };
  } catch (e) {
    if (job.signal.aborted || (e as Error)?.name === "AbortError") {
      return { status: "cancelled", report: "", usage };
    }
    const message = (e as Error)?.message ?? String(e);
    if (message === "子代理被取消") return { status: "cancelled", report: "", usage };
    return { status: "error", report: message, usage };
  }
}
