/**
 * PUT/GET /api/settings/tracking — stored XSS and ownership gates.
 *
 * Pixel IDs and customHeadScript are rendered into public listing pages.
 * A crafted ID or inline script must 400 before SpaceSetting is written;
 * only allowlisted HTTPS <script src> tags persist. Foreign slugs 403
 * without touching another tenant's settings.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const authState = { userId: 'clerk_owner' as string | null };
vi.mock('@clerk/nextjs/server', () => ({
  auth: vi.fn(async () => ({ userId: authState.userId })),
}));

const rate = { allowed: true };
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: rate.allowed })),
}));

type TableResult = { data?: unknown; error?: unknown };

const tableQueues: Record<string, TableResult[]> = {};
const eqCalls: { table: string; column: string; value: unknown }[] = [];
const updateCalls: { table: string; values: unknown }[] = [];
const fromTables: string[] = [];

function seed(table: string, ...results: TableResult[]) {
  tableQueues[table] = (tableQueues[table] ?? []).concat(results);
}

function nextResult(table: string): TableResult {
  const q = tableQueues[table];
  if (q && q.length > 0) return q.shift() as TableResult;
  return { data: null, error: null };
}

function makeChain(table: string) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'order', 'limit', 'in', 'insert', 'delete', 'upsert', 'not', 'is', 'neq']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.eq = vi.fn((column: string, value: unknown) => {
    eqCalls.push({ table, column, value });
    return chain;
  });
  chain.update = vi.fn((values: unknown) => {
    updateCalls.push({ table, values });
    return chain;
  });
  chain.maybeSingle = vi.fn(() => Promise.resolve(nextResult(table)));
  chain.single = vi.fn(() => Promise.resolve(nextResult(table)));
  (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve(nextResult(table)).then(resolve);
  return chain;
}

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: vi.fn((table: string) => {
      fromTables.push(table);
      return makeChain(table);
    }),
  },
}));

import { GET, PUT } from '@/app/api/settings/tracking/route';
import { checkRateLimit } from '@/lib/rate-limit';

const mockCheckRateLimit = vi.mocked(checkRateLimit);

function seedOwnedSpace() {
  seed('User', { data: { id: 'u_owner' } });
  seed('Space', { data: { id: 'space_caller', slug: 'jane' } });
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(tableQueues)) delete tableQueues[k];
  eqCalls.length = 0;
  updateCalls.length = 0;
  fromTables.length = 0;
  authState.userId = 'clerk_owner';
  rate.allowed = true;
});

function putReq(body: unknown) {
  return new NextRequest('http://localhost/api/settings/tracking', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('PUT /api/settings/tracking', () => {
  it('returns 401 before User/Space/SpaceSetting', async () => {
    authState.userId = null;

    const res = await PUT(putReq({ slug: 'jane', trackingPixels: { facebookPixelId: '123' } }));

    expect(res.status).toBe(401);
    expect(fromTables).toEqual([]);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid JSON before space lookup', async () => {
    const res = await PUT(
      new NextRequest('http://localhost/api/settings/tracking', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }),
    );

    expect(res.status).toBe(400);
    expect(fromTables).toEqual([]);
  });

  it('returns 400 for a missing slug before space lookup', async () => {
    const res = await PUT(putReq({ trackingPixels: { facebookPixelId: '123' } }));

    expect(res.status).toBe(400);
    expect(fromTables).toEqual([]);
  });

  it('returns 403 for a foreign slug and does not update SpaceSetting', async () => {
    seed('User', { data: { id: 'u_owner' } });
    seed('Space', { data: null });

    const res = await PUT(
      putReq({ slug: 'victim', trackingPixels: { facebookPixelId: '123' } }),
    );

    expect(res.status).toBe(403);
    expect(fromTables).toEqual(['User', 'Space']);
    expect(updateCalls).toEqual([]);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
  });

  it('returns 429 after ownership and does not write pixels', async () => {
    seedOwnedSpace();
    rate.allowed = false;

    const res = await PUT(
      putReq({ slug: 'jane', trackingPixels: { facebookPixelId: '123' } }),
    );

    expect(res.status).toBe(429);
    expect(mockCheckRateLimit).toHaveBeenCalledWith('tracking:put:clerk_owner', 10, 3600);
    expect(updateCalls).toEqual([]);
  });

  it('rejects a pixel id that could inject markup before SpaceSetting', async () => {
    seedOwnedSpace();

    const res = await PUT(
      putReq({
        slug: 'jane',
        trackingPixels: { facebookPixelId: '"><script>alert(1)</script>' },
      }),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Validation failed');
    expect(body.details.some((d: string) => d.startsWith('facebookPixelId:'))).toBe(true);
    expect(updateCalls).toEqual([]);
  });

  it('rejects inline customHeadScript (stored XSS) before SpaceSetting', async () => {
    seedOwnedSpace();

    const res = await PUT(
      putReq({
        slug: 'jane',
        trackingPixels: { customHeadScript: '<script>alert(1)</script>' },
      }),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.details.some((d: string) => d.startsWith('customHeadScript:'))).toBe(true);
    expect(updateCalls).toEqual([]);
  });

  it('rejects javascript: / event-handler / iframe scripts before SpaceSetting', async () => {
    const payloads = [
      '<script src="javascript:alert(1)"></script>',
      '<script src="https://www.googletagmanager.com/gtag.js" onload="alert(1)"></script>',
      '<iframe src="https://www.googletagmanager.com/x"></iframe>',
    ];

    for (const customHeadScript of payloads) {
      seedOwnedSpace();
      updateCalls.length = 0;

      const res = await PUT(putReq({ slug: 'jane', trackingPixels: { customHeadScript } }));

      expect(res.status).toBe(400);
      expect(updateCalls).toEqual([]);
    }
  });

  it('rejects a non-allowlisted or HTTP script src before SpaceSetting', async () => {
    seedOwnedSpace();
    const evil = await PUT(
      putReq({
        slug: 'jane',
        trackingPixels: { customHeadScript: '<script src="https://evil.example/x.js"></script>' },
      }),
    );
    expect(evil.status).toBe(400);
    expect(updateCalls).toEqual([]);

    seedOwnedSpace();
    const http = await PUT(
      putReq({
        slug: 'jane',
        trackingPixels: {
          customHeadScript: '<script src="http://www.googletagmanager.com/gtag.js"></script>',
        },
      }),
    );
    expect(http.status).toBe(400);
    expect(updateCalls).toEqual([]);
  });

  it('persists allowlisted HTTPS script + token-shaped pixel ids scoped to the caller space', async () => {
    seedOwnedSpace();
    seed('SpaceSetting', { error: null });

    const script = '<script src="https://www.googletagmanager.com/gtag/js?id=G-ABC"></script>';
    const res = await PUT(
      putReq({
        slug: 'jane',
        trackingPixels: {
          facebookPixelId: '  1234567890  ',
          googleAnalyticsId: 'G-ABC_1',
          customHeadScript: script,
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.table).toBe('SpaceSetting');
    expect(updateCalls[0]?.values).toEqual({
      trackingPixels: {
        facebookPixelId: '1234567890',
        googleAnalyticsId: 'G-ABC_1',
        customHeadScript: script,
      },
    });
    expect(eqCalls.filter((c) => c.table === 'SpaceSetting' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_caller',
    ]);

    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      trackingPixels: {
        facebookPixelId: '1234567890',
        googleAnalyticsId: 'G-ABC_1',
        customHeadScript: script,
      },
    });
  });
});

describe('GET /api/settings/tracking', () => {
  it('returns 401 before space lookup', async () => {
    authState.userId = null;

    const res = await GET(new NextRequest('http://localhost/api/settings/tracking?slug=jane'));

    expect(res.status).toBe(401);
    expect(fromTables).toEqual([]);
  });

  it('returns 403 for a slug the caller does not own', async () => {
    seed('User', { data: { id: 'u_owner' } });
    seed('Space', { data: null });

    const res = await GET(new NextRequest('http://localhost/api/settings/tracking?slug=victim'));

    expect(res.status).toBe(403);
    expect(fromTables).toEqual(['User', 'Space']);
  });

  it('returns the caller space trackingPixels only', async () => {
    seedOwnedSpace();
    seed('SpaceSetting', {
      data: { trackingPixels: { facebookPixelId: '111' } },
    });

    const res = await GET(new NextRequest('http://localhost/api/settings/tracking?slug=jane'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ trackingPixels: { facebookPixelId: '111' } });
    expect(eqCalls.filter((c) => c.table === 'SpaceSetting' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_caller',
    ]);
  });
});
