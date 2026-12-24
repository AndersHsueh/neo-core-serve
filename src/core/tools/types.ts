/**
 * 工具层基础类型与注册表 —— 故意做成零内部依赖的叶子模块。
 *
 * 为什么单独拆出来：task 工具需要构造 Agent，而 Agent 又 import 工具集，
 * 直接放在 index.ts 会形成 task → agent → tools/index → task 的循环依赖。
 * 把类型与注册表下沉到叶子模块后，依赖链变成：
 *   types.ts（叶子）← agent.ts ← task.ts ← index.ts（组合根）
 * 循环消失，且 agent.ts 对工具层的依赖只剩类型与注册表，更干净。
 */
import type { ToolSpec } from "../llm.ts";
import type { Config } from "../config.ts";
import type { AskUserAnswer, AskUserRequest } from "../ui/askUser.ts";

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

const NOT_EXECUTED = Symbol("notExecuted");

/** 工具根本没执行（过期 write_file / 用户拒绝等）。走异常通道，dispatch 记 executed:false。 */
export function notExecuted(reason: string): never {
  const err = new ToolError(reason);
  Object.defineProperty(err, NOT_EXECUTED, { value: true, enumerable: false });
  throw err;
}

export function isNotExecuted(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as Record<symbol, unknown>)[NOT_EXECUTED] === true;
}

/**
 * 宿主代理暴露给工具的最小能力面（结构化类型，Agent 隐式满足，无需 import）。
 * 定义成接口而非直接引用 Agent：types.ts 是叶子模块，
 * 反向依赖 agent.ts 会复活 task → agent → tools 的循环依赖。
 */
export interface CompactHost {
  /** 登记一次上下文压缩请求；宿主在安全时机（工具循环收口）统一执行。 */
  requestCompact(): void;
}

/** 写文件检查点（P0-4）。结构化类型，避免工具层反向依赖 checkpoint 模块。 */
export interface CheckpointSink {
  beforeWrite(path: string, op: string): unknown;
}

export type StaleFileKind = "stale" | "stale-too-large";

/**
 * 会话内文件指纹（C-Freshness / neo-cli #94）。结构化类型，避免 types.ts 反向依赖实现模块。
 * write_file 覆盖前用它检测中间改动；不传 = 不检查（测试裸 ctx / 未接线时）。
 */
export interface FileFreshnessTracker {
  recordCompleteRead(path: string, content: string): void;
  recordCompleteWrite(path: string, content: string): void;
  /** 未启用或未过期返回 null。 */
  staleKind(path: string): StaleFileKind | null;
}

export interface ToolCtx {
  cfg: Config;
  /** 敏感操作审批，返回 true 才执行。 */
  approve: (tool: string, detail: string) => Promise<boolean>;
  /**
   * 写盘前的检查点入口（可选）。write_file / edit_file 在审批通过后调用；
   * 不传 = 不做快照（测试裸 ctx / 子代理未接线时）。
   */
  checkpoint?: CheckpointSink;
  /**
   * 会话内文件指纹（C-Freshness / neo-cli #94，可选）。write_file 在审批之前查询；
   * 不传 = 不检查（测试裸 ctx / 未接线时）。
   */
  fileFreshness?: FileFreshnessTracker;
  /**
   * 宿主代理（可选，测试的裸 ctx 可不传）。compact_ctx 用它登记压缩请求。
   */
  host?: CompactHost;
  /** 取消信号（Ctrl+C）。 */
  signal?: AbortSignal;
  /** plan 模式（只读）：禁止一切写盘副作用，包括工具输出落盘。 */
  readOnly?: boolean;
  /**
   * 本轮真人用户原文（issue #178）。只有用户明文点名清理 ~/temp 里的文件时，
   * 删除守卫才允许真正 unlink。不传 = 一律移走，不永久删除。
   */
  userText?: string;
  /** 由 agent 注入，让工具能观察取消。 */
  onNotice?: (msg: string) => void;
  /**
   * 长任务进度上报（可选）。
   * task 工具用它把子代理的轮次进度推进到主循环的 spinner 上，
   * 否则子代理运行的几分钟里终端会显得像死掉了。
   */
  onProgress?: (msg: string) => void;
  /**
   * 向用户提问（v0.4.1 B2，仅交互 TUI 注入）。ask_user 工具用它打开模态；
   * 不传 = 非交互环境，工具会明确报错。
   */
  askUser?: (req: AskUserRequest) => Promise<AskUserAnswer>;
  /** 强制关闭当前提问模态（宿主 abort 时用）。 */
  cancelAskUser?: () => void;
}

/**
 * 工具的手段/目标分层（2026-10-26）。
 *
 * 为什么需要：跑偏的会话不是「不干活」，而是**手段逐步升格成目标**
 * （找出作者 → 拿到答案 → 打通外部连接 → 连 DNS 找出口）。
 * 每步都有真实进展，心跳满格方向全错。这里给工具打标签，
 * 让宿主能数出「连续几次只扩展手段、没产出事实」。
 *
 * - `evidence`：产出关于世界的事实（读文件、搜索、抓网页）。
 * - `capability`：只扩展「能做什么」，不直接产出事实（shell 外联、
 *   发消息找外援、派子代理、加载技能）。
 * - `neither`：交付或管理动作，不参与偏离判定（写文件、记忆、压缩、提问）。
 *
 * 注意 `shell` 归 capability 而非 evidence：它能 `cat` 也能 `curl`，
 * 宿主无法在分类层面区分。规则是「**连续** N 次 capability 无 evidence」，
 * 偶尔用 shell 查东西不会触发，连续用才会 —— 这正是要抓的形态。
 */
export type ToolKind = "evidence" | "capability" | "neither";

export interface ToolImpl {
  spec: ToolSpec;
  /** 是否属于敏感操作（需要审批）。 */
  sensitive: boolean;
  /** 手段/目标分层。缺省视为 "neither"（不参与偏离判定）。 */
  kind?: ToolKind;
  /**
   * 纯文本结果，或 { text, images? } —— images 是 data URL 数组，
   * 由主循环在整轮 tool 消息回填完毕后追加的 user 消息里交给模型。
   * 返回纯 string 的工具行为完全不变。
   */
  execute: (
    args: Record<string, unknown>,
    ctx: ToolCtx,
  ) => Promise<string | ToolOutput> | string | ToolOutput;
}

/**
 * 工具输出：文本 + 可选视觉附件。
 * images 与 text 同源（同一次 read_file 调用产出），模型看到的是
 * 「文本说明 + 紧随的图片」—— 挂点在 agent 工具循环收口处的图片 flush。
 */
export interface ToolOutput {
  text: string;
  /** data URL 数组（data:image/…;base64,…）；空/缺省 = 无图。 */
  images?: string[];
}

export interface DispatchResult {
  ok: boolean;
  output: string;
  truncated: boolean;
  /**
   * 工具是否真正跑过。未知工具 / 参数非法等连工具都没进的调用为 false，
   * 必须区别于「跑了但失败」。缺省（undefined）视为已执行。
   */
  executed?: boolean;
  /**
   * 视觉附件：本次工具调用产出的 data URL 图片。
   * dispatch 只在 ok:true 且非空时携带；主循环在整轮 tool 消息回填完毕后
   * 追加一条 user 消息交给模型。不参与 limitOutput 的文本预算。
   */
  images?: string[];
}
