import type { Message } from "../llm.ts";

// role=user 也承载信箱、摘要、工具图片等合成消息。只信任本进程明确的真人来源，
// 不向协议或会话 JSON 添加字段。回滚后从剩余历史中查找，不复用已移除的文本。
const humanInputs = new WeakMap<Message, string>();

// issue #178：真人原文的第二份记录（上限 4096 码点，供删除守卫判断「用户是否
// 明文点名清理 ~/temp」）。与 humanInputs 分开：分类器只要 240 码点的短样本，
// 而守卫需要能覆盖到文件名位置的原文，两处上限各自独立。
const humanOriginals = new WeakMap<Message, string>();

/**
 * 截到上限码点数。先按 UTF-16 上限的 2 倍做 headroom slice 再按码点截：
 * 大段粘贴不用整串做 Array.from，且码点数不超过 limit（headroom 不足时可能略早截断）。
 */
function clipCodePoints(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return Array.from(text.slice(0, limit * 2)).slice(0, limit).join("");
}

export function userMessage({ text, images }: { text: string; images: readonly string[] }, human: boolean, original = text): Message {
  const message: Message = {
    role: "user",
    content: images.length === 0 ? text : [
      { type: "text", text },
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ],
  };
  // 记录展开前的短文本，避免引用文件、管道和大段粘贴主导下一轮。
  if (human && !images.length) {
    humanInputs.set(message, clipCodePoints(original, 240));
  }
  if (human) {
    humanOriginals.set(message, clipCodePoints(original, 4096));
  }
  return message;
}

export function previousHumanText(messages: readonly Message[]): string | undefined {
  const last = messages.findLast(m => humanInputs.has(m));
  return last && humanInputs.get(last);
}

/**
 * 最近一条真人输入的原文（上限 4096 码点）。合成 user 消息（信箱、摘要、
 * 工具图片）不在 humanOriginals 里，天然被排除。无真人输入返回空串。
 */
export function lastHumanText(messages: readonly Message[]): string {
  const last = messages.findLast((m) => humanOriginals.has(m));
  return (last && humanOriginals.get(last)) ?? "";
}
