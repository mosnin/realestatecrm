/**
 * Public MCP OAuth token exchange — credential-compromise class gates.
 *
 * POST /api/mcp/oauth/token is unauthenticated. A successful grant mints a
 * 1-hour JWT scoped to a spaceId. These tests lock the order of operations
 * that keep a stolen/guessed code or secret from becoming a CRM token:
 *   - IP rate-limit before any DB or crypto work
 *   - authorization_code requires code + PKCE verifier
 *   - unknown / expired / PKCE / redirect / state failures never issue a JWT
 *     and burn the code (single-use)
 *   - happy-path JWT `spaceId` is the auth-code's space, not a caller-supplied one
 *   - client_credentials compares the hashed secret and rejects expired keys
 *   - missing MCP_JWT_SECRET fails closed (500, no token)
 */
import { createHash } from 'crypto';
import { jwtVerify } from 'jose';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const JWT_SECRET = 'test-mcp-jwt-secret-not-for-prod';

vi.hoisted(() => {
  process.env.MCP_JWT_SECRET = 'test-mcp-jwt-secret-not-for-prod';
});

const { checkRateLimitMock, getClientIpMock } = vi.hoisted(() => ({
  checkRateLimitMock: vi.fn(async () => ({ allowed: true })),
  getClientIpMock: vi.fn(() => '198.51.100.20'),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  getClientIp: getClientIpMock,
}));

type Terminal = { data?: unknown; error?: unknown };
const queues: Record<string, Terminal[]> = {};
const deleteCalls: Array<{ table: string }> = [];
const fromCalls: string[] = [];

function queueFor(table: string) {
  if (!queues[table]) queues[table] = [];
  return queues[table];
}

vi.mock('@/lib/supabase', () => {
  function makeChain(table: string): Record<string, unknown> {
    fromCalls.push(table);
    const q = queueFor(table);
    const terminal = q.shift() ?? { data: null, error: null };
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.update = vi.fn(() => chain);
    chain.delete = vi.fn(() => {
      deleteCalls.push({ table });
      return chain;
    });
    chain.maybeSingle = vi.fn(() => Promise.resolve(terminal));
    chain.single = vi.fn(() => Promise.resolve(terminal));
    chain.then = (resolve: (v: Terminal) => unknown) => Promise.resolve(terminal).then(resolve);
    return chain;
  }
  return { supabase: { from: vi.fn((table: string) => makeChain(table)) } };
});

import { POST } from '@/app/api/mcp/oauth/token/route';

const VERIFIER = 'pkce-verifier-abcdefghijklmnopqrstuvwxyz';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const STATE = 'client-state-xyz';
const STATE_NONCE = 'server-nonce-abc';
const STATE_HASH = createHash('sha256').update(`${STATE_NONCE}:${STATE}`).digest('hex');
const CLIENT_SECRET = 'mcp-client-secret';
const CLIENT_SECRET_HASH = createHash('sha256').update(CLIENT_SECRET).digest('hex');

function formReq(params: Record<string, string>, headers?: Record<string, string>) {
  return new NextRequest('http://localhost/api/mcp/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(params).toString(),
  });
}

function authCodeRow(overrides: Record<string, unknown> = {}) {
  return {
    code: 'auth_code_1',
    clientId: 'mcp_client_1',
    spaceId: 'space_owner',
    codeChallenge: CHALLENGE,
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    stateHash: STATE_HASH,
    stateNonce: STATE_NONCE,
    ...overrides,
  };
}

async function jwtSpace(token: string): Promise<string | undefined> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(JWT_SECRET));
  return typeof payload.spaceId === 'string' ? payload.spaceId : undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(queues)) delete queues[k];
  deleteCalls.length = 0;
  fromCalls.length = 0;
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  getClientIpMock.mockReturnValue('198.51.100.20');
  process.env.MCP_JWT_SECRET = JWT_SECRET;
});

afterEach(() => {
  process.env.MCP_JWT_SECRET = JWT_SECRET;
});

