/**
 * Route-level gates for the generic Files uploader.
 *
 * IDOR / no-workspace 404s already live in tenant-idor-*. These tests cover
 * the write path that those suites mock away: auth and per-user rate-limit
 * before any FormData or storage work, real magic-byte / MIME / size
 * validation, plan-tier quota, private tenant-prefixed keys, and insert
 * rollback when the row write fails.
 *
 * validateUpload is NOT mocked — a spoofed Content-Type must be rejected
 * by the same bytes the production route sees.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  existingBytes: [] as Array<{ sizeBytes: number }>,
  insertError: null as { message: string } | null,
  insertRow: null as Record<string, unknown> | null,
  fileRow: null as Record<string, unknown> | null,
  inserts: [] as Record<string, unknown>[],
  eqCalls: [] as Array<{ table: string; column: string; value: unknown }>,
  selectCalls: [] as Array<{ table: string; columns?: string }>,
  uploadObject: vi.fn(async () => undefined),
  deleteObject: vi.fn(async () => undefined),
  getSignedDownloadUrl: vi.fn(async () => 'https://signed.example/file'),
}));

vi.mock('@/lib/api-auth', () => ({
  requireAuth: vi.fn(),
}));

vi.mock('@/lib/space', () => ({
  getSpaceForUser: vi.fn(),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
}));

vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage')>();
  return {
    ...actual,
    uploadObject: (...a: unknown[]) => h.uploadObject(...a),
    deleteObject: (...a: unknown[]) => h.deleteObject(...a),
    getSignedDownloadUrl: (...a: unknown[]) => h.getSignedDownloadUrl(...(a as [string, number?])),
  };
});

vi.mock('@/lib/supabase', () => {
  function makeChain(table: string) {
    const chain: Record<string, unknown> = {};
    chain.select = (columns?: string) => {
      h.selectCalls.push({ table, columns });
      return chain;
    };
    chain.eq = (column: string, value: unknown) => {
      h.eqCalls.push({ table, column, value });
      return chain;
    };
    chain.insert = (values: Record<string, unknown>) => {
      h.inserts.push(values);
      return chain;
    };
    chain.single = async () => {
      if (h.insertError) return { data: null, error: h.insertError };
      return {
        data:
          h.insertRow ?? {
            id: 'file_1',
            name: 'ok.png',
            mimeType: 'image/png',
            category: 'image',
            sizeBytes: 8,
            isPublic: false,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        error: null,
      };
    };
    chain.maybeSingle = async () => ({ data: h.fileRow, error: null });
    (chain as { then: unknown }).then = (
      resolve: (v: unknown) => unknown,
      reject?: (e: unknown) => unknown,
    ) => Promise.resolve({ data: h.existingBytes, error: null }).then(resolve, reject);
    return chain;
  }
  return { supabase: { from: vi.fn((table: string) => makeChain(table)) } };
});

import { GET as getFileById } from '@/app/api/files/[id]/route';
import { POST as postDocument } from '@/app/api/files/documents/route';
import { POST } from '@/app/api/files/route';
import { requireAuth } from '@/lib/api-auth';
import { checkRateLimit } from '@/lib/rate-limit';
import { getSpaceForUser } from '@/lib/space';
import { CATEGORY_MAX_BYTES, PLAN_QUOTAS } from '@/lib/storage/limits';

const mockRequireAuth = vi.mocked(requireAuth);
const mockRateLimit = vi.mocked(checkRateLimit);
const mockSpace = vi.mocked(getSpaceForUser);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const HTML = new TextEncoder().encode('<!DOCTYPE html><html></html>');
const MB = 1024 * 1024;

function pngFile(name = 'ok.png', extra: Uint8Array = new Uint8Array()) {
  const bytes = new Uint8Array(PNG.length + extra.length);
  bytes.set(PNG, 0);
  bytes.set(extra, PNG.length);
  return new File([bytes], name, { type: 'image/png' });
}

function formWith(file: File): FormData {
  const fd = new FormData();
  fd.append('file', file);
  return fd;
}

function postReq(body: BodyInit, contentType?: string): NextRequest {
  return new NextRequest('http://localhost/api/files', {
    method: 'POST',
    headers: contentType ? { 'content-type': contentType } : undefined,
    body,
  });
}

function jsonReq(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.existingBytes = [];
  h.insertError = null;
  h.insertRow = null;
  h.fileRow = null;
  h.inserts = [];
  h.eqCalls = [];
  h.selectCalls = [];
  h.uploadObject.mockResolvedValue(undefined);
  h.deleteObject.mockResolvedValue(undefined);
  h.getSignedDownloadUrl.mockResolvedValue('https://signed.example/file');
  mockRequireAuth.mockResolvedValue({ userId: 'user_1' } as never);
  mockRateLimit.mockResolvedValue({ allowed: true } as never);
  mockSpace.mockResolvedValue({ id: 'space_1', planId: 'free' } as never);
});

describe('POST /api/files — admission gates', () => {
  it('returns 401 before rate-limit, space lookup, or storage', async () => {
    mockRequireAuth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await POST(postReq(formWith(pngFile())));

    expect(res.status).toBe(401);
    expect(mockRateLimit).not.toHaveBeenCalled();
    expect(mockSpace).not.toHaveBeenCalled();
    expect(h.uploadObject).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('returns 429 keyed files:upload:{userId} before space or storage', async () => {
    mockRateLimit.mockResolvedValue({ allowed: false } as never);

    const res = await POST(postReq(formWith(pngFile())));

    expect(res.status).toBe(429);
    expect(mockRateLimit).toHaveBeenCalledWith('files:upload:user_1', 50, 3600);
    expect(mockSpace).not.toHaveBeenCalled();
    expect(h.uploadObject).not.toHaveBeenCalled();
  });

  it('returns 404 with no workspace before reading the form', async () => {
    mockSpace.mockResolvedValue(null as never);

    const res = await POST(
      postReq(JSON.stringify({ file: 'nope' }), 'application/json'),
    );

    expect(res.status).toBe(404);
    expect(h.uploadObject).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('returns 400 for invalid form data before storage', async () => {
    const res = await POST(postReq(JSON.stringify({}), 'application/json'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Invalid form data' });
    expect(h.uploadObject).not.toHaveBeenCalled();
  });

  it('returns 400 when the file field is missing', async () => {
    const res = await POST(postReq(new FormData()));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'No file provided' });
    expect(h.uploadObject).not.toHaveBeenCalled();
  });

  it('returns 415 for an unsupported MIME before storage', async () => {
    const file = new File([new TextEncoder().encode('<svg></svg>')], 'x.svg', {
      type: 'image/svg+xml',
    });

    const res = await POST(postReq(formWith(file)));

    expect(res.status).toBe(415);
    const body = await res.json();
    expect(String(body.error)).toMatch(/unsupported file type/i);
    expect(h.uploadObject).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('rejects HTML spoofing application/pdf before storage', async () => {
    const file = new File([HTML], 'evil.pdf', { type: 'application/pdf' });

    const res = await POST(postReq(formWith(file)));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(String(body.error)).toMatch(/does not match/i);
    expect(h.uploadObject).not.toHaveBeenCalled();
  });

  it('rejects a file over the image category cap before storage', async () => {
    const over = new Uint8Array(CATEGORY_MAX_BYTES.image + 1 - PNG.length);
    const file = pngFile('huge.png', over);

    const res = await POST(postReq(formWith(file)));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(String(body.error)).toMatch(/exceeds .* image limit/i);
    expect(h.uploadObject).not.toHaveBeenCalled();
  });

  it('returns 413 when the free-plan quota would be exceeded, before storage', async () => {
    h.existingBytes = [{ sizeBytes: PLAN_QUOTAS.free.totalBytes }];

    const res = await POST(postReq(formWith(pngFile())));

    expect(res.status).toBe(413);
    const body = await res.json();
    expect(String(body.error)).toMatch(/storage quota exceeded/i);
    expect(body.quota).toEqual({
      totalBytes: PLAN_QUOTAS.free.totalBytes,
      usedBytes: PLAN_QUOTAS.free.totalBytes,
      remainingBytes: 0,
    });
    expect(h.eqCalls.filter((c) => c.table === 'File' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_1',
    ]);
    expect(h.uploadObject).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('allows the same usage on a pro plan (quota follows space.planId)', async () => {
    mockSpace.mockResolvedValue({ id: 'space_1', planId: 'pro' } as never);
    h.existingBytes = [{ sizeBytes: PLAN_QUOTAS.free.totalBytes }];

    const res = await POST(postReq(formWith(pngFile())));

    expect(res.status).toBe(201);
    expect(h.uploadObject).toHaveBeenCalledOnce();
  });

  it('stores a private object under files/{spaceId}/ and inserts a scoped File row', async () => {
    const file = new File([PDF], 'contract.pdf', { type: 'application/pdf' });

    const res = await POST(postReq(formWith(file)));

    expect(res.status).toBe(201);
    expect(h.uploadObject).toHaveBeenCalledOnce();
    const upload = h.uploadObject.mock.calls[0]?.[0] as {
      key: string;
      contentType: string;
      isPublic?: boolean;
    };
    expect(upload.key).toMatch(/^files\/space_1\/[0-9a-f-]{36}-contract\.pdf$/);
    expect(upload.contentType).toBe('application/pdf');
    expect(upload.isPublic).toBe(false);
    expect(h.inserts).toHaveLength(1);
    expect(h.inserts[0]).toMatchObject({
      spaceId: 'space_1',
      userId: 'user_1',
      storageKey: upload.key,
      name: 'contract.pdf',
      mimeType: 'application/pdf',
      category: 'document',
      sizeBytes: file.size,
      isPublic: false,
    });
  });

  it('strips path traversal from the stored filename', async () => {
    const file = new File([PNG], '../../etc/passwd.png', { type: 'image/png' });

    const res = await POST(postReq(formWith(file)));

    expect(res.status).toBe(201);
    const upload = h.uploadObject.mock.calls[0]?.[0] as { key: string };
    expect(upload.key).toMatch(/^files\/space_1\//);
    expect(upload.key).not.toContain('..');
    expect(upload.key).not.toContain('/etc/');
    expect(h.inserts[0]?.name).not.toMatch(/[/\\]/);
  });

  it('returns 500 and does not insert when storage fails', async () => {
    h.uploadObject.mockRejectedValueOnce(new Error('wasabi down'));

    const res = await POST(postReq(formWith(pngFile())));

    expect(res.status).toBe(500);
    expect(h.inserts).toHaveLength(0);
    expect(h.deleteObject).not.toHaveBeenCalled();
  });

  it('rolls back the stored object when the File insert fails', async () => {
    h.insertError = { message: 'insert failed' };

    const res = await POST(postReq(formWith(pngFile())));

    expect(res.status).toBe(500);
    expect(h.uploadObject).toHaveBeenCalledOnce();
    const upload = h.uploadObject.mock.calls[0]?.[0] as { key: string };
    expect(h.deleteObject).toHaveBeenCalledWith(upload.key);
  });
});

describe('GET /api/files/[id] — signed download', () => {
  it('signs the tenant row key for 5 minutes and omits storageKey from the body', async () => {
    h.fileRow = {
      id: 'file_1',
      spaceId: 'space_1',
      storageKey: 'files/space_1/secret.pdf',
      name: 'secret.pdf',
      mimeType: 'application/pdf',
    };

    const res = await getFileById(new NextRequest('http://localhost/api/files/file_1'), {
      params: Promise.resolve({ id: 'file_1' }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      url: 'https://signed.example/file',
      name: 'secret.pdf',
      mimeType: 'application/pdf',
    });
    expect(h.getSignedDownloadUrl).toHaveBeenCalledWith('files/space_1/secret.pdf', 300);
    expect(h.eqCalls.filter((c) => c.table === 'File' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_1',
    ]);
  });

  it('returns 500 when signing fails and does not invent a URL', async () => {
    h.fileRow = {
      id: 'file_1',
      spaceId: 'space_1',
      storageKey: 'files/space_1/secret.pdf',
      name: 'secret.pdf',
      mimeType: 'application/pdf',
    };
    h.getSignedDownloadUrl.mockRejectedValueOnce(new Error('signer down'));

    const res = await getFileById(new NextRequest('http://localhost/api/files/file_1'), {
      params: Promise.resolve({ id: 'file_1' }),
    });

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Could not generate download link' });
    expect(body).not.toHaveProperty('url');
  });
});

describe('POST /api/files/documents — in-app editor writes', () => {
  it('returns 400 for missing title before storage', async () => {
    const res = await postDocument(jsonReq('http://localhost/api/files/documents', { content: 'hi' }));

    expect(res.status).toBe(400);
    expect(h.uploadObject).not.toHaveBeenCalled();
  });

  it('returns 400 when the title exceeds 200 characters', async () => {
    const res = await postDocument(
      jsonReq('http://localhost/api/files/documents', { title: 'a'.repeat(201), content: 'hi' }),
    );

    expect(res.status).toBe(400);
    expect(h.uploadObject).not.toHaveBeenCalled();
  });

  it('returns 413 when the document exceeds 1 MB, before storage', async () => {
    const res = await postDocument(
      jsonReq('http://localhost/api/files/documents', {
        title: 'notes',
        content: 'x'.repeat(1_000_001),
      }),
    );

    expect(res.status).toBe(413);
    expect(h.uploadObject).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('stores private markdown under files/{spaceId}/ and rolls back on insert failure', async () => {
    const res = await postDocument(
      jsonReq('http://localhost/api/files/documents', { title: 'Offer notes', content: '# hi' }),
    );

    expect(res.status).toBe(201);
    const upload = h.uploadObject.mock.calls[0]?.[0] as {
      key: string;
      contentType: string;
      isPublic?: boolean;
      body: string;
    };
    expect(upload.key).toMatch(/^files\/space_1\/[0-9a-f-]{36}-Offer_notes\.md$/);
    expect(upload.contentType).toBe('text/markdown');
    expect(upload.isPublic).toBe(false);
    expect(upload.body).toBe('# hi');
    expect(h.inserts[0]).toMatchObject({
      spaceId: 'space_1',
      userId: 'user_1',
      mimeType: 'text/markdown',
      category: 'document',
      isPublic: false,
      name: 'Offer notes',
    });

    h.uploadObject.mockClear();
    h.deleteObject.mockClear();
    h.inserts = [];
    h.insertError = { message: 'insert failed' };

    const failed = await postDocument(
      jsonReq('http://localhost/api/files/documents', { title: 'Offer notes', content: '# hi' }),
    );
    expect(failed.status).toBe(500);
    const failedUpload = h.uploadObject.mock.calls[0]?.[0] as { key: string };
    expect(h.deleteObject).toHaveBeenCalledWith(failedUpload.key);
  });
});
