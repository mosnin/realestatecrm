import { describe, expect, it } from 'vitest';
import { chronologicalFromNewestFirst } from '@/lib/chat/recent-message-window';

describe('chronologicalFromNewestFirst', () => {
  it('restores oldest-to-newest order after a newest-first fetch', () => {
    expect(chronologicalFromNewestFirst(['c', 'b', 'a'])).toEqual(['a', 'b', 'c']);
  });

  it('returns an empty list for missing rows', () => {
    expect(chronologicalFromNewestFirst(null)).toEqual([]);
    expect(chronologicalFromNewestFirst(undefined)).toEqual([]);
    expect(chronologicalFromNewestFirst([])).toEqual([]);
  });
});
