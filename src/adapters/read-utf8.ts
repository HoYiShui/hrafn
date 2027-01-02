export async function read_utf8_bounded(stream: AsyncIterable<Uint8Array | string>, max_bytes: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += data.byteLength;
    if (size > max_bytes) return;
    chunks.push(data);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
}
