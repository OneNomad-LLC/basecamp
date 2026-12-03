// Builds the multipart body for an upload from the platform's own FormData; no dependency.
// A Blob or Uint8Array goes through FormData. A stream cannot (FormData needs the whole Blob), so it is framed
// by hand and sent as a streaming request body, which keeps a large archive out of memory.

export type UploadSource = Blob | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
export interface UploadFile { file: UploadSource; filename: string; contentType?: string }

export interface EncodedBody { body: FormData | ReadableStream<Uint8Array>; headers: Record<string, string>; streaming: boolean }

const encoder = new TextEncoder();
const quote = (s: string) => s.replace(/[\r\n"]/g, (c) => (c === '"' ? "%22" : c === "\r" ? "%0D" : "%0A"));

function toStream(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  if (source instanceof ReadableStream) return source;
  const it = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const r = await it.next();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    async cancel() { await it.return?.(); },
  });
}

export function encodeUpload(upload: UploadFile, fieldName = "file"): EncodedBody {
  const type = upload.contentType ?? "application/gzip";
  const { file } = upload;
  if (file instanceof Blob || file instanceof Uint8Array) {
    const blob = file instanceof Blob ? file : new Blob([file as Uint8Array<ArrayBuffer>]);
    const form = new FormData();
    form.append(fieldName, blob.type ? blob : new Blob([blob], { type }), upload.filename);
    return { body: form, headers: {}, streaming: false }; // fetch sets the boundary
  }
  const boundary = `----nomad${crypto.randomUUID().replaceAll("-", "")}`;
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="${quote(fieldName)}"; filename="${quote(upload.filename)}"\r\nContent-Type: ${type}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const reader = toStream(file).getReader();
  let state: "head" | "data" | "done" = "head";
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (state === "head") { c.enqueue(head); state = "data"; return; }
      if (state === "data") {
        const r = await reader.read();
        if (r.done) { c.enqueue(tail); state = "done"; } else c.enqueue(r.value);
        return;
      }
      c.close();
    },
    async cancel(reason) { await reader.cancel(reason); },
  });
  return { body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, streaming: true };
}
