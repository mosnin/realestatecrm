/**
 * Reference lookups for the nightly storage-gc sweeper.
 *
 * The sweeper deletes the complement of what these helpers return. That
 * means two rules are load-bearing:
 *
 *   1. Fail closed. A query error must throw so the tick aborts without
 *      deleting. Treating `{ data: null, error }` as "nothing referenced"
 *      would wipe live objects on a blip.
 *   2. Visit every row. Sampling the first N properties/settings and
 *      treating the rest as unreferenced deletes in-use photos and logos
 *      the moment the table outgrows the sample (or PostgREST's max_rows).
 */

import { publicUrlToKey } from '@/lib/storage';

/** Keyset page size. Stays at or under the default PostgREST max_rows. */
export const GC_PAGE_SIZE = 1000;

export function requireQueryRows<T>(
  result: { data: T[] | null; error: { message: string } | null },
  label: string,
): T[] {
  if (result.error) {
    throw new Error(`storage-gc ${label} lookup failed: ${result.error.message}`);
  }
  return result.data ?? [];
}

/**
 * Map stored values (public URLs or raw keys) onto the candidate key set.
 * Property.photos / SpaceSetting branding columns store public URLs;
 * ProfilePage cover/photo may store either a key or a legacy URL.
 */
export function collectReferencedKeysFromValues(
  values: unknown[],
  candidates: ReadonlySet<string>,
): string[] {
  const hits: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (candidates.has(value)) {
      hits.push(value);
      continue;
    }
    const key = publicUrlToKey(value);
    if (key && candidates.has(key)) hits.push(key);
  }
  return hits;
}

export interface UrlReferencePage {
  rows: Array<{ id: string; urls: unknown[] }>;
  error?: { message: string } | null;
}

/**
 * Page through every row (keyset on `id`) and return the candidate keys
 * that appear as a public URL or as a raw key on those rows.
 */
export async function pageAllReferencedUrlKeys(opts: {
  candidates: string[];
  loadPage: (afterId: string | null) => Promise<UrlReferencePage>;
  pageSize?: number;
}): Promise<Set<string>> {
  const candidates = new Set(opts.candidates);
  const referenced = new Set<string>();
  const pageSize = opts.pageSize ?? GC_PAGE_SIZE;
  let afterId: string | null = null;

  for (;;) {
    const page = await opts.loadPage(afterId);
    if (page.error) {
      throw new Error(`storage-gc reference lookup failed: ${page.error.message}`);
    }
    if (page.rows.length === 0) break;

    for (const row of page.rows) {
      for (const key of collectReferencedKeysFromValues(row.urls, candidates)) {
        referenced.add(key);
      }
    }

    if (referenced.size === candidates.size) break;
    afterId = page.rows[page.rows.length - 1]?.id ?? null;
    if (!afterId || page.rows.length < pageSize) break;
  }

  return referenced;
}
