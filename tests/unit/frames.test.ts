/**
 * serve/frames.ts：入站帧解码。非对象 JSON（尤其是 `null`）必须回 protocol 错误，不得抛异常。
 */
import { describe, expect, test } from "bun:test";
import { decodeFrame } from "../../src/serve/frames.ts";

describe("decodeFrame", () => {
  test("合法 ping 信封可解码", () => {
    const r = decodeFrame(JSON.stringify({ v: 1, kind: "command", id: "p1", command: { type: "ping" } }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.id).toBe("p1");
      expect(r.command.type).toBe("ping");
    }
  });

  test("非法 JSON 回 protocol，id 为 ?", () => {
    const r = decodeFrame("{");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.id).toBe("?");
      expect(r.error.code).toBe("protocol");
    }
  });

  test("JSON null / 数组 / 原始值不得抛异常", () => {
    for (const text of ["null", "[]", "42", "true", '"x"']) {
      const r = decodeFrame(text);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.id).toBe("?");
        expect(r.error.code).toBe("protocol");
      }
    }
  });

  test("对象缺字段时尽量带回字符串 id", () => {
    const r = decodeFrame(JSON.stringify({ v: 1, kind: "command", id: "keep-me" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.id).toBe("keep-me");
  });
});
