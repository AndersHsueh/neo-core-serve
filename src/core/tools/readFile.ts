/**
 * read_file 工具：带行号读取文本，支持 offset/limit 分页。
 *
 * 媒体读取（对齐 neo-cli #98）：
 *  - 工作区图片（PNG/JPEG/GIF/WebP）作为视觉附件进入上下文，不再当 UTF-8 乱码读；
 *  - PDF 提取文本层，`pages` 参数按页范围渲染成视觉附件（依赖 poppler）。
 *
 * 路径解析一律走 PathPolicy（tools/fsPaths.ts）—— 图片/PDF 也不例外：
 * 媒体读取同样可能触及工作区外的文件，不能因为「只看图」就绕过边界。
 */
import { readFileSync, statSync } from "node:fs";

import { MAX_READ } from "./fileFreshness.ts";
import { absRead, requireFile } from "./fsPaths.ts";
import { ToolError, type ToolImpl, type ToolOutput } from "./types.ts";
import { imageSize, isImagePath, mimeOfPath, prepareImage } from "../media/images.ts";
import { isPdfPath, readPdf } from "../media/pdf.ts";

/** 图片字节硬上限：超过直接拒绝（连降采样都不尝试），避免读爆内存。 */
const MAX_IMAGE_FILE_BYTES = 50_000_000;

export const readFile: ToolImpl = {
  sensitive: false,
  kind: "evidence",
  spec: {
    type: "function",
    function: {
      name: "read_file",
      description:
        "读取文本文件内容（cat -n 风格）。可 offset/limit 分页。图片按视觉读取；PDF 提取文本层，pages 按页范围读取。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径，相对路径基于工作目录" },
          offset: { type: "integer", description: "起始行号（1 起），默认 1（仅文本文件）" },
          limit: { type: "integer", description: "最多读取行数，默认 2000（仅文本文件）" },
          pages: { type: "string", description: 'PDF 页范围，如 "1-5"（单次最多 20 页）' },
        },
        required: ["path"],
      },
    },
  },
  execute(args, ctx): ToolOutput | string {
    const path = absRead(ctx, String(args["path"] ?? ""));
    requireFile(path);
    const offset = Math.max(1, Number(args["offset"] ?? 1) || 1);
    const limit = Math.max(1, Number(args["limit"] ?? 2000) || 2000);
    const pages = args["pages"] === undefined ? undefined : String(args["pages"]);

    // ---- 图片：视觉附件路径 ----
    if (isImagePath(path)) {
      const st = statSync(path);
      if (st.size > MAX_IMAGE_FILE_BYTES) throw new ToolError(`图片过大 (${st.size} bytes)，请先手工缩小`);
      const prepared = prepareImage(path);
      if (!prepared.ok) throw new ToolError(prepared.reason);
      const size = imageSizeLabel(path);
      const note = prepared.scaledNote ? `（${prepared.scaledNote}）` : "";
      return {
        text: `[图片已作为视觉附件提供：${path}${size}${note}]`,
        images: [prepared.dataUrl],
      };
    }

    // ---- PDF：文本层 / 按页渲染 ----
    if (isPdfPath(path)) {
      if (pages === undefined && (offset !== 1 || limit !== 2000)) {
        throw new ToolError(
          "PDF 不支持 offset/limit（那是文本行分页）；要用 pages 参数按页范围读取，如 pages=\"1-5\"。",
        );
      }
      const r = readPdf(path, { pages });
      if (!r.ok) throw new ToolError(r.reason);
      if (r.images.length > 0) {
        return { text: `[PDF 页面已渲染为视觉附件：${path}]\n${r.note}`, images: r.images };
      }
      return r.text ?? "";
    }

    // ---- 普通文本：原有路径，行为不变 ----
    const st = statSync(path);
    if (st.size > MAX_READ) throw new ToolError(`文件过大 (${st.size} bytes)，请用 offset/limit 分段读取`);

    const raw = readFileSync(path, "utf8");
    const all = raw.split("\n");
    const slice = all.slice(offset - 1, offset - 1 + limit);
    const body = slice.map((l, i) => `${String(offset + i).padStart(5, " ")}\t${l}`).join("\n");
    const more = all.length > offset - 1 + limit ? `\n\n[还有 ${all.length - (offset - 1 + limit)} 行未显示]` : "";
    // 完整读取才记账：从第 1 行起且切片覆盖全部行（结果中没有「还有 N 行未显示」）。
    // 部分读取既不更新指纹，也不关闭已启用的检查。
    if (offset === 1 && more === "") {
      ctx.fileFreshness?.recordCompleteRead(path, raw);
    }
    return `${body}${more}`;
  },
};

/** 图片的人类可读尺寸标注；解析失败不标注（不猜）。 */
function imageSizeLabel(path: string): string {
  const dim = imageSize(path, mimeOfPath(path));
  return dim ? `，尺寸 ${dim.width}×${dim.height}` : "";
}
