/**
 * 工作区图片 / PDF 进入 serve 的 read_file（对齐 neo-cli #98 现行语义）。
 *
 * 覆盖：
 *  - media/images 纯函数（扩展名/mime、PNG 编解码回环、降采样目标、prepareImage）
 *  - media/pdf 页范围解析与假 runner 的文本提取 / 缺依赖提示 / 离散页分段调用
 *  - read_file 经 PathPolicy：工作区内真实 PNG → 视觉附件；越界图片被拒
 *  - 普通文本路径行为不变（仍返回字符串，无 images）
 *  - Agent：工具轮次结束后追加携带 image_url 的 user 消息（位置在全部 tool 之后）
 *  - compact：flush 出的图片消息只留占位，不把 data URL 写进摘要
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  IMAGE_EXTENSIONS,
  decodePng,
  encodePng,
  isImagePath,
  mimeOfPath,
  prepareImage,
  resizeNearest,
  targetSize,
} from "../../../src/core/media/images.ts";
import {
  MAX_PAGES_PER_READ,
  MAX_TEXT_PAGES,
  pageRuns,
  parsePageRanges,
  pdfExtractText,
  pdfRenderPages,
  popplerMissingHint,
  readPdf,
} from "../../../src/core/media/pdf.ts";
import { readFile } from "../../../src/core/tools/readFile.ts";
import { dispatch } from "../../../src/core/tools/index.ts";
import type { ToolCtx, ToolOutput } from "../../../src/core/tools/types.ts";
import { Agent, type AgentIO } from "../../../src/core/agent.ts";
import { imageFlushMessage } from "../../../src/core/agent/images.ts";
import { planCompaction } from "../../../src/core/agent/compact.ts";
import type { Config, ModelTier } from "../../../src/core/config.ts";
import type { Message, StreamResult, ToolCall } from "../../../src/core/llm.ts";
import { DEFAULT_MAILBOX_CONFIG } from "../../../src/core/mailbox/types.ts";

const SANDBOX = mkdtempSync(join(tmpdir(), "neo-core-media-98-"));
const previousTmpDir = process.env["NEO_TMP_DIR"];

beforeAll(() => {
  // 工具输出落盘目录 / PDF 渲染临时目录都指向沙箱，不碰真实 ~/.neo。
  process.env["NEO_TMP_DIR"] = join(SANDBOX, "tmp");
});

afterAll(() => {
  if (previousTmpDir === undefined) delete process.env["NEO_TMP_DIR"];
  else process.env["NEO_TMP_DIR"] = previousTmpDir;
  rmSync(SANDBOX, { recursive: true, force: true });
});

/** 造一张真实可解码的 PNG（不依赖外部图片库）。 */
function fakePngBytes(width: number, height: number): Buffer {
  const px = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    px[i * 3] = (i * 37) % 256;
    px[i * 3 + 1] = (i * 91) % 256;
    px[i * 3 + 2] = (i * 13) % 256;
  }
  return encodePng({ width, height, channels: 3, data: px });
}

