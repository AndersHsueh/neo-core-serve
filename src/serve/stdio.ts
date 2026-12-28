/**
 * serve/stdio.ts — 行分隔帧传输（测试/PTY/嵌入）。
 *
 * stdout 只出协议帧；日志/错误一律 stderr。
 */
import { createInterface } from "node:readline";
import { decodeFrame, frameTooLarge, tooLargeResult } from "./frames.ts";
import type { ServerMessage } from "../protocol/types.ts";
import { dispatchCommand, eventFrame, makeResult, readyFrame } from "./dispatch.ts";
import type { HostPort } from "./types.ts";

export interface StdioOptions {
  coreVersion: string;
  /** 启动时先推送的事件（例如恢复提示） */
  bootEvents?: unknown[];
}

export async function runStdio(host: HostPort, opts: StdioOptions): Promise<number> {
  const write = (msg: ServerMessage): void => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };
  const send = { frame: write };

  const unsub = host.onEvent((event) => write(eventFrame(host, event)));
  write(readyFrame(host, opts.coreVersion));

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (text === "") continue;
    if (frameTooLarge(text)) {
      write(tooLargeResult(text));
      continue;
    }
    const decoded = decodeFrame(text);
    if (!decoded.ok) {
      write(makeResult(decoded.id, false, decoded.error));
      continue;
    }
    await dispatchCommand({ host, coreVersion: opts.coreVersion, send }, decoded.id, decoded.command);
  }

  unsub();
  await host.close();
  return 0;
}

