/**
 * 工具结果的视觉附件 flush（对齐 neo-cli #98）。
 *
 * 工具（read_file 读图 / PDF 页渲染）产出的图片不能塞进 tool 消息的 content ——
 * 协议里 tool 消息只能是文本。做法是：在**整轮 tool 消息全部回填完毕之后**，
 * 追加一条 user 消息，把本批图片作为 image_url part 带进去。
 *
 * 为什么必须放在全部 tool 响应之后：OpenAI 协议要求 tool 响应紧跟
 * assistant(tool_calls)，插在中间会被服务端拒绝；Anthropic 协议侧由 vendor
 * 转换把 tool_result 块排最前，图片 text part 排在 tool_result 之后，
 * 同一条消息内合法。
 *
 * 与用户粘贴的附件走同一条通道（PRD §5.4：user 消息的 image_url part）。
 */
import type { Message } from "../llm.ts";

/**
 * 由本批工具产出的图片构造一条 flush 用 user 消息。
 * 无图返回 null（调用方不追加消息，历史完全不变）。
 */
export function imageFlushMessage(images: string[]): Message | null {
  if (images.length === 0) return null;
  return {
    role: "user",
    content: [
      {
        type: "text",
        text:
          `[系统] 以上工具调用产出了 ${images.length} 张图片，已作为视觉附件随本条消息提供。` +
          `它们对应本轮 read_file / PDF 页面读取的结果。`,
      },
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ],
  };
}
