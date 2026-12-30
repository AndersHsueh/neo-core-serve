/**
 * issue #178（迁 neo-cli）：删除默认移入垃圾桶，覆盖前先留底。
 *
 * 验收：
 *  - 本机 rm / find -delete 之后，原文件能从垃圾桶或 ~/temp/neo-trash/ 找回，并能看到原路径
 *  - 没有系统垃圾桶时走 ~/temp/neo-trash/
 *  - 经 ssh 的远端 rm 留在远端机器上（无真实远端时用假 ssh 执行远端命令并记录改写）
 *  - 覆盖已有文件之前旧内容被保留
 *  - 移动失败时不删除原文件，并报告失败
 *  - 用户没有明文点名清理 ~/temp 时，不会真正删除
 *
 * 隔离：每个用例在子进程里跑，HOME/PATH/NEO_TMP_DIR 只作用于该进程，
 * 不碰真实 HOME 与 ~/.neo/settings.json，不发外网请求，不连真实远端。
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Message } from "../../../src/core/llm.ts";
import { lastHumanText, previousHumanText, userMessage } from "../../../src/core/agent/userInput.ts";

const ROOT = mkdtempSync(join(tmpdir(), "neo-178-"));
const REPO = join(import.meta.dir, "..", "..", "..");

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

interface Sandbox {
  home: string;
  cwd: string;
  path: string;
}

function makeSandbox(opts: { hideSystemTrash?: boolean; extraPath?: string } = {}): Sandbox {
  const home = mkdtempSync(join(ROOT, "home-"));
  const cwd = mkdtempSync(join(ROOT, "cwd-"));
  mkdirSync(join(home, "temp"), { recursive: true });
  let path: string;
  if (opts.hideSystemTrash) {
    const safeBin = mkdtempSync(join(ROOT, "safe-bin-"));
    for (const name of [
      "bash",
      "sh",
      "cat",
      "mv",
      "cp",
      "mkdir",
      "chmod",
      "date",
      "basename",
      "dirname",
      "sed",
      "cut",
      "tail",
      "tr",
      "base64",
      "rm",
      "find",
      "ls",
      "pwd",
      "env",
      "mktemp",
    ]) {
      const src = [`/usr/bin/${name}`, `/bin/${name}`].find((p) => existsSync(p));
      if (src) {
        writeFileSync(join(safeBin, name), readFileSync(src));
        chmodSync(join(safeBin, name), 0o755);
      }
    }
    path = `${opts.extraPath ? `${opts.extraPath}:` : ""}${safeBin}`;
  } else {
    path = `${opts.extraPath ? `${opts.extraPath}:` : ""}${process.env["PATH"] ?? "/usr/bin:/bin"}`;
  }
  return { home, cwd, path };
}

interface FakeGioEnv {
  bin: string;
  gioLog: string;
  gioLanding: string;
}

/** 假的 uname（输出固定值）与假的 gio（记录调用，trash 子命令把文件 mv 到 landing 目录）。 */
function makeFakeGioEnv(unameOutput: string): FakeGioEnv {
  const bin = mkdtempSync(join(ROOT, "gio-bin-"));
  const gioLog = join(bin, "gio-calls.log");
  const gioLanding = join(bin, "gio-landing");
  const realMv = ["/usr/bin/mv", "/bin/mv"].find((p) => existsSync(p)) ?? "/bin/mv";
  writeFileSync(join(bin, "uname"), `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(unameOutput)}\n`, "utf8");
  chmodSync(join(bin, "uname"), 0o755);
  writeFileSync(
    join(bin, "gio"),
    `#!/bin/sh
printf 'gio %s\\n' "$*" >> ${JSON.stringify(gioLog)}
cmd="$1"
shift
if [ "$cmd" != trash ]; then
  exit 0
fi
mkdir -p ${JSON.stringify(gioLanding)}
for arg in "$@"; do
  [ "$arg" = "--" ] && continue
  ${JSON.stringify(realMv)} -- "$arg" ${JSON.stringify(gioLanding)}/ || exit 1
done
exit 0
`,
    "utf8",
  );
  chmodSync(join(bin, "gio"), 0o755);
  return { bin, gioLog, gioLanding };
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let names: string[] = [];
    try {
      names = readdirSync(cur);
    } catch {
      continue;
    }
    for (const name of names) {
      const p = join(cur, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(p);
      else out.push(p);
    }
  }
  return out;
}

