import { describe, expect, it } from "vitest";
import { formatLogLine, stripTerminalControls } from "../src/log-stream.ts";

describe("terminal control characters in app output", () => {
  it("removes escape sequences and control characters but keeps text, tabs and newlines", () => {
    const evil = "ok\u001b[2J\u001b[31mred\u001b[0m\u001b]0;pwned\u0007 a\tb\r\u0008\u0000z\u001b]8;;http://x\u001b\\link";
    expect(stripTerminalControls(evil)).toBe("okred a\tbzlink");
    expect(stripTerminalControls("l1\nl2")).toBe("l1\nl2");
  });

  it("cleans the printed line, raw or not, and leaves the JSON field alone", () => {
    const line = { timestamp: "2026-01-01T00:00:00.000Z", stream: "stdout" as const, step: null, line: "\u001b]0;title\u0007hello" };
    expect(formatLogLine(line, "runtime", true)).toBe("hello");
    expect(formatLogLine(line, "runtime", false)).toBe("2026-01-01T00:00:00.000Z runtime     hello");
    expect(line.line).toContain("\u001b");
  });
});
