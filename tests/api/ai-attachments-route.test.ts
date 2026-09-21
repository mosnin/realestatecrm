/**
 * POST/DELETE /api/ai/attachments and GET /api/ai/attachments/[id].
 *
 * No-workspace 404s already live in the tenant-idor suite. These tests lock
 * the remaining boundaries: auth/rate-limit before storage, MIME + magic-byte
 * sniff, 25 MB cap, private `chat-attachments/{spaceId}/` keys, insert
 * rollback, and signed URLs that never echo `storagePath`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('@/lib/api-auth', () => ({
  requireAuth: vi.fn(),
}));

vi.mock('@/lib/space', () => ({
  getSpaceForUser: vi.fn(),
}));

const rate = { allowed: true };
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: rate.allowed })),
}));

vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/extraction/extract', () => ({
  extractAttachmentText: vi.fn(async () => ({ text: null, status: 'skipped' })),
}));

const uploadObject = vi.fn(async () => undefined);
const deleteObject = vi.fn(async () => undefined);
const getSignedDownloadUrl = vi.fn(async () => 'https://signed.example/preview');

vi.mock('@/lib/storage', () => ({
  uploadObject: (...a: unknown[]) => uploadObject(...a),
  deleteObject: (...a: unknown[]) => deleteObject(...a),
  getSignedDownloadUrl: (...a: unknown[]) => getSignedDownloadUrl(...(a as [])),
  buildKey: (prefix: string, ...segments: string[]) => {
    const prefixes: Record<string, string> = { chatAttachments: 'chat-attachments' };
    return [prefixes[prefix] ?? prefix, ...segments].filter(Boolean).join('/');
  },
}));

type TableResult = { data?: unknown; error?: unknown };

const tableQueues: Record<string, TableResult[]> = {};
const eqCalls: { table: string; column: string; value: unknown }[] = [];
const insertCalls: { table: string; values: unknown }[] = [];
const deleteCalls: { table: string }[] = [];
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
  for (const m of ['select', 'order', 'limit', 'in', 'update', 'upsert', 'not', 'is', 'neq']) {
    chain[m] = vi.fn(() => chain);
  }
  chain.eq = vi.fn((column: string, value: unknown) => {
    eqCalls.push({ table, column, value });
    return chain;
  });
  chain.insert = vi.fn((values: unknown) => {
    insertCalls.push({ table, values });
    return chain;
  });
  chain.delete = vi.fn(() => {
    deleteCalls.push({ table });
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

import { POST, DELETE } from '@/app/api/ai/attachments/route';
import { GET } from '@/app/api/ai/attachments/[id]/route';
import { requireAuth } from '@/lib/api-auth';
import { getSpaceForUser } from '@/lib/space';
import { checkRateLimit } from '@/lib/rate-limit';

const mockRequireAuth = vi.mocked(requireAuth);
const mockGetSpaceForUser = vi.mocked(getSpaceForUser);
const mockCheckRateLimit = vi.mocked(checkRateLimit);

const SPACE = { id: 'space_caller', slug: 'jane', name: 'Jane', ownerId: 'u_caller' } as never;

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html></html>');

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(tableQueues)) delete tableQueues[k];
  eqCalls.length = 0;
  insertCalls.length = 0;
  deleteCalls.length = 0;
  fromTables.length = 0;
  rate.allowed = true;
  mockRequireAuth.mockResolvedValue({ userId: 'u_caller' });
  mockGetSpaceForUser.mockResolvedValue(SPACE);
  getSignedDownloadUrl.mockResolvedValue('https://signed.example/preview');
});

function formReq(file: File | null, extra?: Record<string, string>) {
  const fd = new FormData();
  if (file) fd.append('file', file);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  }
  return new NextRequest('http://localhost/api/ai/attachments', {
    method: 'POST',
    body: fd,
  });
}

describe('POST /api/ai/attachments', () => {
  it('returns 401 before rate-limit, space, or storage', async () => {
    mockRequireAuth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await POST(formReq(new File([PDF_BYTES], 'c.pdf', { type: 'application/pdf' })));

    expect(res.status).toBe(401);
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockGetSpaceForUser).not.toHaveBeenCalled();
    expect(uploadObject).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
  });

  it('returns 429 after auth and does not touch space or storage', async () => {
    rate.allowed = false;

    const res = await POST(formReq(new File([PDF_BYTES], 'c.pdf', { type: 'application/pdf' })));

    expect(res.status).toBe(429);
    expect(mockCheckRateLimit).toHaveBeenCalledWith('ai:attachments:u_caller', 30, 60);
    expect(mockGetSpaceForUser).not.toHaveBeenCalled();
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid form / missing file before storage', async () => {
    const invalid = await POST(
      new NextRequest('http://localhost/api/ai/attachments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(invalid.status).toBe(400);
    expect(uploadObject).not.toHaveBeenCalled();

    const missing = await POST(formReq(null));
    expect(missing.status).toBe(400);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('returns 413 over 25 MB before storage', async () => {
    const file = new File([PDF_BYTES], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(file, 'size', { configurable: true, value: 25 * 1024 * 1024 + 1 });
    // NextRequest serializes FormData and rebuilds File, dropping the size
    // override — stub formData() so the route sees the oversized File.
    const req = new NextRequest('http://localhost/api/ai/attachments', { method: 'POST' });
    vi.spyOn(req, 'formData').mockResolvedValue({
      get: (name: string) => (name === 'file' ? file : null),
    } as FormData);

    const res = await POST(req);

    expect(res.status).toBe(413);
    expect(uploadObject).not.toHaveBeenCalled();
    expect(insertCalls).toEqual([]);
  });

  it('returns 415 for image/svg+xml before storage', async () => {
    const res = await POST(
      formReq(new File(['<svg></svg>'], 'x.svg', { type: 'image/svg+xml' })),
    );

    expect(res.status).toBe(415);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('rejects HTML spoofing application/pdf before storage', async () => {
    const res = await POST(
      formReq(new File([HTML_BYTES], 'evil.pdf', { type: 'application/pdf' })),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(String(body.error)).toMatch(/does not match/i);
    expect(uploadObject).not.toHaveBeenCalled();
    expect(insertCalls).toEqual([]);
  });

  it('stores a private object under chat-attachments/{spaceId}/ and inserts a scoped row', async () => {
    seed('Attachment', { error: null });

    const res = await POST(
      formReq(new File([PNG_BYTES], '../../bank-statement.png', { type: 'image/png' })),
    );

    expect(res.status).toBe(200);
    expect(uploadObject).toHaveBeenCalledTimes(1);
    const upload = uploadObject.mock.calls[0]?.[0] as {
      key: string;
      contentType: string;
      isPublic: boolean;
    };
    expect(upload.isPublic).toBe(false);
    expect(upload.contentType).toBe('image/png');
    expect(upload.key).toMatch(/^chat-attachments\/space_caller\/[0-9a-f-]+-\.bank-statement\.png$/);
    expect(getSignedDownloadUrl).toHaveBeenCalledWith(upload.key, 20 * 60);

    expect(insertCalls).toHaveLength(1);
    const row = insertCalls[0]?.values as {
      spaceId: string;
      userId: string;
      filename: string;
      storagePath: string;
      publicUrl: string;
      mimeType: string;
    };
    expect(row).toMatchObject({
      spaceId: 'space_caller',
      userId: 'u_caller',
      filename: '.bank-statement.png',
      storagePath: upload.key,
      publicUrl: '',
      mimeType: 'image/png',
    });

    const body = await res.json();
    expect(body.publicUrl).toBe('https://signed.example/preview');
    expect(body.filename).toBe('.bank-statement.png');
    expect(body.storagePath).toBeUndefined();
    expect(body.isImage).toBe(true);
  });

  it('returns 500 on storage fail and does not insert', async () => {
    uploadObject.mockRejectedValueOnce(new Error('wasabi down'));

    const res = await POST(formReq(new File([PNG_BYTES], 'pic.png', { type: 'image/png' })));

    expect(res.status).toBe(500);
    expect(insertCalls).toEqual([]);
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('rolls back the object when signing the preview URL fails', async () => {
    getSignedDownloadUrl.mockRejectedValueOnce(new Error('sign fail'));

    const res = await POST(formReq(new File([PNG_BYTES], 'pic.png', { type: 'image/png' })));

    expect(res.status).toBe(500);
    expect(deleteObject).toHaveBeenCalledTimes(1);
    const key = (uploadObject.mock.calls[0]?.[0] as { key: string }).key;
    expect(deleteObject).toHaveBeenCalledWith(key);
    expect(insertCalls).toEqual([]);
  });

  it('rolls back the object when Attachment insert fails', async () => {
    seed('Attachment', { error: { message: 'insert failed' } });

    const res = await POST(formReq(new File([PNG_BYTES], 'pic.png', { type: 'image/png' })));

    expect(res.status).toBe(500);
    expect(insertCalls).toHaveLength(1);
    const key = (uploadObject.mock.calls[0]?.[0] as { key: string }).key;
    expect(deleteObject).toHaveBeenCalledWith(key);
    const body = await res.json();
    expect(body.error).toBe('insert failed');
  });
});

describe('DELETE /api/ai/attachments', () => {
  it('returns 400 without id after auth, before lookup', async () => {
    const res = await DELETE(new NextRequest('http://localhost/api/ai/attachments', { method: 'DELETE' }));

    expect(res.status).toBe(400);
    expect(fromTables).toEqual([]);
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown id after a space-scoped lookup and does not delete storage', async () => {
    seed('Attachment', { data: null });

    const res = await DELETE(
      new NextRequest('http://localhost/api/ai/attachments?id=att_missing', { method: 'DELETE' }),
    );

    expect(res.status).toBe(404);
    expect(eqCalls.filter((c) => c.table === 'Attachment' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_caller',
    ]);
    expect(eqCalls.filter((c) => c.column === 'id').map((c) => c.value)).toEqual(['att_missing']);
    expect(deleteObject).not.toHaveBeenCalled();
    expect(deleteCalls).toEqual([]);
  });
});

describe('GET /api/ai/attachments/[id]', () => {
  const params = { params: Promise.resolve({ id: 'att_1' }) };

  it('returns 401 before space or Attachment', async () => {
    mockRequireAuth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await GET(new NextRequest('http://localhost/api/ai/attachments/att_1'), params);

    expect(res.status).toBe(401);
    expect(mockGetSpaceForUser).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('returns 404 for a foreign id after a space-scoped lookup and does not sign', async () => {
    seed('Attachment', { data: null });

    const res = await GET(new NextRequest('http://localhost/api/ai/attachments/att_victim'), {
      params: Promise.resolve({ id: 'att_victim' }),
    });

    expect(res.status).toBe(404);
    expect(eqCalls.filter((c) => c.table === 'Attachment' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_caller',
    ]);
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('returns a 5-minute signed URL without storagePath', async () => {
    seed('Attachment', {
      data: {
        id: 'att_1',
        spaceId: 'space_caller',
        storagePath: 'chat-attachments/space_caller/att_1-note.png',
        filename: 'note.png',
        mimeType: 'image/png',
      },
    });

    const res = await GET(new NextRequest('http://localhost/api/ai/attachments/att_1'), params);

    expect(res.status).toBe(200);
    expect(getSignedDownloadUrl).toHaveBeenCalledWith(
      'chat-attachments/space_caller/att_1-note.png',
      5 * 60,
    );
    const body = await res.json();
    expect(body).toEqual({
      url: 'https://signed.example/preview',
      filename: 'note.png',
      mimeType: 'image/png',
    });
    expect(body.storagePath).toBeUndefined();
    expect(body.storageKey).toBeUndefined();
  });

  it('returns 500 when signing fails and does not invent a URL', async () => {
    seed('Attachment', {
      data: {
        id: 'att_1',
        spaceId: 'space_caller',
        storagePath: 'chat-attachments/space_caller/att_1-note.png',
        filename: 'note.png',
        mimeType: 'image/png',
      },
    });
    getSignedDownloadUrl.mockRejectedValueOnce(new Error('kms'));

    const res = await GET(new NextRequest('http://localhost/api/ai/attachments/att_1'), params);

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Could not generate download link' });
    expect(body.url).toBeUndefined();
  });
});
