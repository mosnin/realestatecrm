/**
 * GET /api/files — merged File + chat Attachment list, preview signing,
 * and quota gauge.
 *
 * The Files page renders every object the realtor uploaded (File) plus every
 * chat attachment (Attachment). A signing or scoping bug is a direct read
 * path on private objects; quota math that counts chat bytes would lie about
 * the plan cap. These execute the route against a mocked PostgREST client.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('@/lib/api-auth', () => ({
  requireAuth: vi.fn(),
}));

vi.mock('@/lib/space', () => ({
  getSpaceForUser: vi.fn(),
}));

const getSignedDownloadUrl = vi.fn(async (key: string, _ttl?: number) => `https://signed.example/${key}`);
const getPublicUrl = vi.fn((key: string) => `https://cdn.example/${key}`);

vi.mock('@/lib/storage', () => ({
  getSignedDownloadUrl: (key: string, ttl?: number) => getSignedDownloadUrl(key, ttl),
  getPublicUrl: (key: string) => getPublicUrl(key),
  uploadObject: vi.fn(),
  deleteObject: vi.fn(),
  buildKey: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
}));

type TableResult = { data?: unknown; error?: unknown };

const tableQueues: Record<string, TableResult[]> = {};
const eqCalls: { table: string; column: string; value: unknown }[] = [];
const fromTables: string[] = [];

function seed(table: string, ...results: TableResult[]) {
  tableQueues[table] = (tableQueues[table] ?? []).concat(results);
}

function nextResult(table: string): TableResult {
  const q = tableQueues[table];
  if (q && q.length > 0) return q.shift() as TableResult;
  return { data: [] };
}

function makeChain(table: string) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'order', 'limit', 'in', 'insert', 'upsert', 'not', 'is', 'neq']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.eq = vi.fn((column: string, value: unknown) => {
    eqCalls.push({ table, column, value });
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

import { GET } from '@/app/api/files/route';
import { requireAuth } from '@/lib/api-auth';
import { getSpaceForUser } from '@/lib/space';
import { PLAN_QUOTAS } from '@/lib/storage/limits';

const mockRequireAuth = vi.mocked(requireAuth);
const mockGetSpaceForUser = vi.mocked(getSpaceForUser);

const SPACE = { id: 'space_caller', slug: 'jane', name: 'Jane', ownerId: 'u_caller' } as never;

const PRIVATE_PNG = {
  id: 'file_png',
  name: 'listing.png',
  mimeType: 'image/png',
  category: 'image',
  sizeBytes: 1000,
  isPublic: false,
  storageKey: 'files/space_caller/listing.png',
  createdAt: '2026-09-20T10:00:00.000Z',
};

const PUBLIC_JPG = {
  id: 'file_jpg',
  name: 'hero.jpg',
  mimeType: 'image/jpeg',
  category: 'image',
  sizeBytes: 2000,
  isPublic: true,
  storageKey: 'files/space_caller/hero.jpg',
  createdAt: '2026-09-20T09:00:00.000Z',
};

const PRIVATE_PDF = {
  id: 'file_pdf',
  name: 'offer.pdf',
  mimeType: 'application/pdf',
  category: 'document',
  sizeBytes: 4000,
  isPublic: false,
  storageKey: 'files/space_caller/offer.pdf',
  createdAt: '2026-09-20T08:00:00.000Z',
};

const CHAT_PNG = {
  id: 'att_png',
  filename: 'chat-photo.png',
  mimeType: 'image/png',
  sizeBytes: 9000,
  storagePath: 'chat-attachments/space_caller/chat-photo.png',
  createdAt: '2026-09-20T11:00:00.000Z',
};

const CHAT_PDF = {
  id: 'att_pdf',
  filename: 'chat-doc.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 7000,
  storagePath: 'chat-attachments/space_caller/chat-doc.pdf',
  createdAt: '2026-09-20T07:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(tableQueues)) delete tableQueues[k];
  eqCalls.length = 0;
  fromTables.length = 0;
  mockRequireAuth.mockResolvedValue({ userId: 'u_caller' });
  mockGetSpaceForUser.mockResolvedValue(SPACE);
  getSignedDownloadUrl.mockImplementation(async (key: string) => `https://signed.example/${key}`);
  getPublicUrl.mockImplementation((key: string) => `https://cdn.example/${key}`);
});

function listReq(category?: string) {
  const url = category
    ? `http://localhost/api/files?category=${encodeURIComponent(category)}`
    : 'http://localhost/api/files';
  return new NextRequest(url);
}

function eqOn(table: string, column: string) {
  return eqCalls.filter((c) => c.table === table && c.column === column);
}

describe('GET /api/files', () => {
  it('returns 401 from requireAuth before space or File lookup', async () => {
    mockRequireAuth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await GET(listReq());

    expect(res.status).toBe(401);
    expect(mockGetSpaceForUser).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
  });

  it('returns 404 when the caller has no workspace before querying File or Attachment', async () => {
    mockGetSpaceForUser.mockResolvedValue(null);

    const res = await GET(listReq());

    expect(res.status).toBe(404);
    expect(fromTables).toEqual([]);
  });

  it('merges File + chat rows scoped to the caller space, newest first, without storage keys', async () => {
    seed('File', { data: [PRIVATE_PNG, PUBLIC_JPG, PRIVATE_PDF] });
    seed('Attachment', { data: [CHAT_PNG, CHAT_PDF] });

    const res = await GET(listReq());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(eqOn('File', 'spaceId').map((c) => c.value)).toEqual(['space_caller']);
    expect(eqOn('Attachment', 'spaceId').map((c) => c.value)).toEqual(['space_caller']);
    expect(body.files.map((f: { id: string; source: string }) => [f.id, f.source])).toEqual([
      ['att_png', 'chat'],
      ['file_png', 'file'],
      ['file_jpg', 'file'],
      ['file_pdf', 'file'],
      ['att_pdf', 'chat'],
    ]);

    for (const file of body.files) {
      expect(file).not.toHaveProperty('storageKey');
      expect(file).not.toHaveProperty('storagePath');
      expect(Object.keys(file).sort()).toEqual([
        'category',
        'createdAt',
        'id',
        'isPublic',
        'mimeType',
        'name',
        'previewUrl',
        'sizeBytes',
        'source',
      ]);
    }
  });

  it('signs private previewable files, uses the public URL when isPublic, and skips PDFs', async () => {
    seed('File', { data: [PRIVATE_PNG, PUBLIC_JPG, PRIVATE_PDF] });
    seed('Attachment', { data: [CHAT_PNG, CHAT_PDF] });

    const res = await GET(listReq());
    const body = await res.json();
    const byId = Object.fromEntries(body.files.map((f: { id: string }) => [f.id, f]));

    expect(getSignedDownloadUrl).toHaveBeenCalledWith(PRIVATE_PNG.storageKey, 20 * 60);
    expect(getSignedDownloadUrl).toHaveBeenCalledWith(CHAT_PNG.storagePath, 20 * 60);
    expect(getPublicUrl).toHaveBeenCalledWith(PUBLIC_JPG.storageKey);
    expect(getSignedDownloadUrl).not.toHaveBeenCalledWith(PRIVATE_PDF.storageKey, expect.anything());
    expect(getSignedDownloadUrl).not.toHaveBeenCalledWith(CHAT_PDF.storagePath, expect.anything());

    expect(byId.file_png).toMatchObject({
      previewUrl: `https://signed.example/${PRIVATE_PNG.storageKey}`,
      isPublic: false,
      source: 'file',
    });
    expect(byId.file_jpg).toMatchObject({
      previewUrl: `https://cdn.example/${PUBLIC_JPG.storageKey}`,
      isPublic: true,
    });
    expect(byId.file_pdf.previewUrl).toBeNull();
    expect(byId.att_png).toMatchObject({
      name: 'chat-photo.png',
      category: 'image',
      isPublic: false,
      source: 'chat',
      previewUrl: `https://signed.example/${CHAT_PNG.storagePath}`,
    });
    expect(byId.att_pdf).toMatchObject({
      category: 'document',
      isPublic: false,
      previewUrl: null,
    });
  });

  it('filters chat rows by ?category after merge and still scopes File by category', async () => {
    seed('File', { data: [PRIVATE_PNG] });
    seed('Attachment', { data: [CHAT_PNG, CHAT_PDF] });

    const res = await GET(listReq('image'));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(eqOn('File', 'category').map((c) => c.value)).toEqual(['image']);
    expect(body.files.map((f: { id: string }) => f.id)).toEqual(['att_png', 'file_png']);
    expect(body.files.every((f: { category: string }) => f.category === 'image')).toBe(true);
  });

  it('counts File bytes only toward quota and defaults planId to free', async () => {
    seed('File', { data: [PRIVATE_PNG, PRIVATE_PDF] });
    seed('Attachment', { data: [CHAT_PNG] });

    const res = await GET(listReq());
    const body = await res.json();

    expect(body.quota).toEqual({
      planId: 'free',
      totalBytes: PLAN_QUOTAS.free.totalBytes,
      usedBytes: 5000,
      remainingBytes: PLAN_QUOTAS.free.totalBytes - 5000,
      label: PLAN_QUOTAS.free.label,
    });
  });

  it('uses the space planId for the quota gauge', async () => {
    mockGetSpaceForUser.mockResolvedValue({ ...SPACE, planId: 'pro' } as never);
    seed('File', { data: [PRIVATE_PNG] });
    seed('Attachment', { data: [] });

    const res = await GET(listReq());
    const body = await res.json();

    expect(body.quota.planId).toBe('pro');
    expect(body.quota.totalBytes).toBe(PLAN_QUOTAS.pro.totalBytes);
    expect(body.quota.usedBytes).toBe(1000);
    expect(body.quota.remainingBytes).toBe(PLAN_QUOTAS.pro.totalBytes - 1000);
  });

  it('keeps the list 200 when one preview sign fails', async () => {
    getSignedDownloadUrl.mockImplementation(async (key: string) => {
      if (key === PRIVATE_PNG.storageKey) throw new Error('signer down');
      return `https://signed.example/${key}`;
    });
    seed('File', { data: [PRIVATE_PNG, PUBLIC_JPG] });
    seed('Attachment', { data: [CHAT_PNG] });

    const res = await GET(listReq());
    expect(res.status).toBe(200);
    const body = await res.json();
    const byId = Object.fromEntries(body.files.map((f: { id: string }) => [f.id, f]));
    expect(byId.file_png.previewUrl).toBeNull();
    expect(byId.att_png.previewUrl).toBe(`https://signed.example/${CHAT_PNG.storagePath}`);
    expect(byId.file_jpg.previewUrl).toBe(`https://cdn.example/${PUBLIC_JPG.storageKey}`);
  });

  it('returns 500 when the File list query fails', async () => {
    seed('File', { error: { message: 'db down' } });
    seed('Attachment', { data: [] });

    const res = await GET(listReq());
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Failed to list files' });
  });
});