describe('POST /api/mcp/oauth/token — shared gates', () => {
  it('rate-limits by client IP before looking up codes or keys', async () => {
    checkRateLimitMock.mockResolvedValueOnce({ allowed: false });

    const res = await POST(
      formReq({ grant_type: 'authorization_code', code: 'auth_code_1', code_verifier: VERIFIER }),
    );
    expect(res.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith('mcp:oauth:198.51.100.20', 30, 60);
    expect(fromCalls).toEqual([]);
  });

  it('rejects an unsupported grant_type without issuing a token', async () => {
    const res = await POST(formReq({ grant_type: 'password', username: 'x', password: 'y' }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('unsupported_grant_type');
    expect(fromCalls).toEqual([]);
  });
});

describe('POST /api/mcp/oauth/token — authorization_code + PKCE', () => {
  it('requires a code before any McpAuthCode lookup', async () => {
    const res = await POST(formReq({ grant_type: 'authorization_code', code_verifier: VERIFIER }));
    expect(res.status).toBe(400);
    expect(fromCalls).toEqual([]);
  });

  it('requires a PKCE verifier before any McpAuthCode lookup', async () => {
    const res = await POST(formReq({ grant_type: 'authorization_code', code: 'auth_code_1' }));
    expect(res.status).toBe(400);
    expect(fromCalls).toEqual([]);
  });

  it('returns invalid_grant for an unknown code and does not mint a JWT', async () => {
    queueFor('McpAuthCode').push({ data: null, error: null });

    const res = await POST(
      formReq({ grant_type: 'authorization_code', code: 'auth_code_1', code_verifier: VERIFIER }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('invalid_grant');
    expect(body).not.toHaveProperty('access_token');
    expect(deleteCalls).toEqual([]);
  });

  it('burns an expired code and does not mint a JWT', async () => {
    queueFor('McpAuthCode').push({
      data: authCodeRow({ expiresAt: new Date(Date.now() - 1_000).toISOString() }),
      error: null,
    });

    const res = await POST(
      formReq({
        grant_type: 'authorization_code',
        code: 'auth_code_1',
        code_verifier: VERIFIER,
        state: STATE,
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('invalid_grant');
    expect(deleteCalls).toEqual([{ table: 'McpAuthCode' }]);
  });

  it('burns the code on PKCE mismatch and does not mint a JWT', async () => {
    queueFor('McpAuthCode').push({ data: authCodeRow(), error: null });

    const res = await POST(
      formReq({
        grant_type: 'authorization_code',
        code: 'auth_code_1',
        code_verifier: 'wrong-verifier',
        state: STATE,
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe('invalid_grant');
    expect(deleteCalls).toEqual([{ table: 'McpAuthCode' }]);
  });

  it('burns the code on redirect_uri mismatch', async () => {
    queueFor('McpAuthCode').push({ data: authCodeRow(), error: null });

    const res = await POST(
      formReq({
        grant_type: 'authorization_code',
        code: 'auth_code_1',
        code_verifier: VERIFIER,
        redirect_uri: 'https://evil.example/callback',
        state: STATE,
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json() as { error_description?: string }).error_description).toMatch(
      /redirect_uri/i,
    );
    expect(deleteCalls).toEqual([{ table: 'McpAuthCode' }]);
  });

  it('burns the code when state is required but missing', async () => {
    queueFor('McpAuthCode').push({ data: authCodeRow(), error: null });

    const res = await POST(
      formReq({
        grant_type: 'authorization_code',
        code: 'auth_code_1',
        code_verifier: VERIFIER,
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json() as { error_description?: string }).error_description).toMatch(/state/i);
    expect(deleteCalls).toEqual([{ table: 'McpAuthCode' }]);
  });

  it('issues a JWT scoped to the auth-code space and deletes the code (single-use)', async () => {
    queueFor('McpAuthCode').push({
      data: authCodeRow({ spaceId: 'space_owner', clientId: 'mcp_client_1' }),
      error: null,
    });

    const res = await POST(
      formReq({
        grant_type: 'authorization_code',
        code: 'auth_code_1',
        code_verifier: VERIFIER,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        state: STATE,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; token_type: string; expires_in: number };
    expect(body.token_type).toBe('bearer');
    expect(body.expires_in).toBe(3600);
    expect(await jwtSpace(body.access_token)).toBe('space_owner');
    expect(deleteCalls).toEqual([{ table: 'McpAuthCode' }]);
  });

  it('fails closed with 500 when MCP_JWT_SECRET is missing (code still burned)', async () => {
    delete process.env.MCP_JWT_SECRET;
    queueFor('McpAuthCode').push({ data: authCodeRow(), error: null });

    const res = await POST(
      formReq({
        grant_type: 'authorization_code',
        code: 'auth_code_1',
        code_verifier: VERIFIER,
        state: STATE,
      }),
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; access_token?: string };
    expect(body.error).toMatch(/MCP not configured/i);
    expect(body.access_token).toBeUndefined();
    expect(deleteCalls).toEqual([{ table: 'McpAuthCode' }]);
  });
});

describe('POST /api/mcp/oauth/token — client_credentials', () => {
  it('requires client_id and client_secret before looking up McpApiKey', async () => {
    const res = await POST(formReq({ grant_type: 'client_credentials', client_id: 'mcp_client_1' }));
    expect(res.status).toBe(400);
    expect(fromCalls).toEqual([]);
  });

  it('returns 401 for a wrong secret and does not mint a JWT', async () => {
    queueFor('McpApiKey').push({
      data: { spaceId: 'space_owner', clientSecretHash: CLIENT_SECRET_HASH, expiresAt: null },
      error: null,
    });

    const res = await POST(
      formReq({
        grant_type: 'client_credentials',
        client_id: 'mcp_client_1',
        client_secret: 'wrong-secret',
      }),
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string; access_token?: string };
    expect(body.error).toBe('invalid_client');
    expect(body.access_token).toBeUndefined();
  });

  it('returns 401 for an expired key even when the secret matches', async () => {
    queueFor('McpApiKey').push({
      data: {
        spaceId: 'space_owner',
        clientSecretHash: CLIENT_SECRET_HASH,
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      },
      error: null,
    });

    const res = await POST(
      formReq({
        grant_type: 'client_credentials',
        client_id: 'mcp_client_1',
        client_secret: CLIENT_SECRET,
      }),
    );
    expect(res.status).toBe(401);
    expect((await res.json() as { error_description?: string }).error_description).toMatch(/expired/i);
  });

  it('accepts Basic auth credentials and issues a JWT for the key space only', async () => {
    queueFor('McpApiKey').push({
      data: { spaceId: 'space_owner', clientSecretHash: CLIENT_SECRET_HASH, expiresAt: null },
      error: null,
    });
    const basic = Buffer.from(`mcp_client_1:${CLIENT_SECRET}`).toString('base64');

    const res = await POST(
      formReq({ grant_type: 'client_credentials' }, { authorization: `Basic ${basic}` }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string };
    expect(await jwtSpace(body.access_token)).toBe('space_owner');
  });
});
