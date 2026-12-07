export interface SseEvent {
  event: string;
  data: unknown;
}

/** Reads server-sent events from a fetch response. Stops after `until` returns true for an event (or the stream ends). */
export async function readEvents(res: Response, until: (e: SseEvent, all: SseEvent[]) => boolean = (e) => e.event === "end"): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event === undefined || data === undefined) continue; // a comment: heartbeat or "connected"
        const e = { event, data: JSON.parse(data) as unknown };
        out.push(e);
        if (until(e, out)) return out;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return out;
}
