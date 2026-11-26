import type { TurnEvent } from '../shared/chat-events.ts';

export interface StreamHandlers {
  onEvent(event: TurnEvent): void;
  /** Stream ended after a terminal event (done or error) — normal close. */
  onFinished(): void;
  /** Stream ended WITHOUT a terminal event: the answer may be incomplete. */
  onDisconnected(): void;
  /** The abort signal fired (Stop / disconnect): run cancellation is server-side. */
  onAborted(): void;
  /** Error before or during streaming that is not a normal abort. */
  onError(message: string): void;
}

export function parseSseChunk(buffer: string): { events: TurnEvent[]; rest: string } {
  const events: TurnEvent[] = [];
  let rest = buffer;
  for (;;) {
    const separator = rest.indexOf('\n\n');
    if (separator === -1) break;
    const frame = rest.slice(0, separator);
    rest = rest.slice(separator + 2);
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        events.push(JSON.parse(line.slice(5).trim()) as TurnEvent);
      } catch {
        // Ignore malformed frames; a real failure arrives as an error event.
      }
    }
  }
  return { events, rest };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * Consume an SSE turn stream under an abort signal. Terminal `done`/`error`
 * events end the stream normally; ending without one means the answer may be
 * incomplete (never an endless spinner). Extracted from the UI component so
 * the asynchronous state logic is testable with controlled streams.
 */
export async function consumeTurnStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  handlers: StreamHandlers,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminalSeen = false;
  let aborted = false;
  type ReadOutcome =
    | { kind: 'chunk'; value: Uint8Array }
    | { kind: 'done' }
    | { kind: 'error'; error: unknown };
  try {
    for (;;) {
      // Race the read against the abort signal so an aborted fetch (or any
      // blocked stream) ends consumption deterministically.
      const outcome: ReadOutcome = await new Promise((resolve) => {
        const onAbort = (): void => resolve({ kind: 'error', error: new DOMException('Aborted', 'AbortError') });
        signal.addEventListener('abort', onAbort, { once: true });
        reader
          .read()
          .then((result) => {
            signal.removeEventListener('abort', onAbort);
            resolve(result.done ? { kind: 'done' } : { kind: 'chunk', value: result.value });
          })
          .catch((error: unknown) => {
            signal.removeEventListener('abort', onAbort);
            resolve({ kind: 'error', error });
          });
      });
      if (outcome.kind === 'error') {
        if (signal.aborted || isAbortError(outcome.error)) {
          aborted = true;
          break;
        }
        handlers.onError(outcome.error instanceof Error ? outcome.error.message : String(outcome.error));
        return;
      }
      if (outcome.kind === 'done') break;
      buffer += decoder.decode(outcome.value, { stream: true });
      const { events, rest } = parseSseChunk(buffer);
      buffer = rest;
      for (const event of events) {
        handlers.onEvent(event);
        if (event.type === 'done' || event.type === 'error') terminalSeen = true;
      }
      if (signal.aborted) {
        aborted = true;
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
  if (aborted) handlers.onAborted();
  else if (!terminalSeen) handlers.onDisconnected();
  else handlers.onFinished();
}
