export interface HydrationDecision {
  /** A turn is currently streaming into the live message list. */
  streaming: boolean;
  /** The conversation the UI is currently showing (null = brand new). */
  currentConversationId: string | null;
  /** The conversation id the hydration response belongs to. */
  fetchedConversationId: string;
}

/**
 * Hydration guard (review finding 2, preflight B). A deferred server read must
 * never erase or overwrite the active streaming answer, a stale read for
 * another conversation must not replace the current one, and a NEWLY CLEARED
 * conversation (current id null after "New conversation") has no hydration
 * target — old messages must never be restored into it.
 */
export function shouldApplyHydration(params: HydrationDecision): boolean {
  if (params.streaming) return false;
  if (params.currentConversationId === null) return false;
  return params.currentConversationId === params.fetchedConversationId;
}