/** 工作区目录（PathPolicy 的 cwd 就是它）。 */
function workspace(name: string): string {
  const dir = join(SANDBOX, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 满足 PathPolicy 的 ToolCtx：文件必须落在 cfg.cwd 内。
 * 不写残缺 cfg 绕过策略 —— pathPolicyFor 会读 cfg.cwd / cfg.memory / cfg.skillsStore。
 */
function ctx(cwd: string): ToolCtx {
  return {
    cfg: {
      cwd,
      toolOutputLimit: 30_000,
      skillsStore: join(cwd, "skills"),
      memory: {
        enabled: false,
        userLevelDir: join(cwd, "mem"),
        userWikiDir: join(cwd, "wiki"),
        journalDir: join(cwd, "journal"),
      },
    } as unknown as Config,
    approve: async () => true,
  };
}

describe("media/images", () => {
  test("扩展名检测与 mime", () => {
    expect(isImagePath("a.png")).toBe(true);
    expect(isImagePath("A.JPG")).toBe(true);
    expect(isImagePath("b.webp")).toBe(true);
    expect(isImagePath("c.pdf")).toBe(false);
    expect(isImagePath("noext")).toBe(false);
    expect(mimeOfPath("x.jpeg")).toBe("image/jpeg");
    expect(mimeOfPath("x.txt")).toBe("application/octet-stream");
    expect(IMAGE_EXTENSIONS.has(".gif")).toBe(true);
  });

  test("PNG 编码 → 解码回环 + 降采样目标", () => {
    const bytes = fakePngBytes(4, 2);
    const img = decodePng(bytes);
    expect(img).not.toBeNull();
    expect(img!.width).toBe(4);
    expect(img!.height).toBe(2);
    expect(img!.channels).toBe(3);
    const round = decodePng(encodePng(img!));
    expect(round).not.toBeNull();
    expect(Array.from(round!.data)).toEqual(Array.from(img!.data));
    expect(targetSize(2000, 1000, 1568)).toEqual({ width: 1568, height: 784 });
    expect(targetSize(1000, 500, 1568)).toBeNull();
    const small = resizeNearest(img!, 2, 1);
    expect(small.width).toBe(2);
    expect(small.height).toBe(1);
  });

  test("prepareImage：小图原样", () => {
    const dir = workspace("img-small");
    const p = join(dir, "shot.png");
    writeFileSync(p, fakePngBytes(8, 4));
    const r = prepareImage(p);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      expect(r.scaledNote).toBeNull();
    }
  });

  test("prepareImage：过大 PNG 本地降采样；不能缩放的格式拒绝并说明", () => {
    const dir = workspace("img-large");
    // 1700×1000 的 PNG（无压缩存储块）约 5.1MB > MAX_IMAGE_BYTES(5MB)
    const big = join(dir, "big.png");
    writeFileSync(big, fakePngBytes(1700, 1000));
    const r = prepareImage(big);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.scaledNote).toContain("已降采样");
      expect(r.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      expect(r.bytes).toBeLessThan(5_000_000);
    }

    // JPEG 之类不能本地降采样的格式：如实拒绝并给出可执行说明，不假装成功
    const jpg = join(dir, "big.jpg");
    writeFileSync(jpg, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5_100_000)]));
    const r2 = prepareImage(jpg);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.reason).toContain("过大");
      expect(r2.reason).toContain("PNG");
    }
  });
});

