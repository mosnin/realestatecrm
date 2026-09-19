/**
 * Transcript window used by Chippi history loaders.
 *
 * PostgREST `order(createdAt asc).limit(n)` returns the OLDEST n rows.
 * Conversations regularly grow past this window — the persistent Chippi bar
 * has no 50-message cap, and a work turn can persist more than one row —
 * so that query silently drops every recent message. Fetch newest-first,
 * then restore chronological order for the transcript.
 */
export const CONVERSATION_TRANSCRIPT_WINDOW = 50;

export function chronologicalFromNewestFirst<T>(newestFirst: readonly T[] | null | undefined): T[] {
  if (!newestFirst || newestFirst.length === 0) return [];
  return newestFirst.slice().reverse();
}
