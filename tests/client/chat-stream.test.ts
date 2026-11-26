import { describe, expect, it } from 'vitest';
import { consumeTurnStream, parseSseChunk } from '../../src/client/chat-stream.ts';
import { shouldApplyHydration } from '../../src/client/chat-state.ts';
import type { TurnEvent } from '../../src/shared/chat-events.ts';

function sseStream(frames: string[], options: { holdForever?: (index: number) => boolean } = {}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      frames.forEach((frame, index) => {
        if (options.holdForever?.(index)) return; // never enqueued; stream stays open
        controller.enqueue(encoder.encode(frame));
      });
      if (!frames.some((_, index) => options.holdForever?.(index))) controller.close();
    },
  });
}

const doneFrame = 'data: {"type":"done","runId":"r","conversationId":"c","messageId":"m","citations":[],"unresolvedAliases":[],"verification":"checked","usage":{"modelRequests":1,"searchQueries":0,"uniqueQueries":0,"failedQueries":0,"firstAnswerLatencyMs":1,"usage":null}}\n\n';

describe('SSE chunk parsing', () => {
  it('parses complete frames and keeps the remainder', () => {
    const { events, rest } = parseSseChunk('data: {"type":"status","stage":"planning"}\n\ndata: {"type":"answ');
    expect(events).toHaveLength(1);
    expect(rest).toBe('data: {"type":"answ');
  });

  it('ignores malformed frames', () => {
    const { events } = parseSseChunk('data: {broken}\n\ndata: {"type":"status","stage":"searching"}\n\n');
    expect(events).toHaveLength(1);
  });
});

describe('consumeTurnStream with controlled streams (review finding 2)', () => {
  it('dispatches events in order and reports a normal finish after a terminal event', async () => {
    const seen: string[] = [];
    let finished = false;
    const stream = sseStream([
      'data: {"type":"run_started","runId":"r","conversationId":"c","userMessageId":"u","startedAtUtc":"2026-11-14T00:00:00.000Z","timezone":"UTC"}\n\n',
      'data: {"type":"answer_delta","text":"Hello"}\n\n',
      doneFrame,
    ]);
    await consumeTurnStream(stream, new AbortController().signal, {
      onEvent: (event) => seen.push(event.type),
      onFinished: () => { finished = true; },
      onDisconnected: () => { finished = false; },
      onAborted: () => { throw new Error('should not abort'); },
      onError: () => { throw new Error('should not error'); },
    });
    expect(seen).toEqual(['run_started', 'answer_delta', 'done']);
    expect(finished).toBe(true);
  });

  it('reports a disconnect when the stream ends without a terminal event', async () => {
    let disconnected = false;
    const stream = sseStream([
      'data: {"type":"run_started","runId":"r","conversationId":"c","userMessageId":"u","startedAtUtc":"2026-11-14T00:00:00.000Z","timezone":"UTC"}\n\n',
      'data: {"type":"answer_delta","text":"Partial"}\n\n',
    ]);
    await consumeTurnStream(stream, new AbortController().signal, {
      onEvent: () => {},
      onFinished: () => { throw new Error('should not finish'); },
      onDisconnected: () => { disconnected = true; },
      onAborted: () => { throw new Error('should not abort'); },
      onError: () => { throw new Error('should not error'); },
    });
    expect(disconnected).toBe(true);
  });

  it('reports an abort when the signal fires mid-stream (deferred chunks never arrive)', async () => {
    const controller = new AbortController();
    let aborted = false;
    const eventsSeen: string[] = [];
    const stream = sseStream(
      [
        'data: {"type":"run_started","runId":"r","conversationId":"c","userMessageId":"u","startedAtUtc":"2026-11-14T00:00:00.000Z","timezone":"UTC"}\n\n',
        'data: {"type":"answer_delta","text":"never"}\n\n',
      ],
      { holdForever: (index) => index === 1 },
    );
    const promise = consumeTurnStream(stream, controller.signal, {
      onEvent: (event: TurnEvent) => eventsSeen.push(event.type),
      onFinished: () => { throw new Error('should not finish'); },
      onDisconnected: () => { throw new Error('should not disconnect'); },
      onAborted: () => { aborted = true; },
      onError: () => { throw new Error('should not error'); },
    });
    setTimeout(() => controller.abort(), 10);
    await promise;
    expect(eventsSeen).toEqual(['run_started']);
    expect(aborted).toBe(true);
  });

  it('an error event is terminal and finishes the stream normally', async () => {
    let finished = false;
    const stream = sseStream([
      'data: {"type":"error","code":"configuration","message":"missing key"}\n\n',
    ]);
    await consumeTurnStream(stream, new AbortController().signal, {
      onEvent: (event) => {
        if (event.type !== 'error') throw new Error('expected error event');
      },
      onFinished: () => { finished = true; },
      onDisconnected: () => { throw new Error('should not disconnect'); },
      onAborted: () => { throw new Error('should not abort'); },
      onError: () => { throw new Error('should not call onError for terminal error events'); },
    });
    expect(finished).toBe(true);
  });
});

describe('hydration guard (review finding 2)', () => {
  it('never applies hydration while a turn is streaming', () => {
    expect(shouldApplyHydration({ streaming: true, currentConversationId: null, fetchedConversationId: 'new-id' })).toBe(false);
    expect(shouldApplyHydration({ streaming: true, currentConversationId: 'same', fetchedConversationId: 'same' })).toBe(false);
  });

  it('rejects stale reads for another conversation', () => {
    expect(shouldApplyHydration({ streaming: false, currentConversationId: 'current', fetchedConversationId: 'old' })).toBe(false);
  });

  it('applies matching idle loads', () => {
    expect(shouldApplyHydration({ streaming: false, currentConversationId: 'current', fetchedConversationId: 'current' })).toBe(true);
  });

  it('rejects hydration into a newly cleared conversation (preflight B: null target)', () => {
    // After "New conversation" the current id is null: a late response for an
    // old conversation must NOT restore old messages into the fresh state.
    expect(shouldApplyHydration({ streaming: false, currentConversationId: null, fetchedConversationId: 'old-id' })).toBe(false);
  });
});
