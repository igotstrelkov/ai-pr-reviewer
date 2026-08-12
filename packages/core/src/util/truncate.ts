/**
 * Context-window guardrail (PRD 6.3). Budgets are measured in UTF-8 *bytes*
 * rather than characters so a diff full of multibyte content cannot silently
 * blow past the limit, and cuts land on a line boundary so the model never
 * sees half a diff line.
 */

export interface TruncateResult {
  text: string;
  truncated: boolean;
  /** Byte length of the original input, so the model can be told what it is missing. */
  originalBytes: number;
}

const encoder = new TextEncoder();
// Non-fatal: a slice landing mid-codepoint yields U+FFFD rather than throwing.
const decoder = new TextDecoder('utf-8', { fatal: false });

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

export function truncateText(text: string, maxBytes: number): TruncateResult {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) {
    return { text, truncated: false, originalBytes: bytes.length };
  }

  const head = decoder.decode(bytes.slice(0, Math.max(0, maxBytes)));
  const lastNewline = head.lastIndexOf('\n');
  // Only honour the line boundary when it keeps a useful amount of content —
  // otherwise one very long line would truncate to nothing at all.
  const kept = lastNewline > maxBytes * 0.5 ? head.slice(0, lastNewline) : head;

  return { text: kept, truncated: true, originalBytes: bytes.length };
}

/** Marker appended to a truncated patch so the model knows the view is partial. */
export function truncationNotice(shownBytes: number, originalBytes: number): string {
  return `\n… [truncated: showing ${shownBytes} of ${originalBytes} bytes]`;
}
