/**
 * 交互会话接上工作流运行时。serve 的主 SessionHost 视为交互会话。
 * 关掉开关时不拆掉已经在跑的表（界面不能假装它不存在）。
 */
import type { Agent } from "../agent.ts";
import type { Config } from "../config.ts";
import { workflowsEnableLine, workflowsEnabled, workflowsExposed } from "./flag.ts";
import { launchWorkflowAgent } from "./launch.ts";
import { applyWorkflowProtocolControl, readWorkflowProtocolSnapshot, type WorkflowProtocolAction, type WorkflowProtocolResult, type WorkflowProtocolSnapshot, type WorkflowSessionFlags } from "./protocol.ts";
import { workflowNameTaken } from "./command.ts";
import { activeWorkflowRuntime, bindWorkflowRuntime, WorkflowRuntime, workflowRunningCount } from "./runtime.ts";

export function sessionWorkflowFlags(opts: {
  mode: string;
  nonInteractive?: boolean;
  isSubagent?: boolean;
}): WorkflowSessionFlags {
  return {
    nonInteractive: opts.nonInteractive === true,
    isSubagent: opts.isSubagent === true,
    planning: opts.mode === "plan",
  };
}

export function installSessionWorkflows(opts: {
  agent: Agent;
  cfg: Config;
  interactive: boolean;
  ui: { info: (message: string) => void };
}): void {
  if (!opts.interactive || !workflowsEnabled(opts.cfg)) {
    if (workflowRunningCount() === 0) bindWorkflowRuntime(null);
    return;
  }
  const io = opts.agent.io;
  const originalConfirm = io.confirm.bind(io) as (question: string, signal?: AbortSignal, extra?: { sticky?: boolean }) => Promise<boolean>;
  const rt = new WorkflowRuntime({
    confirm: (question, signal) =>
      originalConfirm(question, signal, { sticky: /^(wf-\d+)\//.test(question) }),
    runAgent: (job) => launchWorkflowAgent(opts.agent, job),
  });
  bindWorkflowRuntime(rt);
  // 主会话、斜杠确认都进同一条队列。叶子是原来的 confirm，避免再入死锁。
  io.confirm = (question: string) => rt.confirmShared(question);
  announceWorkflowIfExposed(opts.agent, opts.cfg, opts.ui);
}

/** 规划态不打确认行。暴露变为真（例如离开规划）时再打，且只打一次。 */
export function announceWorkflowIfExposed(
  agent: Agent,
  cfg: Config,
  ui: { info: (message: string) => void },
): void {
  const rt = activeWorkflowRuntime();
  if (!rt || rt.enableAnnounced) return;
  const exposed = workflowsExposed(cfg, {
    nonInteractive: agent.opt.nonInteractive === true,
    isSubagent: agent.opt.isSubagent === true,
    planning: agent.mode === "plan",
  });
  if (!exposed) return;
  rt.enableAnnounced = true;
  ui.info(workflowsEnableLine());
}

export function readSessionWorkflowSnapshot(cfg: Config, flags: WorkflowSessionFlags): WorkflowProtocolSnapshot {
  return readWorkflowProtocolSnapshot(cfg, flags);
}

export function controlSessionWorkflow(
  action: WorkflowProtocolAction,
  args: { id?: string; name?: string },
  cfg: Config,
): WorkflowProtocolResult {
  return applyWorkflowProtocolControl(action, args, cfg, (name) => workflowNameTaken(name, { cfg }));
}

export function shutdownSessionWorkflows(): void {
  const rt = activeWorkflowRuntime();
  if (rt) {
    for (const run of rt.list()) {
      if (run.status === "running" || run.status === "paused") rt.stop(run.id);
    }
  }
  bindWorkflowRuntime(null);
}
