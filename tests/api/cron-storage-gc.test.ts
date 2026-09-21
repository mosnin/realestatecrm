/**
 * Route-level tests for GET /api/cron/storage-gc.
 *
 * The sweeper diffs Wasabi against DB references and deletes the
 * complement. Two failure modes would wipe live assets:
 *   1. Sampling a subset of Property / SpaceSetting rows.
 *   2. Treating a failed reference query as "nothing referenced".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPublicUrl } from '@/lib/storage';

type Terminal = { data?: unknown; error?: unknown };
let supabaseQueue: Terminal[] = [];
const supabaseCalls: Array<{ table: string; chain: Array<[string, unknown[]]> }> = [];

vi.mock('@/lib/supabase', () => {
  function makeChain(table: string): Record<string, unknown> {
    const calls: Array<[string, unknown[]]> = [];
    const terminal = supabaseQueue.shift() ?? { data: [], error: null };
    supabaseCalls.push({ table, chain: calls });

    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'in', 'gt', 'order', 'limit']) {
      chain[method] = vi.fn((...args: unknown[]) => {
        calls.push([method, args]);
        return chain;
      });
    }
    chain.then = (resolve: (v: Terminal) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(terminal).then(resolve, reject);
    return chain;
  }
  return { supabase: { from: vi.fn((table: string) => makeChain(table)) } };
});

const { redisStore, listObjectsByPrefix, deleteObjectsBestEffort } = vi.hoisted(() => ({
  redisStore: new Map<string, unknown>(),
  listObjectsByPrefix: vi.fn(),
  deleteObjectsBestEffort: vi.fn(async (keys: string[]) => ({
    ok: keys.length,
    failed: [],
  })),
}));

vi.mock('@/lib/redis', () => ({
  redis: {
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, value: unknown) => {
      redisStore.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => {
      redisStore.delete(key);
      return 1;
    }),
  },
}));

vi.mock('@/lib/storage', async () => {
  const actual = await vi.importActual<typeof import('@/lib/storage')>('@/lib/storage');
  return {
    ...actual,
    listObjectsByPrefix,
    deleteObjectsBestEffort,
  };
});

vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/cron-monitor', () => ({
  monitorCron: (_name: string, _schedule: unknown, handler: (...args: never[]) => Promise<Response>) =>
    handler,
}));

import { GET } from '@/app/api/cron/storage-gc/route';
import { GC_PAGE_SIZE } from '@/lib/storage/gc-references';

const SAVED = {
  CRON_SECRET: process.env.CRON_SECRET,
  CRON_STORAGE_GC_DISABLED: process.env.CRON_STORAGE_GC_DISABLED,
  WASABI_BUCKET: process.env.WASABI_BUCKET,
  WASABI_PUBLIC_BASE_URL: process.env.WASABI_PUBLIC_BASE_URL,
};

function invoke() {
  return GET(
    new Request('http://localhost/api/cron/storage-gc', {
      method: 'GET',
      headers: { Authorization: 'Bearer test-secret' },
    }) as unknown as Parameters<typeof GET>[0],
  );
}

function agedObject(key: string) {
  return {
    key,
    lastModified: new Date(Date.now() - 60 * 60 * 1000),
    size: 1024,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  supabaseQueue = [];
  supabaseCalls.length = 0;
  redisStore.clear();
  process.env.CRON_SECRET = 'test-secret';
  delete process.env.CRON_STORAGE_GC_DISABLED;
  process.env.WASABI_BUCKET = 'test-bucket';
  process.env.WASABI_PUBLIC_BASE_URL = 'https://cdn.example.com';
  deleteObjectsBestEffort.mockImplementation(async (keys: string[]) => ({
    ok: keys.length,
    failed: [],
  }));
});

afterEach(() => {
  if (SAVED.CRON_SECRET === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = SAVED.CRON_SECRET;
  if (SAVED.CRON_STORAGE_GC_DISABLED === undefined) delete process.env.CRON_STORAGE_GC_DISABLED;
  else process.env.CRON_STORAGE_GC_DISABLED = SAVED.CRON_STORAGE_GC_DISABLED;
  if (SAVED.WASABI_BUCKET === undefined) delete process.env.WASABI_BUCKET;
  else process.env.WASABI_BUCKET = SAVED.WASABI_BUCKET;
  if (SAVED.WASABI_PUBLIC_BASE_URL === undefined) delete process.env.WASABI_PUBLIC_BASE_URL;
  else process.env.WASABI_PUBLIC_BASE_URL = SAVED.WASABI_PUBLIC_BASE_URL;
});

describe('GET /api/cron/storage-gc', () => {
  it('does not delete a live listing photo whose Property row is past the first page', async () => {
    redisStore.set('storage-gc:rr', 5); // property-photos
    const liveKey = 'property-photos/space-late/live.jpg';
    const orphanKey = 'property-photos/orphan.jpg';
    listObjectsByPrefix.mockResolvedValue({
      keys: [agedObject(liveKey), agedObject(orphanKey)],
      nextToken: null,
      isTruncated: false,
    });
    supabaseQueue = [
      {
        data: Array.from({ length: GC_PAGE_SIZE }, (_, i) => ({
          id: `prop-${String(i).padStart(4, '0')}`,
          photos: ['https://cdn.example.com/property-photos/other/a.jpg'],
        })),
      },
      { data: [{ id: 'prop-late', photos: [getPublicUrl(liveKey)] }] },
    ];

    const res = await invoke();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { orphansDeleted: number; prefix: string };
    expect(body.prefix).toBe('property-photos');
    expect(body.orphansDeleted).toBe(1);
    expect(deleteObjectsBestEffort).toHaveBeenCalledWith([orphanKey]);
    expect(supabaseCalls.filter((c) => c.table === 'Property')).toHaveLength(2);
    expect(
      supabaseCalls.some((c) => c.table === 'Property' && c.chain.some(([m]) => m === 'gt')),
    ).toBe(true);
  });

  it('returns 500 and deletes nothing when the Property lookup errors', async () => {
    redisStore.set('storage-gc:rr', 5);
    listObjectsByPrefix.mockResolvedValue({
      keys: [agedObject('property-photos/space-1/front.jpg')],
      nextToken: null,
      isTruncated: false,
    });
    supabaseQueue = [{ data: null, error: { message: 'statement timeout' } }];

    const res = await invoke();
    expect(res.status).toBe(500);
    expect(deleteObjectsBestEffort).not.toHaveBeenCalled();
  });

  it('returns 500 and deletes nothing when a File key lookup errors', async () => {
    redisStore.set('storage-gc:rr', 0); // files
    listObjectsByPrefix.mockResolvedValue({
      keys: [agedObject('files/space-1/doc.pdf')],
      nextToken: null,
      isTruncated: false,
    });
    supabaseQueue = [{ data: null, error: { message: 'connection reset' } }];

    const res = await invoke();
    expect(res.status).toBe(500);
    expect(deleteObjectsBestEffort).not.toHaveBeenCalled();
  });

  it('protects a branding logo whose SpaceSetting row is not in the first page', async () => {
    redisStore.set('storage-gc:rr', 8); // onboarding
    const liveKey = 'onboarding/space-late/logo-ab12.png';
    const orphanKey = 'onboarding/abandoned/logo.png';
    listObjectsByPrefix.mockResolvedValue({
      keys: [agedObject(liveKey), agedObject(orphanKey)],
      nextToken: null,
      isTruncated: false,
    });
    supabaseQueue = [
      {
        data: Array.from({ length: GC_PAGE_SIZE }, (_, i) => ({
          id: `set-${String(i).padStart(4, '0')}`,
          logoUrl: 'https://cdn.example.com/onboarding/other/logo.png',
          realtorPhotoUrl: null,
          intakeFaviconUrl: null,
        })),
      },
      {
        data: [
          {
            id: 'set-late',
            logoUrl: getPublicUrl(liveKey),
            realtorPhotoUrl: null,
            intakeFaviconUrl: null,
          },
        ],
      },
    ];

    const res = await invoke();
    expect(res.status).toBe(200);
    expect(deleteObjectsBestEffort).toHaveBeenCalledWith([orphanKey]);
  });
});