describe("media/pdf", () => {
  test("parsePageRanges：合法 / 超上限 / 非法", () => {
    expect(parsePageRanges("1-3", 10)).toEqual([1, 2, 3]);
    expect(parsePageRanges("5", 10)).toEqual([5]);
    expect(parsePageRanges("1,3-4", 10)).toEqual([1, 3, 4]);
    expect(parsePageRanges("9-20", 10)).toEqual([9, 10]);
    expect(parsePageRanges("1-40", 100)).toBe("too-many");
    expect(parsePageRanges("abc", 10)).toBe("invalid");
    expect(parsePageRanges("3-1", 10)).toBe("invalid");
    expect(MAX_PAGES_PER_READ).toBe(20);
    expect(MAX_TEXT_PAGES).toBe(10);
  });

  test("pdfExtractText：假 runner 正常提取 + 超页数拒绝", () => {
    const dir = workspace("pdf-extract");
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 3");
    const run = (cmd: string, args: string[]) => {
      expect(cmd).toBe("pdftotext");
      // 整份路径也显式 -f/-l（1..total），与 pages 路径同一调用形状
      expect(args).toEqual(["-f", "1", "-l", "3", p, "-"]);
      return { ok: true, stdout: Buffer.from("hello pdf"), stderr: "" };
    };
    const r = pdfExtractText(p, { runner: run });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain("hello pdf");

    const big = join(dir, "big.pdf");
    writeFileSync(big, "%PDF-1.4 /Type /Pages /Count 25");
    const r2 = pdfExtractText(big, {});
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toContain("pages");
  });

  test("pdfExtractText：缺 pdftotext 给可安装说明", () => {
    const dir = workspace("pdf-missing");
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 2");
    const r = pdfExtractText(p, {
      runner: () => ({ ok: false, stdout: Buffer.alloc(0), stderr: "spawn pdftotext ENOENT" }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(popplerMissingHint("pdftotext"));
    if (!r.ok) expect(r.reason).toContain("brew install poppler");
    if (!r.ok) expect(r.reason).toContain("apt install poppler-utils");
  });

  test('pages="1,20" 离散页：逐段调用，不是 1–20 闭区间', () => {
    expect(pageRuns([1, 20])).toEqual([
      [1, 1],
      [20, 20],
    ]);
    expect(pageRuns([1, 2, 3, 7])).toEqual([
      [1, 3],
      [7, 7],
    ]);
    const dir = workspace("pdf-discrete-extract");
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 25");
    const calls: string[] = [];
    const r = pdfExtractText(p, {
      pages: "1,20",
      runner: (_cmd, args) => {
        calls.push(args.join(" "));
        return { ok: true, stdout: Buffer.from("t"), stderr: "" };
      },
    });
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.includes("-f 1 -l 1"))).toBe(true);
    expect(calls.some((c) => c.includes("-f 20 -l 20"))).toBe(true);
    // 禁止闭区间退化：-f 1 -l 20 会把 2..19 也带进来
    expect(calls.some((c) => c.includes("-f 1 -l 20"))).toBe(false);
  });

  test("pdfRenderPages 离散页逐段渲染（两段独立 pdftoppm 调用）", () => {
    const dir = workspace("pdf-discrete-render");
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 25");
    const calls: string[] = [];
    const r = pdfRenderPages(p, "1,20", {
      runner: (cmd, args) => {
        if (cmd === "pdftoppm") calls.push(args.join(" "));
        return { ok: true, stdout: Buffer.alloc(0), stderr: "" };
      },
    });
    // 假 runner 不产文件 → ok:false 是预期；锁的是调用形状
    expect(r.ok).toBe(false);
    expect(calls.length).toBe(2);
    expect(calls[0]).toContain("-f 1 -l 1");
    expect(calls[1]).toContain("-f 20 -l 20");
  });

  test("pdfRenderPages：缺 pdftoppm 给可安装说明", () => {
    const dir = workspace("pdf-missing-render");
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 2");
    const r = pdfRenderPages(p, "1", {
      runner: () => ({ ok: false, stdout: Buffer.alloc(0), stderr: "spawn pdftoppm ENOENT" }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(popplerMissingHint("pdftoppm"));
  });

  test("readPdf：有 pages → 渲染成视觉附件（假 runner 产出 PNG）", () => {
    const dir = workspace("pdf-read-render");
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 2");
    const r = readPdf(p, {
      pages: "1",
      // 假 pdftoppm：按真实命名规则在输出前缀旁写出 page-<n>.png
      runner: (cmd, args) => {
        expect(cmd).toBe("pdftoppm");
        const prefix = args[args.length - 1]!;
        writeFileSync(`${prefix}-1.png`, fakePngBytes(4, 2));
        return { ok: true, stdout: Buffer.alloc(0), stderr: "" };
      },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBeNull();
      expect(r.images.length).toBe(1);
      expect(r.images[0]!.startsWith("data:image/png;base64,")).toBe(true);
      expect(r.note).toContain("第 1 页");
    }
  });

  test("readPdf：无 pages → 文本层（假 runner）", () => {
    const dir = workspace("pdf-read-text");
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 2");
    const r = readPdf(p, {
      runner: () => ({ ok: true, stdout: Buffer.from("PDF 正文"), stderr: "" }),
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toContain("PDF 正文");
      expect(r.images).toEqual([]);
    }
  });
});

describe("read_file 图片/PDF（经 PathPolicy）", () => {
  test("PNG → 视觉附件（ToolOutput.images），text 含文件名", () => {
    const dir = workspace("read-png");
    const p = join(dir, "ui.png");
    writeFileSync(p, fakePngBytes(6, 3));
    const out = readFile.execute({ path: p }, ctx(dir)) as ToolOutput;
    expect(typeof out).toBe("object");
    expect(out.images!.length).toBe(1);
    expect(out.images![0]!.startsWith("data:image/png;base64,")).toBe(true);
    expect(out.text).toContain("ui.png");
  });

  test("dispatch 透传 images：output 含行内容/说明，images 不占文本预算", async () => {
    const dir = workspace("read-png-dispatch");
    const p = join(dir, "shot.png");
    writeFileSync(p, fakePngBytes(4, 2));
    const r = await dispatch("read_file", JSON.stringify({ path: p }), ctx(dir));
    expect(r.ok).toBe(true);
    expect(r.images!.length).toBe(1);
    expect(r.images![0]!.startsWith("data:image/png;base64,")).toBe(true);
    expect(r.output).toContain("shot.png");
  });

  test("普通文本路径行为不变：仍返回字符串，dispatch 无 images", async () => {
    const dir = workspace("read-text");
    const p = join(dir, "t.txt");
    writeFileSync(p, "line1\nline2");
    const out = readFile.execute({ path: p }, ctx(dir)) as string;
    expect(typeof out).toBe("string");
    expect(out).toContain("line2");

    const r = await dispatch("read_file", JSON.stringify({ path: p }), ctx(dir));
    expect(r.ok).toBe(true);
    expect(r.output).toContain("line2");
    expect(r.images).toBeUndefined();
  });

  test("PathPolicy 负样本：工作区外的图片被拒", () => {
    const outside = join(SANDBOX, "outside.png");
    writeFileSync(outside, fakePngBytes(2, 2));
    const dir = workspace("read-outside");
    let reason = "";
    try {
      readFile.execute({ path: outside }, ctx(dir));
      reason = "no-throw";
    } catch (e) {
      reason = (e as Error).message;
    }
    expect(reason).toContain("拒绝访问");
  });

  test("PDF 超过整份上限：明确要求 pages", () => {
    const dir = workspace("read-pdf-big");
    const p = join(dir, "spec.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 30");
    let reason = "";
    try {
      readFile.execute({ path: p }, ctx(dir));
      reason = "no-throw";
    } catch (e) {
      reason = (e as Error).message;
    }
    expect(reason).toContain("pages");
    expect(reason).toContain("20");
  });

  test("PDF 不支持 offset/limit：给出 pages 用法说明", () => {
    const dir = workspace("read-pdf-offset");
    const p = join(dir, "spec.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 3");
    let reason = "";
    try {
      readFile.execute({ path: p, offset: 2 }, ctx(dir));
      reason = "no-throw";
    } catch (e) {
      reason = (e as Error).message;
    }
    expect(reason).toContain("pages");
  });
});

/* ------------------------------------------------------------------ */
/* Agent：工具轮次后的图片 flush                                        */
/* ------------------------------------------------------------------ */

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

function makeCfg(cwd: string, over: Partial<Config> = {}): Config {
  const route = { provider: "p1", model: null, fallbackAllowed: true };
  const tiers = ["default", "deep_reasoning", "balanced", "fast"] as const satisfies readonly ModelTier[];
  const routes = {} as Config["routes"];
  for (const t of tiers) routes[t] = route;
  return {
    providerName: "p1",
    providerType: "openai",
    apiKey: "k",
    baseUrl: "http://localhost:0",
    modelTier: "default",
    model: "m-default",
    providers: [],
    routes,
    classifierModel: "x",
    classifierProvider: "p1",
    legacyFormat: false,
    maxTokens: 256,
    temperature: 0,
    contextWindow: 100_000,
    globalDefaults: { maxTokens: 256, temperature: 0, contextWindow: 100_000 },
    compactThreshold: 0.9,
    maxToolIterations: 10,
    toolOutputLimit: 30_000,
    theme: "matrix",
    showReasoning: false,
    toolcallInfoDetails: false,
    paste: { foldLines: 3, foldChars: 300, imageMaxBytes: 8_388_608 },
    mailbox: DEFAULT_MAILBOX_CONFIG,
    crossSessionInbound: "auto",
    cwd,
    modelFallback: [],
    settingsPath: null,
    skillsStore: join(cwd, "skills"),
    memory: {
      enabled: false,
      userLevelDir: join(cwd, "mem"),
      userWikiDir: join(cwd, "wiki"),
      journalDir: join(cwd, "journal"),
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

function result(over: Partial<StreamResult> = {}): StreamResult {
  return {
    content: "",
    reasoning: "",
    toolCalls: [],
    finishReason: "stop",
    usage: null,
    raw: null,
    ...over,
  };
}

function tc(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function scriptedStream(rounds: StreamResult[]) {
  let i = 0;
  return async (_cfg: Config, _messages: unknown, _tools: unknown, handlers?: { onContent?: (d: string) => void }) => {
    const r = rounds[i];
    if (!r) throw new Error(`scripted stream exhausted at round ${i + 1}`);
    i += 1;
    if (r.content) handlers?.onContent?.(r.content);
    return r;
  };
}

describe("Agent 工具结果图片 flush", () => {
  test("read_file 读图后：全部 tool 消息之后追加带 image_url 的 user 消息", async () => {
    const dir = workspace("agent-flush");
    const p = join(dir, "ui.png");
    writeFileSync(p, fakePngBytes(6, 3));

    const agent = new Agent({
      cfg: makeCfg(dir),
      console: silentIo(),
      mode: "auto-all",
      systemPrompt: "sys",
      chatStream: scriptedStream([
        result({ toolCalls: [tc("call_1", "read_file", { path: p })] }),
        result({ content: "看到了" }),
      ]) as Agent["opt"]["chatStream"],
    });

    await agent.send("看这张图");

    const msgs = agent.messages;
    const toolIdx = msgs.findIndex((m) => m.role === "tool");
    expect(toolIdx).toBeGreaterThan(-1);

    // 全部 tool 消息之后紧跟一条 user 消息（协议要求 tool 响应紧跟 assistant(tool_calls)）
    const flushIdx = toolIdx + msgs.slice(toolIdx).filter((m) => m.role === "tool").length;
    const flush = msgs[flushIdx]!;
    expect(flush.role).toBe("user");
    expect(Array.isArray(flush.content)).toBe(true);

    const parts = flush.content as Array<Record<string, unknown>>;
    expect(parts[0]!.type).toBe("text");
    expect(String(parts[0]!.text)).toBe(
      "[系统] 以上工具调用产出了 1 张图片，已作为视觉附件随本条消息提供。" +
        "它们对应本轮 read_file / PDF 页面读取的结果。",
    );
    expect(parts[1]!.type).toBe("image_url");
    const url = (parts[1]!["image_url"] as { url: string }).url;
    expect(url.startsWith("data:image/png;base64,")).toBe(true);

    // 图片消息之前不能插进 tool 链中间
    expect(msgs.slice(0, toolIdx).some((m) => m.role === "user" && Array.isArray(m.content))).toBe(false);
  });

  test("无图工具：历史里不出现图片 user 消息", async () => {
    const dir = workspace("agent-flush-none");
    const p = join(dir, "t.txt");
    writeFileSync(p, "hello");

    const agent = new Agent({
      cfg: makeCfg(dir),
      console: silentIo(),
      mode: "auto-all",
      systemPrompt: "sys",
      chatStream: scriptedStream([
        result({ toolCalls: [tc("call_1", "read_file", { path: p })] }),
        result({ content: "好的" }),
      ]) as Agent["opt"]["chatStream"],
    });

    await agent.send("读文件");
    expect(agent.messages.some((m) => m.role === "user" && Array.isArray(m.content))).toBe(false);
  });
});

describe("compact：图片只留占位，不留 data URL", () => {
  test("flush 出的图片 user 消息进 head 时摘要含占位、不含 data URL", () => {
    const dataUrl = "data:image/png;base64,AAAABBBBCCCC";
    const flush = imageFlushMessage([dataUrl])!;
    const toolCall: ToolCall = tc("call_1", "read_file", { path: "a.png" });
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "u0" },
      { role: "assistant", content: "a0" },
      { role: "user", content: "u1" },
      { role: "assistant", content: "", tool_calls: [toolCall] },
      { role: "tool", tool_call_id: "call_1", name: "read_file", content: "R1" },
      flush,
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
    ];

    const plan = planCompaction(msgs, { from: 6 });
    expect(plan.prompt).toContain("[图片 ×1，原始图像未随摘要保留]");
    expect(plan.prompt).not.toContain(dataUrl);
    expect(plan.prompt).not.toContain("data:image/png;base64");
  });
});
