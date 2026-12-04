/**
 * 工具层的路径解析助手（从 tools/index.ts 抽出）。
 *
 * 为什么单独成文件：read_file 要独立成模块（tools/index.ts 已 1000+ 行），
 * 而它必须走 PathPolicy —— 不能自己拼 resolve。抽出后 tools/index.ts 与
 * tools/readFile.ts 共用同一套解析，路径边界只有一处实现。
 *
 * 依赖方向：fsPaths.ts → core/path.ts（策略） + tools/types.ts（叶子）。
 * 不反向依赖 tools/index.ts，避免循环。
 */
import { existsSync, statSync } from "node:fs";

import { PathDeniedError, pathPolicyFor } from "../path.ts";
import { ToolError, type ToolCtx } from "./types.ts";

/**
 * 把 PathPolicy 的拒绝翻成对模型友好的 ToolError。
 *
 * - missing（文件/父目录不存在）保留原始文案（模型看得懂，也方便改路径重试）；
 * - outside/symlink/invalid 统一加「拒绝访问」前缀（工具层负样本断言该前缀）。
 */
export function toToolPathError(e: PathDeniedError): ToolError {
  if (e.kind === "missing") return new ToolError(e.message);
  return new ToolError(`拒绝访问：${e.message}`);
}

/** 读路径：存在性 + realpath + 必须位于 cwd（或显式豁免的用户级目录）内。 */
export function absRead(ctx: ToolCtx, p: string): string {
  if (!p || typeof p !== "string") throw new ToolError("缺少 path 参数");
  try {
    return pathPolicyFor(ctx.cfg).resolveRead(p);
  } catch (e) {
    if (e instanceof PathDeniedError) throw toToolPathError(e);
    throw e;
  }
}

/** 写路径：目标可不存在，但父目录必须存在且 realpath 在边界内。 */
export function absWrite(ctx: ToolCtx, p: string): string {
  if (!p || typeof p !== "string") throw new ToolError("缺少 path 参数");
  try {
    return pathPolicyFor(ctx.cfg).resolveWrite(p);
  } catch (e) {
    if (e instanceof PathDeniedError) throw toToolPathError(e);
    throw e;
  }
}

export function requireFile(p: string): string {
  if (!existsSync(p)) throw new ToolError(`文件不存在: ${p}`);
  const st = statSync(p);
  if (!st.isFile()) throw new ToolError(`不是文件: ${p}`);
  return p;
}

export function requireDir(p: string): string {
  if (!existsSync(p)) throw new ToolError(`目录不存在: ${p}`);
  const st = statSync(p);
  if (!st.isDirectory()) throw new ToolError(`不是目录: ${p}`);
  return p;
}
