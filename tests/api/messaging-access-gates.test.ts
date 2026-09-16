/**
 * Brokerage messaging access gates — attachments, uploads, channel history,
 * and the Ably token mint.
 *
 * These routes are the only way a client reaches private message files or
 * live channel capabilities. A missed membership / key-prefix / MIME check
 * is a cross-brokerage leak. The data layer is mocked; these assert the
 * route gates themselves.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const ctx = {
  brokerage: { id: 'bk_1', name: 'Acme Realty' },
  membership: { id: 'mem_1', role: 'realtor_member', displayName: null },
  dbUserId: 'u_1',
};

const getBrokerMemberContext = vi.fn(async () => ctx as typeof ctx | null);

vi.mock('@/lib/permissions', () => ({
  getBrokerMemberContext: (...args: unknown[]) => getBrokerMemberContext(...(args as [])),
}));

const channelIdsForUser = vi.fn(async () => ['ch_1']);
const getMembership = vi.fn(async () => null as null | {
  channel: { id: string; brokerageId: string };
  memberId: string;
  lastReadMessageId: string | null;
});
const listMessages = vi.fn(async () => []);
const postMessage = vi.fn(async () => ({
  id: 'msg_1',
  channelId: 'ch_1',
  senderId: 'u_1',
  kind: 'text',
  body: 'hello',
  attachments: [],
  metadata: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  editedAt: null,
}));
const channelReadState = vi.fn(async () => []);
const serializeMessage = vi.fn((m: Record<string, unknown>) => m);

vi.mock('@/lib/messaging', () => ({
  channelIdsForUser: (...args: unknown[]) => channelIdsForUser(...(args as [])),
  getMembership: (...args: unknown[]) => getMembership(...(args as [])),
  listMessages: (...args: unknown[]) => listMessages(...(args as [])),
  postMessage: (...args: unknown[]) => postMessage(...(args as [])),
  channelReadState: (...args: unknown[]) => channelReadState(...(args as [])),
  serializeMessage: (...args: unknown[]) => serializeMessage(...(args as [])),
}));

const checkRateLimit = vi.fn(async () => ({ allowed: true }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (...args: unknown[]) => checkRateLimit(...(args as [])),
}));

const getSignedDownloadUrl = vi.fn(async () => 'https://signed.example/file');
const uploadObject = vi.fn(async () => undefined);

vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage')>();
  return {
    ...actual,
    getSignedDownloadUrl: (...args: unknown[]) => getSignedDownloadUrl(...(args as [])),
    uploadObject: (...args: unknown[]) => uploadObject(...(args as [])),
  };
});

const createMessagingTokenRequest = vi.fn(async () => ({
  keyName: 'key',
  clientId: 'u_1',
  capability: '{"*":["subscribe"]}',
  timestamp: 1,
  nonce: 'n',
  mac: 'm',
}));

vi.mock('@/lib/realtime/ably', () => ({
  createMessagingTokenRequest: (...args: unknown[]) =>
    createMessagingTokenRequest(...(args as [])),
}));

const channelMessage = {
  eqCalls: [] as Array<{ column: string; value: unknown }>,
  inCalls: [] as Array<{ column: string; value: unknown }>,
  isCalls: [] as Array<{ column: string; value: unknown }>,
  containsCalls: [] as Array<{ column: string; value: unknown }>,
  result: { data: [] as Array<{ id: string }> },
};
const fromMock = vi.fn((table: string) => {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'order', 'limit']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.eq = vi.fn((column: string, value: unknown) => {
    if (table === 'ChannelMessage') channelMessage.eqCalls.push({ column, value });
    return chain;
  });
  chain.in = vi.fn((column: string, value: unknown) => {
    if (table === 'ChannelMessage') channelMessage.inCalls.push({ column, value });
    return chain;
  });
  chain.is = vi.fn((column: string, value: unknown) => {
    if (table === 'ChannelMessage') channelMessage.isCalls.push({ column, value });
    return chain;
  });
  chain.contains = vi.fn((column: string, value: unknown) => {
    if (table === 'ChannelMessage') channelMessage.containsCalls.push({ column, value });
    return chain;
  });
  (chain as { then: unknown }).then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve(channelMessage.result).then(resolve);
  return chain;
});

vi.mock('@/lib/supabase', () => ({
  supabase: { from: (...args: unknown[]) => fromMock(...(args as [string])) },
}));

import { GET as getAttachment } from '@/app/api/messages/attachment/route';
import { POST as uploadAttachment } from '@/app/api/messages/upload/route';
import { GET as getToken } from '@/app/api/messages/token/route';
import { GET as getChannelMessages, POST as postChannelMessages } from '@/app/api/messages/channels/[id]/messages/route';

const OWN_KEY = 'message-attachments/bk_1/abc-contract.pdf';
const OTHER_KEY = 'message-attachments/bk_other/secret.pdf';

function attachmentReq(key: string | null) {
  const url = key === null
    ? 'http://localhost/api/messages/attachment'
    : `http://localhost/api/messages/attachment?key=${encodeURIComponent(key)}`;
  return new Request(url);
}

function uploadReq(file?: File) {
  const form = new FormData();
  if (file) form.append('file', file);
  return new NextRequest('http://localhost/api/messages/upload', {
    method: 'POST',
    body: form,
  });
}

function channelParams(id = 'ch_1') {
  return { params: Promise.resolve({ id }) };
}

function jsonChannelReq(body: unknown, extraHeaders?: Record<string, string>) {
  return new Request('http://localhost/api/messages/channels/ch_1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  ctx.membership.role = 'realtor_member';
  getBrokerMemberContext.mockResolvedValue(ctx);
  channelIdsForUser.mockResolvedValue(['ch_1']);
  getMembership.mockResolvedValue({
    channel: { id: 'ch_1', brokerageId: 'bk_1' },
    memberId: 'mem_1',
    lastReadMessageId: null,
  });
  listMessages.mockResolvedValue([]);
  channelReadState.mockResolvedValue([]);
  checkRateLimit.mockResolvedValue({ allowed: true });
  getSignedDownloadUrl.mockResolvedValue('https://signed.example/file');
  uploadObject.mockResolvedValue(undefined);
  createMessagingTokenRequest.mockResolvedValue({
    keyName: 'key',
    clientId: 'u_1',
    capability: '{"*":["subscribe"]}',
    timestamp: 1,
    nonce: 'n',
    mac: 'm',
  });
  channelMessage.eqCalls.length = 0;
  channelMessage.inCalls.length = 0;
  channelMessage.isCalls.length = 0;
  channelMessage.containsCalls.length = 0;
  channelMessage.result = { data: [] };
  fromMock.mockClear();
});

describe('GET /api/messages/attachment', () => {
  it('403s a non-member before any channel or storage lookup', async () => {
    getBrokerMemberContext.mockResolvedValueOnce(null);

    const res = await getAttachment(attachmentReq(OWN_KEY));

    expect(res.status).toBe(403);
    expect(channelIdsForUser).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('404s a missing key without querying ChannelMessage or signing a URL', async () => {
    const res = await getAttachment(attachmentReq(null));

    expect(res.status).toBe(404);
    expect(channelIdsForUser).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('404s a key from another brokerage prefix before ChannelMessage lookup', async () => {
    const res = await getAttachment(attachmentReq(OTHER_KEY));

    expect(res.status).toBe(404);
    expect(channelIdsForUser).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('404s a key that is not under message-attachments/', async () => {
    const res = await getAttachment(attachmentReq('contact-documents/bk_1/secret.pdf'));

    expect(res.status).toBe(404);
    expect(fromMock).not.toHaveBeenCalled();
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('404s when the caller belongs to no channels', async () => {
    channelIdsForUser.mockResolvedValueOnce([]);

    const res = await getAttachment(attachmentReq(OWN_KEY));

    expect(res.status).toBe(404);
    expect(channelIdsForUser).toHaveBeenCalledWith('bk_1', 'u_1');
    expect(fromMock).not.toHaveBeenCalled();
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('404s when no visible undeleted message references the key', async () => {
    channelMessage.result = { data: [] };

    const res = await getAttachment(attachmentReq(OWN_KEY));

    expect(res.status).toBe(404);
    expect(fromMock).toHaveBeenCalledWith('ChannelMessage');
    expect(channelMessage.eqCalls).toContainEqual({ column: 'brokerageId', value: 'bk_1' });
    expect(channelMessage.inCalls).toContainEqual({ column: 'channelId', value: ['ch_1'] });
    expect(channelMessage.isCalls).toContainEqual({ column: 'deletedAt', value: null });
    expect(channelMessage.containsCalls).toContainEqual({
      column: 'attachments',
      value: [{ fileId: OWN_KEY }],
    });
    expect(getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it('redirects to a signed URL when a visible message references the key', async () => {
    channelMessage.result = { data: [{ id: 'msg_1' }] };

    const res = await getAttachment(attachmentReq(OWN_KEY));

    expect([302, 307]).toContain(res.status);
    expect(res.headers.get('location')).toBe('https://signed.example/file');
    expect(getSignedDownloadUrl).toHaveBeenCalledWith(OWN_KEY);
    expect(channelMessage.eqCalls).toContainEqual({ column: 'brokerageId', value: 'bk_1' });
  });
});

describe('POST /api/messages/upload', () => {
  it('403s a non-member before rate-limit or storage', async () => {
    getBrokerMemberContext.mockResolvedValueOnce(null);

    const res = await uploadAttachment(
      uploadReq(new File([new Uint8Array([1, 2, 3])], 'a.pdf', { type: 'application/pdf' })),
    );

    expect(res.status).toBe(403);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('429s after membership when the per-user upload budget is exhausted', async () => {
    checkRateLimit.mockResolvedValueOnce({ allowed: false });

    const res = await uploadAttachment(
      uploadReq(new File([new Uint8Array([1, 2, 3])], 'a.pdf', { type: 'application/pdf' })),
    );

    expect(res.status).toBe(429);
    expect(checkRateLimit).toHaveBeenCalledWith('msg-upload:u_1', 20, 60);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('400s invalid form data before storage', async () => {
    const res = await uploadAttachment(
      new NextRequest('http://localhost/api/messages/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file: 'nope' }),
      }),
    );

    expect(res.status).toBe(400);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('400s a missing file before storage', async () => {
    const res = await uploadAttachment(uploadReq());

    expect(res.status).toBe(400);
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('400s an unsupported MIME type before storage', async () => {
    const res = await uploadAttachment(
      uploadReq(new File([new Uint8Array([1, 2, 3])], 'payload.svg', { type: 'image/svg+xml' })),
    );

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Unsupported file type' });
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('400s a file over 15MB before storage', async () => {
    const res = await uploadAttachment(
      uploadReq(
        new File([new Uint8Array(15 * 1024 * 1024 + 1)], 'huge.pdf', { type: 'application/pdf' }),
      ),
    );

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'File must be under 15MB' });
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('stores a private object under the caller brokerage prefix', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'My Contract (v2).pdf', {
      type: 'application/pdf',
    });

    const res = await uploadAttachment(uploadReq(file));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(uploadObject).toHaveBeenCalledOnce();
    const uploaded = uploadObject.mock.calls[0][0] as {
      key: string;
      isPublic: boolean;
      contentType: string;
      contentDisposition: string;
    };
    expect(uploaded.key.startsWith('message-attachments/bk_1/')).toBe(true);
    expect(uploaded.key.endsWith('-My_Contract_v2_.pdf')).toBe(true);
    expect(uploaded.key).not.toMatch(/\.\.\//);
    expect(uploaded.isPublic).toBe(false);
    expect(uploaded.contentType).toBe('application/pdf');
    expect(uploaded.contentDisposition).toBe('attachment; filename="My_Contract_v2_.pdf"');
    expect(body).toEqual({
      fileId: uploaded.key,
      name: 'My Contract (v2).pdf',
      size: 3,
      contentType: 'application/pdf',
    });
  });

  it('500s a storage failure without inventing a fileId', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    uploadObject.mockRejectedValueOnce(new Error('s3 down'));

    const res = await uploadAttachment(
      uploadReq(new File([new Uint8Array([1, 2, 3])], 'a.pdf', { type: 'application/pdf' })),
    );
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Upload failed' });
    expect(body.fileId).toBeUndefined();
    errorSpy.mockRestore();
  });
});

describe('GET /api/messages/token', () => {
  it('403s a non-member and does not mint a token', async () => {
    getBrokerMemberContext.mockResolvedValueOnce(null);

    const res = await getToken();

    expect(res.status).toBe(403);
    expect(channelIdsForUser).not.toHaveBeenCalled();
    expect(createMessagingTokenRequest).not.toHaveBeenCalled();
  });

  it('mints a token scoped to the caller brokerage and current channels', async () => {
    channelIdsForUser.mockResolvedValueOnce(['ch_1', 'ch_dm']);

    const res = await getToken();

    expect(res.status).toBe(200);
    expect(channelIdsForUser).toHaveBeenCalledWith('bk_1', 'u_1');
    expect(createMessagingTokenRequest).toHaveBeenCalledWith('u_1', 'bk_1', ['ch_1', 'ch_dm']);
  });

  it('503s when realtime is not configured', async () => {
    createMessagingTokenRequest.mockResolvedValueOnce(null);

    const res = await getToken();

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: 'realtime-unavailable' });
  });
});

describe('GET/POST /api/messages/channels/[id]/messages', () => {
  it('GET 403s a non-member before membership lookup', async () => {
    getBrokerMemberContext.mockResolvedValueOnce(null);

    const res = await getChannelMessages(
      new Request('http://localhost/api/messages/channels/ch_1/messages'),
      channelParams(),
    );

    expect(res.status).toBe(403);
    expect(getMembership).not.toHaveBeenCalled();
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('GET 404s a channel the caller does not belong to', async () => {
    getMembership.mockResolvedValueOnce(null);

    const res = await getChannelMessages(
      new Request('http://localhost/api/messages/channels/ch_secret/messages'),
      channelParams('ch_secret'),
    );

    expect(res.status).toBe(404);
    expect(getMembership).toHaveBeenCalledWith('bk_1', 'ch_secret', 'u_1');
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('GET lists history using the membership channel brokerage, not a client id', async () => {
    getMembership.mockResolvedValueOnce({
      channel: { id: 'ch_1', brokerageId: 'bk_1' },
      memberId: 'mem_1',
      lastReadMessageId: null,
    });
    listMessages.mockResolvedValueOnce([
      {
        id: 'msg_1',
        channelId: 'ch_1',
        senderId: 'u_2',
        kind: 'text',
        body: 'hi',
        attachments: [],
        metadata: {},
        createdAt: '2026-01-01T00:00:00.000Z',
        editedAt: null,
      },
    ] as never);
    channelReadState.mockResolvedValueOnce([{ userId: 'u_1', lastReadAt: null, lastReadMessageId: null }]);

    const res = await getChannelMessages(
      new Request('http://localhost/api/messages/channels/ch_1/messages?before=2026-01-02T00:00:00.000Z'),
      channelParams(),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(listMessages).toHaveBeenCalledWith('bk_1', 'ch_1', {
      before: '2026-01-02T00:00:00.000Z',
    });
    expect(body.reads).toEqual([{ userId: 'u_1', lastReadAt: null, lastReadMessageId: null }]);
    expect(body.messages).toHaveLength(1);
  });

  it('POST 404s a foreign channel and does not persist', async () => {
    getMembership.mockResolvedValueOnce(null);

    const res = await postChannelMessages(jsonChannelReq({ body: 'hello' }), channelParams('ch_secret'));

    expect(res.status).toBe(404);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('POST 413s an oversized body before persist', async () => {
    const res = await postChannelMessages(
      jsonChannelReq({ body: 'hello' }, { 'content-length': String(65 * 1024) }),
      channelParams(),
    );

    expect(res.status).toBe(413);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('POST 400s an empty text message', async () => {
    const res = await postChannelMessages(jsonChannelReq({ body: '   ' }), channelParams());

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Message is empty' });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('POST coerces a non-sendable kind to text and caps attachments at 10', async () => {
    const attachments = Array.from({ length: 12 }, (_, i) => ({
      fileId: `message-attachments/bk_1/f${i}`,
      name: `f${i}.pdf`,
      size: 1,
      contentType: 'application/pdf',
    }));

    const res = await postChannelMessages(
      jsonChannelReq({ body: 'see files', kind: 'system', attachments }),
      channelParams(),
    );

    expect(res.status).toBe(201);
    expect(postMessage).toHaveBeenCalledOnce();
    const [, senderId, payload] = postMessage.mock.calls[0] as [
      { id: string; brokerageId: string },
      string,
      { body: string; kind: string; attachments: unknown[] },
    ];
    expect(senderId).toBe('u_1');
    expect(payload.kind).toBe('text');
    expect(payload.body).toBe('see files');
    expect(payload.attachments).toHaveLength(10);
  });
});
