/**
 * /workflows 与已保存命令。
 * /workflows 在静态命令表里（关着也打得出来，用来提示怎么开）。
 * 已保存的名字不进静态 COMMANDS，关着时不触发。
 */
import type { CommandContext, CommandResult } from "../commands/registry.ts";
import { fail, ok } from "../commands/registry.ts";
import { discoverSkills } from "../skills.ts";
import { WORKFLOWS_OFF_HINT, workflowsEnabled } from "./flag.ts";
import { saveNamedWorkflow, workflowSavedCommandNames } from "./protocol.ts";
import { activeWorkflowRuntime } from "./runtime.ts";
import { WORKFLOW_API_VERSION } from "./types.ts";
import { formatWorkflowLines } from "./view.ts";

export function workflowMenuEntries(cfg: CommandContext["cfg"], planning: boolean): { name: string; description: string }[] {
  return workflowSavedCommandNames(cfg, { nonInteractive: false, isSubagent: false, planning }).map((name) => ({
    name,
    description: "已保存的工作流（直接执行源码，无参）",
  }));
}

/** serve 的 /workflows 与协议 save 共用：内置命令名已在 saveNamedWorkflow 检查；这里补技能重名。 */
export function workflowNameTaken(name: string, ctx: Pick<CommandContext, "cfg">): string | null {
  if (discoverSkills(ctx.cfg).some((s) => s.name === name)) {
    return `/${name} 与技能重名，已拒绝保存（不会让工作流盖住技能）。`;
  }
  return null;
}

export async function handleWorkflowsCommand(ctx: CommandContext, args: string[]): Promise<CommandResult> {
  const enabled = workflowsEnabled(ctx.cfg);
  const rt = activeWorkflowRuntime();
  const busy = rt?.list().filter((r) => r.status === "running" || r.status === "paused") ?? [];
  const parts = args.map((a) => a.trim()).filter(Boolean);
  const sub = (parts[0] ?? "").toLowerCase();
  if (!enabled) {
    if (sub === "stop") return stopWorkflow(parts.slice(1).join(" "), ctx);
    if (busy.length === 0) return fail("failed", WORKFLOWS_OFF_HINT);
    const lines = [
      WORKFLOWS_OFF_HINT,
      "开关已关，但已在跑的工作流还在。可以用 /workflows stop；界面不会把它画成不存在。已保存的文件不会删除。",
      ...formatWorkflowLines(busy),
    ];
    return ok(lines.map((text) => ({ kind: "text" as const, text })));
  }
  if (sub === "pause" || sub === "resume") {
    return setPaused(sub, parts.slice(1).join(" ").trim(), ctx);
  }
  if (sub === "stop") {
    return stopWorkflow(parts.slice(1).join(" ").trim(), ctx);
  }
  if (sub === "save") {
    return saveWorkflow(parts.slice(1), ctx);
  }
  if (sub) {
    return fail(
      "protocol",
      "用法：/workflows · /workflows pause [id] · /workflows resume [id] · /workflows stop [id] · /workflows save <id> <name>",
    );
  }
  const runs = rt?.list() ?? [];
  return ok(formatWorkflowLines(runs, { controls: true }).map((text) => ({ kind: "text" as const, text })));
}

async function setPaused(action: "pause" | "resume", idRaw: string, ctx: CommandContext): Promise<CommandResult> {
  const rt = activeWorkflowRuntime();
  if (!rt) return fail("failed", "当前会话没有工作流运行时。");
  const result = action === "pause" ? rt.pause(idRaw || undefined) : rt.resume(idRaw || undefined);
  if (!result.ok) return fail("failed", result.error);
  if (action === "pause") {
    return ok([{ kind: "text", text: `已暂停 ${result.id}。在飞的子代理会跑完，不再派新的；排队的还在。` }]);
  }
  return ok([{ kind: "text", text: `已继续 ${result.id}。` }]);
}

async function stopWorkflow(idRaw: string, ctx: CommandContext): Promise<CommandResult> {
  void ctx;
  const rt = activeWorkflowRuntime();
  if (!rt) return fail("failed", "当前会话没有工作流运行时。");
  const id = idRaw.trim();
  const result = rt.stop(id || undefined);
  if (!result.ok) return fail("failed", result.error);
  return ok([{ kind: "text", text: `已停止工作流 ${result.id}。这次不会把结果注入主会话。` }]);
}

function saveWorkflow(tokens: string[], ctx: CommandContext): CommandResult {
  const rt = activeWorkflowRuntime();
  if (!rt) return fail("failed", "当前会话没有工作流运行时。");
  const saved = saveNamedWorkflow({
    tokens,
    runs: rt.list(),
    sourceFor: (id) => rt.sourceFor(id),
    nameTaken: (name) => workflowNameTaken(name, ctx),
  });
  if (!saved.ok) return fail("failed", saved.error);
  return ok([
    {
      kind: "text",
      text: `已保存工作流 /${saved.name} → ${saved.path}（API v${WORKFLOW_API_VERSION}，无参；再跑直接执行这份源码）。`,
    },
  ]);
}
