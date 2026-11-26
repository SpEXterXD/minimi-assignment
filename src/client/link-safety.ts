/**
 * Only http(s) links render as anchors (Slice 7 Phase 4): javascript:, data:
 * or other active schemes coming from source records are shown as inert text.
 */
export function isSafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}
