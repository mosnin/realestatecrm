/**
 * MCP API keys are long-lived workspace credentials. The plaintext key and
 * OAuth client secret must appear on create exactly once; list/delete must
 * never select hashes or raw secrets; generation is rate-limited and capped.
 *
 * DELETE /api/mcp-keys/[id] IDOR is already covered. These tests lock the
 * create/list/collection-delete gates that those suites do not exercise.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  keyCount: 0,
  listRows: [] as Record<string, unknown>[],
  existing: null as { id: string } | null,
  insertError: null as { message: string } | null,
  deleteError: null as { message: string } | null,
  inserts: [] as Record<string, unknown>[],
  deletes: 0,
  selectCalls: [] as Array<{ table: string; columns?: string; options?: unknown }>,
  eqCalls: [] as Array<{ table: string; column: string; value: unknown }>,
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

vi.mock('@/lib/supabase', () => {
  function makeChain(table: string) {
    let lastSelect: { columns?: string; options?: unknown } | undefined;
    const chain: Record<string, unknown> = {};
    chain.select = (columns?: string, options?: unknown) => {
      lastSelect = { columns, options };
      h.selectCalls.push({ table, columns, options });
      return chain;
    };
    chain.eq = (column: string, value: unknown) => {
      h.eqCalls.push({ table, column, value });
      return chain;
    };
    chain.order = () => chain;
    chain.insert = (values: Record<string, unknown>) => {
      h.inserts.push(values);
      return chain;
    };
    chain.delete = () => {
      h.deletes += 1;
      return chain;
    };
    chain.single = async () => {
      if (h.insertError) return { data: null, error: h.insertError };
      const row = h.inserts[h.inserts.length - 1] ?? {};
      return {
        data: {
          id: 'key_1',
          name: row.name,
          keyPrefix: row.keyPrefix,
          createdAt: '2026-01-01T00:00:00.000Z',
          clientId: row.clientId,
          expiresAt: row.expiresAt,
        },
        error: null,
      };
    };
    chain.maybeSingle = async () => ({ data: h.existing, error: null });
    (chain as { then: unknown }).then = (
      resolve: (v: unknown) => unknown,
      reject?: (e: unknown) => unknown,
    ) => {
      const head = Boolean(
        lastSelect?.options &&
          typeof lastSelect.options === 'object' &&
          lastSelect.options !== null &&
          'head' in lastSelect.options &&
          (lastSelect.options as { head?: boolean }).head,
      );
      const payload = head
        ? { count: h.keyCount, data: null, error: h.deleteError }
        : { data: h.listRows, error: h.deleteError, count: h.keyCount };
      return Promise.resolve(payload).then(resolve, reject);
    };
    return chain;
  }
  return { supabase: { from: vi.fn((table: string) => makeChain(table)) } };
});

import { DELETE, GET, POST } from '@/app/api/mcp-keys/route';
import { requireAuth } from '@/lib/api-auth';
import { checkRateLimit } from '@/lib/rate-limit';
import { getSpaceForUser } from '@/lib/space';

const mockRequireAuth = vi.mocked(requireAuth);
const mockRateLimit = vi.mocked(checkRateLimit);
const mockSpace = vi.mocked(getSpaceForUser);

function jsonReq(method: string, body?: unknown): NextRequest {
  return new NextRequest('http://localhost/api/mcp-keys', {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

beforeEach(() => {
  vi.clearAllMocks();
  h.keyCount = 0;
  h.listRows = [];
  h.existing = null;
  h.insertError = null;
  h.deleteError = null;
  h.inserts = [];
  h.deletes = 0;
  h.selectCalls = [];
  h.eqCalls = [];
  mockRequireAuth.mockResolvedValue({ userId: 'user_1' } as never);
  mockRateLimit.mockResolvedValue({ allowed: true } as never);
  mockSpace.mockResolvedValue({ id: 'space_1' } as never);
});

describe('POST /api/mcp-keys', () => {
  it('returns 401 before space lookup, rate-limit, or insert', async () => {
    mockRequireAuth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await POST(jsonReq('POST', { name: 'Claude' }));

    expect(res.status).toBe(401);
    expect(mockSpace).not.toHaveBeenCalled();
    expect(mockRateLimit).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('returns 404 with no workspace before rate-limit or insert', async () => {
    mockSpace.mockResolvedValue(null as never);

    const res = await POST(jsonReq('POST', { name: 'Claude' }));

    expect(res.status).toBe(404);
    expect(mockRateLimit).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('returns 429 keyed mcp:keygen:{userId} before counting or inserting', async () => {
    mockRateLimit.mockResolvedValue({ allowed: false } as never);

    const res = await POST(jsonReq('POST', { name: 'Claude' }));

    expect(res.status).toBe(429);
    expect(mockRateLimit).toHaveBeenCalledWith('mcp:keygen:user_1', 10, 3600);
    expect(h.selectCalls).toHaveLength(0);
    expect(h.inserts).toHaveLength(0);
  });

  it('returns 400 at 20 keys and does not insert a 21st', async () => {
    h.keyCount = 20;

    const res = await POST(jsonReq('POST', { name: 'Claude' }));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Maximum 20 API keys per workspace' });
    expect(h.inserts).toHaveLength(0);
    expect(h.eqCalls.filter((c) => c.table === 'McpApiKey' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_1',
    ]);
  });

  it('strips markup from the name and caps it at 100 characters', async () => {
    const res = await POST(
      jsonReq('POST', { name: `<script>alert("x")</script>${'a'.repeat(120)}` }),
    );

    expect(res.status).toBe(201);
    expect(h.inserts[0]?.name).toBe(`scriptalert(x)/script${'a'.repeat(79)}`);
    expect(String(h.inserts[0]?.name).length).toBe(100);
  });

  it('defaults the name when the body is empty', async () => {
    const res = await POST(new NextRequest('http://localhost/api/mcp-keys', { method: 'POST' }));

    expect(res.status).toBe(201);
    expect(h.inserts[0]?.name).toBe('Default');
  });

  it('returns plaintext once, persists only hashes, and scopes the row to the caller space', async () => {
    const before = Date.now();
    const res = await POST(jsonReq('POST', { name: 'Claude' }));
    const after = Date.now();

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      name: string;
      key: string;
      keyPrefix: string;
      clientId: string;
      clientSecret: string;
      expiresAt: string;
      tokenUrl: string;
      mcpUrl: string;
    };

    expect(body.key).toMatch(/^chippi_[0-9a-f]{48}$/);
    expect(body.clientSecret).toMatch(/^cs_[0-9a-f]{64}$/);
    expect(body.clientId).toMatch(/^chippi_[0-9a-f]{32}$/);
    expect(body.keyPrefix).toBe(`${body.key.slice(0, 12)}...`);
    expect(body.tokenUrl).toBe('https://www.usechippi.com/api/mcp/oauth/token');
    expect(body.mcpUrl).toBe('https://www.usechippi.com/api/mcp');

    const expiresAt = Date.parse(body.expiresAt);
    const yearMs = 365 * 24 * 60 * 60 * 1000;
    expect(expiresAt).toBeGreaterThanOrEqual(before + yearMs - 5_000);
    expect(expiresAt).toBeLessThanOrEqual(after + yearMs + 5_000);

    expect(h.inserts).toHaveLength(1);
    const row = h.inserts[0]!;
    expect(row.spaceId).toBe('space_1');
    expect(row.keyHash).toBe(sha256(body.key));
    expect(row.clientSecretHash).toBe(sha256(body.clientSecret));
    expect(row.clientId).toBe(body.clientId);
    expect(JSON.stringify(row)).not.toContain(body.key);
    expect(JSON.stringify(row)).not.toContain(body.clientSecret);
    expect(row).not.toHaveProperty('key');
    expect(row).not.toHaveProperty('clientSecret');
  });

  it('returns 500 without leaking a generated secret when insert fails', async () => {
    h.insertError = { message: 'insert failed' };

    const res = await POST(jsonReq('POST', { name: 'Claude' }));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Failed to create API key' });
    expect(body).not.toHaveProperty('key');
    expect(body).not.toHaveProperty('clientSecret');
  });
});

describe('GET /api/mcp-keys', () => {
  it('lists only public columns for the caller space (no hashes or secrets)', async () => {
    h.listRows = [
      {
        id: 'key_1',
        name: 'Claude',
        keyPrefix: 'chippi_abc...',
        lastUsedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    ];

    const res = await GET(new NextRequest('http://localhost/api/mcp-keys'));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ keys: h.listRows });
    expect(h.selectCalls.map((c) => c.columns)).toEqual([
      'id, name, keyPrefix, lastUsedAt, createdAt, expiresAt',
    ]);
    const selected = String(h.selectCalls[0]?.columns);
    expect(selected).not.toMatch(/hash/i);
    expect(selected).not.toMatch(/\bkey\b/);
    expect(selected).not.toMatch(/secret/i);
    expect(h.eqCalls.filter((c) => c.table === 'McpApiKey' && c.column === 'spaceId').map((c) => c.value)).toEqual([
      'space_1',
    ]);
  });
});

describe('DELETE /api/mcp-keys', () => {
  it('returns 400 without a delete when id is missing', async () => {
    const res = await DELETE(jsonReq('DELETE', {}));

    expect(res.status).toBe(400);
    expect(h.deletes).toBe(0);
  });

  it('returns 404 for an unknown id in this space and does not delete', async () => {
    h.existing = null;

    const res = await DELETE(jsonReq('DELETE', { id: 'key_missing' }));

    expect(res.status).toBe(404);
    expect(h.deletes).toBe(0);
    expect(h.eqCalls.filter((c) => c.table === 'McpApiKey' && c.column === 'spaceId').map((c) => c.value)).toContain(
      'space_1',
    );
  });

  it('deletes only after a space-scoped lookup hits', async () => {
    h.existing = { id: 'key_1' };

    const res = await DELETE(jsonReq('DELETE', { id: 'key_1' }));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true });
    expect(h.deletes).toBe(1);
    expect(
      h.eqCalls.filter((c) => c.table === 'McpApiKey' && c.column === 'id').map((c) => c.value),
    ).toContain('key_1');
  });
});
