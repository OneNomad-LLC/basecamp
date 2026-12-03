export interface SseMessage { event: string; data: string }

/**
 * Parses a server-sent event stream. Handles chunks split anywhere (even inside a line or a UTF-8
 * character), \n, \r\n and \r line ends, comment lines (heartbeats) and multi-line data.
 * An event still half-received when the stream ends is dropped, as the SSE spec says.
 */
export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  hooks: {
    /** Called each time bytes arrive, whatever they are: the sign that the connection is alive. */
    onChunk?: () => void;
    /** Called for each comment line (heartbeats, and the server's `: access revoked`), with the text after the colon. */
    onComment?: (text: string) => void;
  } = {},
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let event = "";
  let data: string[] = [];
  let sawCr = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      hooks.onChunk?.();
      let text = pending + decoder.decode(value, { stream: true });
      // A "\n" right after a "\r" that ended the previous chunk belongs to that line end.
      if (sawCr && text.startsWith("\n")) text = text.slice(1);
      sawCr = text.endsWith("\r");
      const lines = text.split(/\r\n|\n|\r/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          if (data.length > 0) yield { event: event || "message", data: data.join("\n") };
          event = "";
          data = [];
        } else if (line.startsWith(":")) {
          hooks.onComment?.(line.slice(1).trim());
        } else {
          const i = line.indexOf(":");
          const field = i === -1 ? line : line.slice(0, i);
          let v = i === -1 ? "" : line.slice(i + 1);
          if (v.startsWith(" ")) v = v.slice(1);
          if (field === "event") event = v;
          else if (field === "data") data.push(v);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
