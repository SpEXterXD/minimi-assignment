import { describe, expect, it } from 'vitest';
import { parseSseData } from '../../src/providers/sse.ts';

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function textStream(text: string, splitEvery: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += splitEvery) {
    chunks.push(bytes.slice(i, i + splitEvery));
  }
  return streamFromChunks(chunks);
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const payloads: string[] = [];
  for await (const payload of parseSseData(stream)) payloads.push(payload);
  return payloads;
}

const SSE_FULL = 'data: {"a":1}\n\ndata: {"b":2}\n\ndata: [DONE]\n\n';

describe('SSE data parser', () => {
  it('parses payloads from a complete stream', async () => {
    expect(await collect(textStream(SSE_FULL, 1024))).toEqual(['{"a":1}', '{"b":2}', '[DONE]']);
  });

  it('reassembles lines split across arbitrary byte boundaries', async () => {
    expect(await collect(textStream(SSE_FULL, 7))).toEqual(['{"a":1}', '{"b":2}', '[DONE]']);
  });

  it('handles CRLF line endings', async () => {
    const sse = 'data: {"a":1}\r\n\r\ndata: [DONE]\r\n';
    expect(await collect(textStream(sse, 5))).toEqual(['{"a":1}', '[DONE]']);
  });

  it('ignores comments, event/id fields and empty data lines', async () => {
    const sse =
      ': keepalive\n\n' +
      'event: message\n' +
      'id: 1\n' +
      'data: {"x":true}\n' +
      'data:\n' +
      '\n' +
      'data: [DONE]\n';
    expect(await collect(textStream(sse, 3))).toEqual(['{"x":true}', '[DONE]']);
  });

  it('emits a final unterminated data line at stream end', async () => {
    expect(await collect(textStream('data: {"tail":true}', 4))).toEqual(['{"tail":true}']);
  });
});