function recover(home: string, originalPath: string, content: string): { found: string; originNoted: boolean } {
  const roots = [
    join(home, "temp", "neo-trash"),
    join(home, ".local", "share", "Trash"),
    join(home, ".Trash"),
  ];
  const files = roots.flatMap(walkFiles);
  const hit = files.find((p) => {
    try {
      return readFileSync(p, "utf8") === content;
    } catch {
      return false;
    }
  });
  if (!hit) {
    throw new Error(
      `未找回内容 ${JSON.stringify(content)}。已扫描：${roots.join(", ")}；文件：${files.join(", ") || "（空）"}`,
    );
  }
  const originNoted =
    files.some((p) => {
      try {
        return readFileSync(p, "utf8").includes(originalPath);
      } catch {
        return false;
      }
    }) ||
    hit.includes(encodeURIComponent(originalPath)) ||
    hit.includes(originalPath.replaceAll("/", "%2F"));
  return { found: hit, originNoted };
}

interface DispatchResult {
  ok: boolean;
  output: string;
}

async function runDispatch(
  box: Sandbox,
  tool: string,
  args: Record<string, unknown>,
  userText?: string,
): Promise<DispatchResult> {
  const payload = JSON.stringify({ tool, args, userText: userText ?? "", cwd: box.cwd });
  const script = `
    import { dispatch } from ${JSON.stringify(join(REPO, "src/core/tools/index.ts"))};
    const payload = ${JSON.stringify(payload)};
    const { tool, args, userText, cwd } = JSON.parse(payload);
    const ctx = {
      cfg: { cwd, toolOutputLimit: 30000, shell: { path: "/bin/bash", login: false, args: null } },
      approve: async () => true,
      userText,
    };
    const r = await dispatch(tool, JSON.stringify(args), ctx);
    process.stdout.write(JSON.stringify({ ok: r.ok, output: r.output }));
  `;
  const bunBin = process.execPath;
  const bunDir = bunBin.includes("/") ? bunBin.slice(0, bunBin.lastIndexOf("/")) : "";
  const proc = Bun.spawn([bunBin, "-e", script], {
    cwd: REPO,
    env: {
      ...process.env,
      HOME: box.home,
      PATH: bunDir ? `${box.path}:${bunDir}` : box.path,
      NEO_TMP_DIR: join(box.home, ".neo", "tmp"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`isolated dispatch failed (${code}): ${err || out}`);
  }
  return JSON.parse(out) as DispatchResult;
}

describe.skipIf(process.platform === "win32")("issue #178 删除进垃圾桶", () => {
  test("#178 本机 rm 之后原文件能从垃圾桶或 ~/temp/neo-trash/ 找回，并能看到原路径", async () => {
    const box = makeSandbox();
    const target = join(box.cwd, "keep-rm.txt");
    writeFileSync(target, "rm-payload-178", "utf8");
    const r = await runDispatch(box, "shell", { command: `rm ${JSON.stringify(target)}` });
    expect(r.ok).toBe(true);
    expect(existsSync(target)).toBe(false);
    const rec = recover(box.home, target, "rm-payload-178");
    expect(rec.originNoted).toBe(true);
  });

  test("#178 本机 find -delete 之后原文件能找回，并能看到原路径", async () => {
    const box = makeSandbox();
    const target = join(box.cwd, "keep-find.txt");
    writeFileSync(target, "find-payload-178", "utf8");
    const r = await runDispatch(box, "shell", {
      command: `find ${JSON.stringify(box.cwd)} -name keep-find.txt -delete`,
    });
    expect(r.ok).toBe(true);
    expect(existsSync(target)).toBe(false);
    const rec = recover(box.home, target, "find-payload-178");
    expect(rec.originNoted).toBe(true);
  });

  test("#178 没有系统垃圾桶时走 ~/temp/neo-trash/，并记下原路径", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const target = join(box.cwd, "no-sys-trash.txt");
    writeFileSync(target, "fallback-payload-178", "utf8");
    const r = await runDispatch(box, "shell", { command: `rm ${JSON.stringify(target)}` });
    expect(r.ok).toBe(true);
    expect(existsSync(target)).toBe(false);
    const neoTrash = join(box.home, "temp", "neo-trash");
    expect(existsSync(neoTrash)).toBe(true);
    const rec = recover(box.home, target, "fallback-payload-178");
    expect(rec.found.startsWith(neoTrash)).toBe(true);
    expect(rec.originNoted).toBe(true);
  });

  test("#178 Darwin 上不把 gio 当系统垃圾桶：不调 gio trash，删除走 neo-trash 留底", async () => {
    const darwinEnv = makeFakeGioEnv("Darwin");
    const linuxEnv = makeFakeGioEnv("Linux");

    // Darwin：PATH 里有 gio 也不判定有系统垃圾桶，不调用 gio trash，文件走 neo-trash 留底
    const darwinBox = makeSandbox({ extraPath: darwinEnv.bin, hideSystemTrash: true });
    const darwinTarget = join(darwinBox.cwd, "darwin-skip-gio.txt");
    writeFileSync(darwinTarget, "darwin-payload-178", "utf8");
    const r1 = await runDispatch(darwinBox, "shell", { command: `rm ${JSON.stringify(darwinTarget)}` });
    expect(r1.ok).toBe(true);
    expect(existsSync(darwinTarget)).toBe(false);
    expect(existsSync(darwinEnv.gioLog)).toBe(false);
    expect(walkFiles(darwinEnv.gioLanding)).toEqual([]);
    const neoTrash = join(darwinBox.home, "temp", "neo-trash");
    const rec = recover(darwinBox.home, darwinTarget, "darwin-payload-178");
    expect(rec.found.startsWith(neoTrash)).toBe(true);
    expect(rec.originNoted).toBe(true);

    // 非 Darwin：gio 仍是系统垃圾桶，gio trash 被调用，文件归假 gio 处理而不是 neo-trash
    const linuxBox = makeSandbox({ extraPath: linuxEnv.bin, hideSystemTrash: true });
    const linuxTarget = join(linuxBox.cwd, "linux-keeps-gio.txt");
    writeFileSync(linuxTarget, "linux-payload-178", "utf8");
    const r2 = await runDispatch(linuxBox, "shell", { command: `rm ${JSON.stringify(linuxTarget)}` });
    expect(r2.ok).toBe(true);
    expect(existsSync(linuxTarget)).toBe(false);
    expect(existsSync(linuxEnv.gioLog)).toBe(true);
    expect(readFileSync(linuxEnv.gioLog, "utf8")).toContain("gio trash");
    const landed = walkFiles(linuxEnv.gioLanding);
    expect(landed).toHaveLength(1);
    expect(readFileSync(landed[0]!, "utf8")).toBe("linux-payload-178");
    const fellBackToNeoTrash = walkFiles(join(linuxBox.home, "temp", "neo-trash")).some((p) => {
      try {
        return readFileSync(p, "utf8") === "linux-payload-178";
      } catch {
        return false;
      }
    });
    expect(fellBackToNeoTrash).toBe(false);
  });

  test("#178 经 ssh 的远端 rm 留在远端机器，不落在本机", async () => {
    const remoteHome = mkdtempSync(join(ROOT, "remote-home-"));
    mkdirSync(join(remoteHome, "temp"), { recursive: true });
    const remoteCwd = mkdtempSync(join(ROOT, "remote-cwd-"));
    const remoteFile = join(remoteCwd, "remote-rm.txt");
    writeFileSync(remoteFile, "remote-payload-178", "utf8");

    const fakeBin = mkdtempSync(join(ROOT, "fake-bin-"));
    const logFile = join(fakeBin, "ssh-argv.log");
    const fakeSsh = join(fakeBin, "ssh");
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
host=""
cmd=""
seen_host=0
while [ $# -gt 0 ]; do
  case "$1" in
    -*) shift ;;
    *)
      if [ "$seen_host" -eq 0 ]; then
        host="$1"
        seen_host=1
        shift
      else
        if [ -n "$cmd" ]; then cmd="$cmd $1"; else cmd="$1"; fi
        shift
      fi
      ;;
  esac
done
if [ -z "$cmd" ]; then
  echo "fake ssh: missing remote command" >&2
  exit 2
fi
HOME=${JSON.stringify(remoteHome)} PATH="/usr/bin:/bin" /bin/sh -c "$cmd"
`,
      "utf8",
    );
    chmodSync(fakeSsh, 0o755);

    const box = makeSandbox({ extraPath: fakeBin, hideSystemTrash: true });
    const r = await runDispatch(box, "shell", { command: `ssh fakehost rm ${JSON.stringify(remoteFile)}` });
    expect(r.ok).toBe(true);
    expect(existsSync(remoteFile)).toBe(false);
    const rec = recover(remoteHome, remoteFile, "remote-payload-178");
    expect(rec.originNoted).toBe(true);
    const localHits = walkFiles(join(box.home, "temp", "neo-trash")).filter((p) => {
      try {
        return readFileSync(p, "utf8") === "remote-payload-178";
      } catch {
        return false;
      }
    });
    expect(localHits).toEqual([]);
    const logged = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.includes("neo-trash") || logged.includes("gio trash") || logged.includes("NEO_TRASH")).toBe(true);
  });

  test("#178 移动失败时不删除原文件，并报告失败", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const target = join(box.cwd, "cannot-move.txt");
    writeFileSync(target, "stay-put-178", "utf8");
    rmSync(join(box.home, "temp"), { recursive: true, force: true });
    writeFileSync(join(box.home, "temp"), "not-a-dir", "utf8");
    const r = await runDispatch(box, "shell", { command: `rm ${JSON.stringify(target)}` });
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("stay-put-178");
    expect(r.output).toMatch(/\[exit [1-9]/);
    expect(r.output).toMatch(/失败|无法|不能|未删除|neo-trash/);
  });

  test("#178 用户没有明文点名清理 ~/temp 时，不会真正删除", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const target = join(box.home, "temp", "model-wants-clean.txt");
    writeFileSync(target, "temp-payload-178", "utf8");
    const r = await runDispatch(box, "shell", { command: `rm ${JSON.stringify(target)}` }, "看看磁盘还剩多少");
    expect(r.ok).toBe(true);
    expect(existsSync(target)).toBe(false);
    const rec = recover(box.home, target, "temp-payload-178");
    expect(rec.originNoted).toBe(true);
  });

  test("#178 用户点名 a.log 时，rm -rf ~/temp 与 neo-trash、越界路径和子串文件都不会真正删除", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const named = join(box.home, "temp", "a.log");
    const short = join(box.home, "temp", "a");
    const outside = join(box.home, "outside.txt");
    const trashKeep = join(box.home, "temp", "neo-trash", "keep-backup.txt");
    mkdirSync(join(box.home, "temp", "neo-trash"), { recursive: true });
    writeFileSync(named, "named-a-log-178", "utf8");
    writeFileSync(short, "short-a-178", "utf8");
    writeFileSync(outside, "outside-178", "utf8");
    writeFileSync(trashKeep, "trash-keep-178", "utf8");
    const userText = "清理 ~/temp 里的 a.log";

    const stillThereOrRecoverable = (path: string, content: string): void => {
      if (existsSync(path) && readFileSync(path, "utf8") === content) return;
      recover(box.home, path, content);
    };

    await runDispatch(box, "shell", { command: `rm -rf ${JSON.stringify(join(box.home, "temp"))}` }, userText);
    stillThereOrRecoverable(named, "named-a-log-178");
    stillThereOrRecoverable(trashKeep, "trash-keep-178");

    mkdirSync(join(box.home, "temp", "neo-trash"), { recursive: true });
    if (!existsSync(trashKeep)) writeFileSync(trashKeep, "trash-keep-178", "utf8");
    await runDispatch(
      box,
      "shell",
      { command: `rm -rf ${JSON.stringify(join(box.home, "temp", "neo-trash"))}` },
      userText,
    );
    stillThereOrRecoverable(trashKeep, "trash-keep-178");

    writeFileSync(outside, "outside-178", "utf8");
    await runDispatch(
      box,
      "shell",
      { command: `rm ${JSON.stringify(join(box.home, "temp", "..", "outside.txt"))}` },
      userText,
    );
    stillThereOrRecoverable(outside, "outside-178");

    writeFileSync(short, "short-a-178", "utf8");
    await runDispatch(box, "shell", { command: `rm ${JSON.stringify(short)}` }, userText);
    stillThereOrRecoverable(short, "short-a-178");
  });

  test("#178 ssh -o 带空格的选项参数完整保留，不被拆碎", async () => {
    const remoteHome = mkdtempSync(join(ROOT, "remote-home-"));
    mkdirSync(join(remoteHome, "temp"), { recursive: true });
    const remoteFile = join(remoteHome, "opt-rm.txt");
    writeFileSync(remoteFile, "ssh-opt-178", "utf8");

    const fakeBin = mkdtempSync(join(ROOT, "fake-bin-"));
    const logFile = join(fakeBin, "ssh-argv.log");
    const fakeSsh = join(fakeBin, "ssh");
    writeFileSync(
      fakeSsh,
      `#!/bin/sh
: > ${JSON.stringify(logFile)}
for arg in "$@"; do
  printf '%s\\n' "$arg" >> ${JSON.stringify(logFile)}
done
# 最后一个参数是远端命令
cmd=""
for arg in "$@"; do
  cmd="$arg"
done
HOME=${JSON.stringify(remoteHome)} PATH="/usr/bin:/bin" /bin/sh -c "$cmd"
`,
      "utf8",
    );
    chmodSync(fakeSsh, 0o755);

    const box = makeSandbox({ extraPath: fakeBin, hideSystemTrash: true });
    const r = await runDispatch(box, "shell", {
      command: `ssh -o "StrictHostKeyChecking no" fakehost ${JSON.stringify(`rm ${remoteFile}`)}`,
    });
    expect(r.ok).toBe(true);
    const logged = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
    expect(logged).toContain("-o");
    expect(logged).toContain("StrictHostKeyChecking no");
    expect(logged.includes("StrictHostKeyChecking")).toBe(false);
    expect(existsSync(remoteFile)).toBe(false);
    recover(remoteHome, remoteFile, "ssh-opt-178");
  });

  test("#178 含空格或 * 的文件名能按字面移入垃圾桶", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const spaced = join(box.cwd, "file with space.txt");
    const starred = join(box.cwd, "star*.txt");
    const decoy = join(box.cwd, "starX.txt");
    writeFileSync(spaced, "space-payload-178", "utf8");
    writeFileSync(starred, "star-payload-178", "utf8");
    writeFileSync(decoy, "decoy-payload-178", "utf8");
    const r1 = await runDispatch(box, "shell", { command: `rm ${JSON.stringify(spaced)}` });
    expect(r1.ok).toBe(true);
    expect(existsSync(spaced)).toBe(false);
    recover(box.home, spaced, "space-payload-178");

    const r2 = await runDispatch(box, "shell", { command: `rm ${JSON.stringify(starred)}` });
    expect(r2.ok).toBe(true);
    expect(existsSync(starred)).toBe(false);
    expect(existsSync(decoy)).toBe(true);
    expect(readFileSync(decoy, "utf8")).toBe("decoy-payload-178");
    recover(box.home, starred, "star-payload-178");
  });

  test("#178 用户明文点名清理 ~/temp 里的文件时，允许真正删掉该文件", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const target = join(box.home, "temp", "user-named.txt");
    writeFileSync(target, "named-payload-178", "utf8");
    const r = await runDispatch(
      box,
      "shell",
      { command: `rm ${JSON.stringify(target)}` },
      "请清理 ~/temp/user-named.txt",
    );
    expect(r.ok).toBe(true);
    expect(existsSync(target)).toBe(false);
    const leftover = walkFiles(join(box.home, "temp", "neo-trash")).filter((p) => {
      try {
        return readFileSync(p, "utf8") === "named-payload-178";
      } catch {
        return false;
      }
    });
    expect(leftover).toEqual([]);
  });
});

describe("issue #178 覆盖写先留底", () => {
  test("#178 write_file 覆盖已有文件之前，旧内容被保留", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const target = join(box.cwd, "overwrite-write.txt");
    writeFileSync(target, "old-write-178", "utf8");
    const r = await runDispatch(box, "write_file", { path: target, content: "new-write-178" });
    expect(r.ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("new-write-178");
    const rec = recover(box.home, target, "old-write-178");
    expect(rec.originNoted).toBe(true);
  });

  test("#178 edit_file 改已有文件之前，旧内容被保留", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const target = join(box.cwd, "overwrite-edit.txt");
    writeFileSync(target, "old-edit-178", "utf8");
    const r = await runDispatch(box, "edit_file", {
      path: target,
      old_string: "old-edit-178",
      new_string: "new-edit-178",
    });
    expect(r.ok).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("new-edit-178");
    const rec = recover(box.home, target, "old-edit-178");
    expect(rec.originNoted).toBe(true);
  });

  test("#178 会覆盖已有文件的复制，在改掉旧内容之前先保留旧内容", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const src = join(box.cwd, "cp-src.txt");
    const dest = join(box.cwd, "cp-dest.txt");
    writeFileSync(src, "src-payload-178", "utf8");
    writeFileSync(dest, "old-dest-178", "utf8");
    const r = await runDispatch(box, "shell", {
      command: `cp ${JSON.stringify(src)} ${JSON.stringify(dest)}`,
    });
    expect(r.ok).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("src-payload-178");
    const rec = recover(box.home, dest, "old-dest-178");
    expect(rec.originNoted).toBe(true);
  });

  test("#178 覆盖留底失败时不改原文件", async () => {
    const box = makeSandbox({ hideSystemTrash: true });
    const target = join(box.cwd, "overwrite-fail.txt");
    writeFileSync(target, "keep-old-178", "utf8");
    rmSync(join(box.home, "temp"), { recursive: true, force: true });
    writeFileSync(join(box.home, "temp"), "not-a-dir", "utf8");
    const r = await runDispatch(box, "write_file", { path: target, content: "should-not-land" });
    expect(r.ok).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep-old-178");
  });
});

describe("userInput 真人原文记录（userText 来源，不进协议/会话 JSON）", () => {
  test("lastHumanText 返回最近一条真人输入原文，合成 user 消息不算", () => {
    const messages: Message[] = [];
    messages.push({ role: "user", content: "信箱合成消息：别的会话回信" });
    const human = userMessage({ text: "清理 ~/temp 里的 a.log", images: [] }, true);
    messages.push(human);
    messages.push({ role: "user", content: "压缩摘要占位" });
    expect(lastHumanText(messages)).toBe("清理 ~/temp 里的 a.log");
    expect(previousHumanText(messages)).toBe("清理 ~/temp 里的 a.log");
  });

  test("lastHumanText 截到 4096 码点，不撑爆命令行", () => {
    const text = "x".repeat(5000);
    const m = userMessage({ text, images: [] }, true);
    const got = lastHumanText([m]);
    expect(got.length).toBe(4096);
    expect(got).toBe("x".repeat(4096));
  });

  test("previousHumanText 只留 240 码点，与 userText 上限互不影响", () => {
    const text = "y".repeat(300);
    const m = userMessage({ text, images: [] }, true);
    expect(previousHumanText([m])?.length).toBe(240);
    expect(lastHumanText([m]).length).toBe(300);
  });

  test("带图片的真人输入也有 userText，但不进 240 码点样本", () => {
    const m = userMessage({ text: "看看这张图", images: ["data:image/png;base64,xx"] }, true);
    expect(previousHumanText([m])).toBeUndefined();
    expect(lastHumanText([m])).toBe("看看这张图");
  });
});
