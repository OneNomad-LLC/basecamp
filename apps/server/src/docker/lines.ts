import { StringDecoder } from "node:string_decoder";

/** One line is cut to this many characters (the log store's limit). */
export const MAX_LINE_CHARS = 16 * 1024;

/**
 * Splits a byte stream into lines. Output from a container is not ours: a line with no newline in it must not
 * grow in memory without end, so what is waiting for its newline is handed on in pieces of at most `max` characters.
 * A multi-byte character split between two chunks is kept whole.
 */
export function lineSplitter(onLine: (line: string) => void, max = MAX_LINE_CHARS) {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  const take = (text: string) => {
    const parts = (rest + text).split("\n");
    rest = parts.pop() ?? "";
    for (const p of parts) onLine(p.replace(/\r$/, ""));
    while (rest.length >= max) {
      onLine(rest.slice(0, max));
      rest = rest.slice(max);
    }
  };
  return {
    write(chunk: Buffer) {
      take(decoder.write(chunk));
    },
    flush() {
      take(decoder.end());
      if (rest) onLine(rest.replace(/\r$/, ""));
      rest = "";
    },
  };
}
