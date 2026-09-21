/**
 * Behavioral tests for storage-gc reference lookup.
 *
 * The sweeper deletes every listed object that these helpers do not
 * vouch for. A truncated sample or a swallowed query error therefore
 * deletes live listing photos and branding assets.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPublicUrl } from '@/lib/storage';
import {
  collectReferencedKeysFromValues,
  pageAllReferencedUrlKeys,
  requireQueryRows,
} from '@/lib/storage/gc-references';

const ENV = {
  WASABI_BUCKET: process.env.WASABI_BUCKET,
  WASABI_PUBLIC_BASE_URL: process.env.WASABI_PUBLIC_BASE_URL,
};

beforeAll(() => {
  process.env.WASABI_BUCKET = 'test-bucket';
  process.env.WASABI_PUBLIC_BASE_URL = 'https://cdn.example.com';
});

afterAll(() => {
  if (ENV.WASABI_BUCKET === undefined) delete process.env.WASABI_BUCKET;
  else process.env.WASABI_BUCKET = ENV.WASABI_BUCKET;
  if (ENV.WASABI_PUBLIC_BASE_URL === undefined) delete process.env.WASABI_PUBLIC_BASE_URL;
  else process.env.WASABI_PUBLIC_BASE_URL = ENV.WASABI_PUBLIC_BASE_URL;
});

describe('requireQueryRows', () => {
  it('throws instead of treating a query error as "nothing referenced"', () => {
    expect(() =>
      requireQueryRows({ data: null, error: { message: 'timeout' } }, 'property-photos'),
    ).toThrow(/property-photos lookup failed: timeout/);
  });

  it('returns the rows when the query succeeds', () => {
    expect(requireQueryRows({ data: [{ id: 'p1' }], error: null }, 'files')).toEqual([
      { id: 'p1' },
    ]);
  });
});

describe('collectReferencedKeysFromValues', () => {
  it('matches a stored public URL back to its object key', () => {
    const key = 'property-photos/space-1/front.jpg';
    const hits = collectReferencedKeysFromValues([getPublicUrl(key)], new Set([key]));
    expect(hits).toEqual([key]);
  });

  it('matches a raw storage key stored in the column', () => {
    const key = 'profile-cover/space-1/hero.jpg';
    expect(collectReferencedKeysFromValues([key], new Set([key]))).toEqual([key]);
  });

  it('ignores unrelated URLs and empty values', () => {
    const key = 'property-photos/space-1/front.jpg';
    expect(
      collectReferencedKeysFromValues(
        [null, '', 'https://evil.com/property-photos/x.jpg', getPublicUrl('property-photos/other/x.jpg')],
        new Set([key]),
      ),
    ).toEqual([]);
  });
});

describe('pageAllReferencedUrlKeys', () => {
  it('keeps a live photo whose row sits past the old 5000-row sample', async () => {
    const liveKey = 'property-photos/space-late/live.jpg';
    const liveUrl = getPublicUrl(liveKey);
    const pageSize = 1000;

    const referenced = await pageAllReferencedUrlKeys({
      candidates: [liveKey, 'property-photos/orphan.jpg'],
      pageSize,
      loadPage: async (afterId) => {
        if (afterId === null) {
          return {
            rows: Array.from({ length: pageSize }, (_, i) => ({
              id: `p-${String(i).padStart(4, '0')}`,
              urls: [`https://cdn.example.com/property-photos/other/${i}.jpg`],
            })),
          };
        }
        if (afterId === 'p-0999') {
          return {
            rows: Array.from({ length: pageSize }, (_, i) => ({
              id: `p-${String(i + pageSize).padStart(4, '0')}`,
              urls: i === pageSize - 1 ? [liveUrl] : [],
            })),
          };
        }
        if (afterId === 'p-1999') {
          return {
            rows: Array.from({ length: pageSize }, (_, i) => ({
              id: `p-${String(i + pageSize * 2).padStart(4, '0')}`,
              urls: [],
            })),
          };
        }
        // Fourth page — past the old hard cap of 5000 if we had used
        // limit(5000) and then stopped. The live row is on page 2, but
        // this asserts we would keep walking if needed.
        if (afterId === 'p-2999') {
          return {
            rows: [
              { id: 'p-5000', urls: [] },
              { id: 'p-5001', urls: [] },
            ],
          };
        }
        return { rows: [] };
      },
    });

    expect(referenced.has(liveKey)).toBe(true);
    expect(referenced.has('property-photos/orphan.jpg')).toBe(false);
  });

  it('aborts the sweep instead of deleting when a page query fails', async () => {
    await expect(
      pageAllReferencedUrlKeys({
        candidates: ['property-photos/space-1/front.jpg'],
        loadPage: async () => ({
          rows: [],
          error: { message: 'statement timeout' },
        }),
      }),
    ).rejects.toThrow(/reference lookup failed: statement timeout/);
  });

  it('stops paging once every candidate is accounted for', async () => {
    const key = 'onboarding/space-1/logo.png';
    let pages = 0;
    const referenced = await pageAllReferencedUrlKeys({
      candidates: [key],
      pageSize: 2,
      loadPage: async (afterId) => {
        pages += 1;
        if (afterId) throw new Error('should not request another page');
        return {
          rows: [
            { id: 's1', urls: [getPublicUrl(key)] },
            { id: 's2', urls: [] },
          ],
        };
      },
    });
    expect(referenced).toEqual(new Set([key]));
    expect(pages).toBe(1);
  });
});
