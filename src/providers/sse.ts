/**
 * Minimal SSE `data:` line parser for Chat Completions streams. Handles CRLF
 * and payloads split across network chunks. Comments (`:` prefix), `event:` /
 * `id:` fields and empty lines are skipped.
 *
 * Multi-line `data:` events (SSE-joined payloads) are intentionally not
 * supported: Chat Completions emits one JSON object per data line, and a
 * joined payload would fail JSON parsing downstream as a visible protocol
 * error rather than silently corrupting data.
 */
export async function* parseSseData(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string, void, unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);
        const payload = extractDataPayload(line);
        if (payload !== null && payload.length > 0) yield payload;
        newlineIndex = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    const tail = extractDataPayload(buffer.replace(/\r$/, ''));
    if (tail !== null && tail.length > 0) yield tail;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
    try {
      stream.cancel().catch(() => {});
    } catch {
      // Stream already closed or errored.
    }
  }
}

export function extractDataPayload(line: string): string | null {
  if (!line.startsWith('data:')) return null;
  return line.slice(5).trimStart();
}
