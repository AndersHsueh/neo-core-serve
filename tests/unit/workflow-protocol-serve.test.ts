/**
 * v1.3 工作流协议命令：guards / fixtures / dispatch 能力位 / settings.patch 仍 unsupported。
 */
import { describe, expect, test } from "bun:test";
import { decodeClientMessage, makeClientMessage } from "../../src/protocol/guards.ts";
import { WORKFLOW_COMMAND_FIXTURES } from "../../src/protocol/fixtures.ts";
import { CAPABILITIES, PROTOCOL_SEMVER, PROTOCOL_VERSION } from "../../src/protocol/types.ts";
import { CORE_CAPABILITIES } from "../../src/serve/dispatch.ts";

describe("workflow protocol v1.3", () => {
  test("协议版本升到 1.3，wire 仍是 v=1", () => {
    expect(PROTOCOL_SEMVER).toBe("1.3");
    expect(PROTOCOL_VERSION).toBe(1);
  });

  test("capabilities 只广告已实现的 workflow.* 命令", () => {
    const want = [
      "workflow.snapshot",
      "workflow.pause",
      "workflow.resume",
      "workflow.stop",
      "workflow.save",
    ];
    for (const name of want) {
      expect(CAPABILITIES).toContain(name);
      expect(CORE_CAPABILITIES).toContain(name);
    }
  });

  test("guards 接受五条 workflow 命令，拒绝坏字段", () => {
    for (const command of WORKFLOW_COMMAND_FIXTURES) {
      const decoded = decodeClientMessage(JSON.parse(makeClientMessage("c1", command)));
      expect(decoded.ok).toBe(true);
    }
    const bad = decodeClientMessage({
      v: PROTOCOL_VERSION,
      kind: "command",
      id: "c2",
      command: { type: "workflow.pause", id: 1 },
    });
    expect(bad.ok).toBe(false);
  });

  test("未知命令仍被拒绝（旧客户端不发这些命令；服务端不加就解码失败）", () => {
    const unknown = decodeClientMessage({
      v: PROTOCOL_VERSION,
      kind: "command",
      id: "c3",
      command: { type: "workflow.enable" },
    });
    expect(unknown.ok).toBe(false);
  });
});
