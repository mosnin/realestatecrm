/**
 * GET/PUT/DELETE /api/files/documents/[id] — markdown-only editor documents.
 *
 * Editor documents are File rows with mimeType=text/markdown. loadDoc scopes
 * every operation to the caller's space AND that mime, so a regular uploaded
 * PDF id must 404 here (no overwrite, no delete, no content leak). Title and
 * size caps run before storage.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('@/lib/api-auth', () => ({
  requireAuth: vi.fn(),
}));

vi.mock('@/lib/space', () => ({
  getSpaceForUser: vi.fn(),
}));

const uploadObject = vi.fn(async () => undefined);
const deleteObject = vi.fn(async () => undefined);
const getObjectText = vi.fn(async () => '# notes');

vi.mock('@/lib/storage', () => ({
  uploadObject: (opts: unknown) => uploadObject(opts),
  deleteObject: (key: string) => deleteObject(key),
  getObjectText: (key: string) => getObjectText(key),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

type TableResult = { data?: unknown; error?: unknown };

const tableQueues: Record<string, TableResult[]> = {};
const eqCalls: { table: string; column: string; value: unknown }[] = [];
const updateCalls: { table: string; payload: unknown }[] = [];
const deleteCalls: { table: string }[] = [];
const fromTables: string[] = [];

function seed(table: string, ...results: TableResult[]) {
  tableQueues[table] = (tableQueues[table] ?? []).concat(results);
}

function nextResult(table: string): TableResult {
  const q = tableQueues[table];
  if (q && q.length > 0) return q.shift() as TableResult;
  return { data: null };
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
  chain.update = vi.fn((payload: unknown) => {
    updateCalls.push({ table, payload });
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

import { DELETE, GET, PUT } from '@/app/api/files/documents/[id]/route';
import { DOC_MIME } from '@/app/api/files/documents/route';
import { requireAuth } from '@/lib/api-auth';
import { getSpaceForUser } from '@/lib/space';

const mockRequireAuth = vi.mocked(requireAuth);
const mockGetSpaceForUser = vi.mocked(getSpaceForUser);

const SPACE = { id: 'space_caller', slug: 'jane', name: 'Jane', ownerId: 'u_caller' } as never;
const DOC = {
  id: 'doc_1',
  spaceId: 'space_caller',
  storageKey: 'files/space_caller/doc_1-notes.md',
  name: 'Notes',
  createdAt: '2026-09-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(tableQueues)) delete tableQueues[k];
  eqCalls.length = 0;
  updateCalls.length = 0;
  deleteCalls.length = 0;
  fromTables.length = 0;
  mockRequireAuth.mockResolvedValue({ userId: 'u_caller' });
  mockGetSpaceForUser.mockResolvedValue(SPACE);
  uploadObject.mockResolvedValue(undefined);
  deleteObject.mockResolvedValue(undefined);
  getObjectText.mockResolvedValue('# notes');
});

function params(id: string) {
  return { params: Promise.resolve({ id }) };
}

function putReq(body: unknown) {
  return new NextRequest('http://localhost/api/files/documents/doc_1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function eqOn(table: string, column: string) {
  return eqCalls.filter((c) => c.table === table && c.column === column);
}

describe('GET /api/files/documents/[id]', () => {
  it('returns 401 before space or File lookup', async () => {
    mockRequireAuth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await GET(new NextRequest('http://localhost/api/files/documents/doc_1'), params('doc_1'));

    expect(res.status).toBe(401);
    expect(mockGetSpaceForUser).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
  });

  it('404s a missing, foreign, or non-markdown File id and does not read storage', async () => {
    seed('File', { data: null });

    const res = await GET(new NextRequest('http://localhost/api/files/documents/file_pdf'), params('file_pdf'));

    expect(res.status).toBe(404);
    expect(getObjectText).not.toHaveBeenCalled();
    expect(eqOn('File', 'spaceId').map((c) => c.value)).toEqual(['space_caller']);
    expect(eqOn('File', 'id').map((c) => c.value)).toEqual(['file_pdf']);
    expect(eqOn('File', 'mimeType').map((c) => c.value)).toEqual([DOC_MIME]);
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain('storageKey');
    expect(body).not.toContain('# notes');
  });

  it('returns title + content and never the storage key', async () => {
    seed('File', { data: DOC });
    getObjectText.mockResolvedValue('## Offer notes');

    const res = await GET(new NextRequest('http://localhost/api/files/documents/doc_1'), params('doc_1'));

    expect(res.status).toBe(200);
    expect(getObjectText).toHaveBeenCalledWith(DOC.storageKey);
    const body = await res.json();
    expect(body).toEqual({
      id: 'doc_1',
      title: 'Notes',
      content: '## Offer notes',
      createdAt: DOC.createdAt,
    });
    expect(JSON.stringify(body)).not.toContain('storageKey');
  });

  it('returns 500 when object text cannot be loaded', async () => {
    seed('File', { data: DOC });
    getObjectText.mockRejectedValue(new Error('missing object'));

    const res = await GET(new NextRequest('http://localhost/api/files/documents/doc_1'), params('doc_1'));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Failed to load document' });
  });
});

describe('PUT /api/files/documents/[id]', () => {
  it('returns 400 for invalid JSON before File lookup or storage', async () => {
    const res = await PUT(putReq('{'), params('doc_1'));

    expect(res.status).toBe(400);
    expect(fromTables).toEqual([]);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('returns 400 for a missing or oversized title before File lookup', async () => {
    const missing = await PUT(putReq({ title: '  ', content: 'ok' }), params('doc_1'));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: 'Title is required' });

    const long = await PUT(putReq({ title: 'x'.repeat(201), content: 'ok' }), params('doc_1'));
    expect(long.status).toBe(400);
    expect(await long.json()).toEqual({ error: 'Title is too long' });

    expect(fromTables).toEqual([]);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('returns 413 for content over 1 MB before File lookup', async () => {
    const res = await PUT(putReq({ title: 'Notes', content: 'x'.repeat(1_000_001) }), params('doc_1'));

    expect(res.status).toBe(413);
    expect(fromTables).toEqual([]);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('404s a non-markdown or foreign id and does not overwrite storage', async () => {
    seed('File', { data: null });

    const res = await PUT(putReq({ title: 'Hijack', content: 'stolen' }), params('file_pdf'));

    expect(res.status).toBe(404);
    expect(uploadObject).not.toHaveBeenCalled();
    expect(updateCalls).toEqual([]);
    expect(eqOn('File', 'mimeType').map((c) => c.value)).toEqual([DOC_MIME]);
    expect(eqOn('File', 'spaceId').map((c) => c.value)).toEqual(['space_caller']);
  });

  it('overwrites the existing private markdown object and updates name + size in-space', async () => {
    seed('File', { data: DOC });
    seed('File', { data: null });

    const content = 'Updated offer notes';
    const res = await PUT(putReq({ title: '  Offer  ', content }), params('doc_1'));

    expect(res.status).toBe(200);
    expect(uploadObject).toHaveBeenCalledWith({
      key: DOC.storageKey,
      body: content,
      contentType: DOC_MIME,
      isPublic: false,
    });
    expect(updateCalls).toEqual([
      { table: 'File', payload: { name: 'Offer', sizeBytes: Buffer.byteLength(content, 'utf-8') } },
    ]);
    expect(eqOn('File', 'id').map((c) => c.value)).toContain('doc_1');
    expect(eqOn('File', 'spaceId').map((c) => c.value)).toContain('space_caller');
    await expect(res.json()).resolves.toEqual({
      id: 'doc_1',
      title: 'Offer',
      createdAt: DOC.createdAt,
    });
  });

  it('returns 500 and does not update the row when storage overwrite fails', async () => {
    seed('File', { data: DOC });
    uploadObject.mockRejectedValue(new Error('wasabi down'));

    const res = await PUT(putReq({ title: 'Offer', content: 'x' }), params('doc_1'));

    expect(res.status).toBe(500);
    expect(updateCalls).toEqual([]);
    await expect(res.json()).resolves.toEqual({ error: 'Failed to save document' });
  });
});

describe('DELETE /api/files/documents/[id]', () => {
  it('404s a non-markdown or foreign id and does not delete the row or object', async () => {
    seed('File', { data: null });

    const res = await DELETE(
      new NextRequest('http://localhost/api/files/documents/file_pdf', { method: 'DELETE' }),
      params('file_pdf'),
    );

    expect(res.status).toBe(404);
    expect(deleteCalls).toEqual([]);
    expect(deleteObject).not.toHaveBeenCalled();
    expect(eqOn('File', 'mimeType').map((c) => c.value)).toEqual([DOC_MIME]);
  });

  it('deletes the tenant File row then the storage object', async () => {
    seed('File', { data: DOC });
    seed('File', { data: null });

    const res = await DELETE(
      new NextRequest('http://localhost/api/files/documents/doc_1', { method: 'DELETE' }),
      params('doc_1'),
    );

    expect(res.status).toBe(200);
    expect(deleteCalls).toEqual([{ table: 'File' }]);
    expect(eqOn('File', 'id').map((c) => c.value)).toContain('doc_1');
    expect(eqOn('File', 'spaceId').map((c) => c.value)).toContain('space_caller');
    expect(deleteObject).toHaveBeenCalledWith(DOC.storageKey);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it('still returns 200 when storage cleanup fails after the row is gone', async () => {
    seed('File', { data: DOC });
    seed('File', { data: null });
    deleteObject.mockRejectedValue(new Error('already gone'));

    const res = await DELETE(
      new NextRequest('http://localhost/api/files/documents/doc_1', { method: 'DELETE' }),
      params('doc_1'),
    );

    expect(res.status).toBe(200);
    expect(deleteCalls).toEqual([{ table: 'File' }]);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });
});
