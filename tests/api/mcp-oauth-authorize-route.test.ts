/**
 * POST /api/mcp/oauth/authorize — PKCE code issuance.
 *
 * The code is bearer-equivalent. It must never be minted for a non-allowlisted
 * redirect, a foreign/expired MCP key, or a missing PKCE challenge. Happy path
 * inserts a space-scoped McpAuthCode and returns redirect_url with that code.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('@/lib/api-auth', () => ({
  requireAuth: vi.fn(),
}));

vi.mock('@/lib/space', () => ({
  getSpaceForUser: vi.fn(),
}));

type TableResult = { data?: unknown; error?: unknown };

const tableQueues: Record<string, TableResult[]> = {};
const eqCalls: { table: string; column: string; value: unknown }[] = [];
const insertCalls: { table: string; values: unknown }[] = [];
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

import { POST } from '@/app/api/mcp/oauth/authorize/route';
import { requireAuth } from '@/lib/api-auth';
import { getSpaceForUser } from '@/lib/space';

const mockRequireAuth = vi.mocked(requireAuth);
const mockGetSpaceForUser = vi.mocked(getSpaceForUser);

const SPACE = { id: 'space_caller', slug: 'jane', name: 'Jane', ownerId: 'u_caller' } as never;
const ALLOWED_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(tableQueues)) delete tableQueues[k];
  eqCalls.length = 0;
  insertCalls.length = 0;
  fromTables.length = 0;
  mockRequireAuth.mockResolvedValue({ userId: 'u_caller' });
  mockGetSpaceForUser.mockResolvedValue(SPACE);
});

function authReq(body: unknown) {
  return new NextRequest('http://localhost/api/mcp/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function validBody(extra: Record<string, unknown> = {}) {
  return {
    client_id: 'client_ok',
    redirect_uri: ALLOWED_REDIRECT,
    code_challenge: 'pkce-challenge',
    state: 'client-state',
    ...extra,
  };
}

describe('POST /api/mcp/oauth/authorize', () => {
  it('returns 401 before space or key lookup', async () => {
    mockRequireAuth.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));

    const res = await POST(authReq(validBody()));

    expect(res.status).toBe(401);
    expect(mockGetSpaceForUser).not.toHaveBeenCalled();
    expect(fromTables).toEqual([]);
  });

  it('returns 400 for missing client_id, redirect_uri, or code_challenge before DB', async () => {
    const missingClient = await POST(authReq({ redirect_uri: ALLOWED_REDIRECT, code_challenge: 'x' }));
    expect(missingClient.status).toBe(400);

    const missingRedirect = await POST(authReq({ client_id: 'c', code_challenge: 'x' }));
    expect(missingRedirect.status).toBe(400);

    const missingChallenge = await POST(authReq({ client_id: 'c', redirect_uri: ALLOWED_REDIRECT }));
    expect(missingChallenge.status).toBe(400);

    expect(fromTables).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('rejects a non-allowlisted redirect_uri and does not look up the key or mint a code', async () => {
    const res = await POST(
      authReq(validBody({ redirect_uri: 'https://evil.example/callback' })),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid redirect_uri' });
    expect(fromTables).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it('rejects an HTTP Claude callback outside development', async () => {
    const res = await POST(
      authReq(validBody({ redirect_uri: 'http://claude.ai/api/mcp/auth_callback' })),
    );

    expect(res.status).toBe(400);
    expect(insertCalls).toEqual([]);
  });

  it('rejects an expired MCP key and does not insert a code', async () => {
    seed('McpApiKey', {
      data: { spaceId: 'space_caller', expiresAt: '2020-01-01T00:00:00.000Z' },
    });

    const res = await POST(authReq(validBody()));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Invalid client_id');
    expect(body.error_description).toBe('key expired');
    expect(insertCalls).toEqual([]);
    expect(eqCalls.filter((c) => c.table === 'McpApiKey' && c.column === 'clientId').map((c) => c.value)).toEqual([
      'client_ok',
    ]);
  });

  it('rejects a client_id bound to another space', async () => {
    seed('McpApiKey', { data: { spaceId: 'space_victim', expiresAt: null } });

    const res = await POST(authReq(validBody()));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid client_id' });
    expect(insertCalls).toEqual([]);
  });

  it('inserts a space-scoped code and returns redirect_url with code + state', async () => {
    seed('McpApiKey', { data: { spaceId: 'space_caller', expiresAt: null } });
    seed('McpAuthCode', { data: null, error: null });

    const res = await POST(authReq(validBody()));

    expect(res.status).toBe(200);
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]?.table).toBe('McpAuthCode');
    const row = insertCalls[0]?.values as {
      code: string;
      clientId: string;
      spaceId: string;
      codeChallenge: string;
      codeChallengeMethod: string;
      redirectUri: string;
      stateHash: string | null;
      expiresAt: string;
    };
    expect(row).toMatchObject({
      clientId: 'client_ok',
      spaceId: 'space_caller',
      codeChallenge: 'pkce-challenge',
      codeChallengeMethod: 'S256',
      redirectUri: ALLOWED_REDIRECT,
    });
    expect(row.code).toMatch(/^[0-9a-f]{64}$/);
    expect(row.stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(row.expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(row.expiresAt)).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000 + 50);

    const body = await res.json();
    const redirect = new URL(body.redirect_url);
    expect(redirect.origin + redirect.pathname).toBe('https://claude.ai/api/mcp/auth_callback');
    expect(redirect.searchParams.get('code')).toBe(row.code);
    expect(redirect.searchParams.get('state')).toBe('client-state');
  });

  it('returns 500 when code insert fails and does not invent a redirect', async () => {
    seed('McpApiKey', { data: { spaceId: 'space_caller', expiresAt: null } });
    seed('McpAuthCode', { error: { message: 'unique violation' } });

    const res = await POST(authReq(validBody()));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Failed to generate code' });
    expect(body.redirect_url).toBeUndefined();
  });
});
