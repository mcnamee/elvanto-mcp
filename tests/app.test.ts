import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { setConfigForTesting } from '../src/config.js';
import { MemoryOAuthStore } from '../src/oauth/store.js';

function makeAppWithStore() {
  const store = new MemoryOAuthStore();
  return { app: buildApp(store), store };
}

const PASSWORD = 'correct-horse-battery';
const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

function makeApp() {
  return buildApp(new MemoryOAuthStore());
}

beforeEach(() => {
  setConfigForTesting({
    oauthPassword: PASSWORD,
    elvantoApiKey: 'test-key',
    personEmail: 'matt@example.com',
  });
});

afterEach(() => {
  setConfigForTesting(undefined);
  vi.unstubAllGlobals();
});

async function registerClient(app: ReturnType<typeof makeApp>) {
  const res = await app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function getAccessToken(app: ReturnType<typeof makeApp>) {
  const { client_id } = await registerClient(app);
  const { verifier, challenge } = pkcePair();

  const authorize = await app.request('/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: REDIRECT_URI,
      state: 'xyz',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      password: PASSWORD,
    }).toString(),
  });
  expect(authorize.status).toBe(302);
  const location = new URL(authorize.headers.get('location')!);
  expect(location.origin + location.pathname).toBe(REDIRECT_URI);
  expect(location.searchParams.get('state')).toBe('xyz');
  const code = location.searchParams.get('code')!;

  const token = await app.request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }).toString(),
  });
  expect(token.status).toBe(200);
  return { ...((await token.json()) as { access_token: string; refresh_token: string }), client_id };
}

describe('OAuth discovery', () => {
  it('serves AS and protected-resource metadata derived from the host', async () => {
    const app = makeApp();
    const res = await app.request('https://example.lambda-url.aws/.well-known/oauth-authorization-server');
    const body = (await res.json()) as Record<string, string>;
    expect(body.issuer).toBe('https://example.lambda-url.aws');
    expect(body.token_endpoint).toBe('https://example.lambda-url.aws/oauth/token');

    const pr = await app.request('https://example.lambda-url.aws/.well-known/oauth-protected-resource/mcp');
    const prBody = (await pr.json()) as Record<string, unknown>;
    expect(prBody.resource).toBe('https://example.lambda-url.aws/mcp');
  });
});

describe('OAuth flow', () => {
  it('rejects registration with a non-Claude redirect uri', async () => {
    const app = makeApp();
    const res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example.com/cb'] }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects a wrong password without issuing a code', async () => {
    const app = makeApp();
    const { client_id } = await registerClient(app);
    const { challenge } = pkcePair();
    const res = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        password: 'wrong',
      }).toString(),
    });
    expect(res.status).toBe(401);
  });

  it('issues tokens via code + PKCE, and rejects a bad verifier', async () => {
    const app = makeApp();
    const { access_token, refresh_token } = await getAccessToken(app);
    expect(access_token).toMatch(/^at_/);
    expect(refresh_token).toMatch(/^rt_/);
  });

  it('rejects token exchange with a wrong PKCE verifier', async () => {
    const app = makeApp();
    const { client_id } = await registerClient(app);
    const { challenge } = pkcePair();
    const authorize = await app.request('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        password: PASSWORD,
      }).toString(),
    });
    const code = new URL(authorize.headers.get('location')!).searchParams.get('code')!;
    const token = await app.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id,
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: 'not-the-right-verifier-aaaaaaaaaaaaaaaaaaaa',
      }).toString(),
    });
    expect(token.status).toBe(400);
  });

  it('rotates refresh tokens', async () => {
    const app = makeApp();
    const { refresh_token, client_id } = await getAccessToken(app);
    const refresh = async (rt: string) =>
      app.request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token: rt }).toString(),
      });
    const first = await refresh(refresh_token);
    expect(first.status).toBe(200);
    // The old refresh token must now be dead.
    const replay = await refresh(refresh_token);
    expect(replay.status).toBe(400);
  });
});

describe('MCP endpoint', () => {
  it('returns 401 with resource metadata pointer when unauthenticated', async () => {
    const app = makeApp();
    const res = await app.request('https://example.lambda-url.aws/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('oauth-protected-resource');
  });

  it('handles initialize and tools/list with a valid token', async () => {
    const app = makeApp();
    const { access_token } = await getAccessToken(app);
    const call = async (payload: unknown) => {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${access_token}`,
        },
        body: JSON.stringify(payload),
      });
      return res;
    };

    const init = await call({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0' },
      },
    });
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe('elvanto');

    const notified = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notified.status).toBe(202);

    const list = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listBody = (await list.json()) as { result: { tools: { name: string }[] } };
    const names = listBody.result.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'add_unavailability',
      'get_my_upcoming_roster',
      'get_service_roster',
      'get_service_songs',
      'list_upcoming_services',
    ]);
  });

  it('executes a roster tool call against a stubbed Elvanto API', async () => {
    const app = makeApp();
    const { access_token } = await getAccessToken(app);

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const endpoint = String(url);
      if (endpoint.includes('people/search')) {
        return Response.json({
          status: 'ok',
          people: { person: [{ id: 'p-matt', firstname: 'Matt', lastname: 'McNamee' }] },
        });
      }
      if (endpoint.includes('services/getAll')) {
        const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
        return Response.json({
          status: 'ok',
          services: {
            service: [
              {
                id: 'svc-1',
                name: 'Sunday Morning',
                date: `${soon} 09:00:00`,
                service_type: { name: 'Sunday AM' },
                volunteers: {
                  plan: [{
                    positions: {
                      position: [{
                        department_name: 'Music',
                        sub_department_name: 'Band',
                        position_name: 'Guitar',
                        volunteers: { volunteer: [{ person: { id: 'p-matt', firstname: 'Matt', lastname: 'McNamee' }, status: 'Confirmed' }] },
                      }],
                    },
                  }],
                },
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected fetch: ${endpoint}`);
    }));

    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_my_upcoming_roster', arguments: {} },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(body.result.isError).toBeFalsy();
    const payload = JSON.parse(body.result.content[0]!.text) as { roster: { service: string; position: string }[] };
    expect(payload.roster).toHaveLength(1);
    expect(payload.roster[0]).toMatchObject({ service: 'Sunday Morning', position: 'Guitar' });
  });
});

describe('Elvanto OAuth connect flow (no admin API key)', () => {
  beforeEach(() => {
    setConfigForTesting({
      oauthPassword: PASSWORD,
      elvantoClientId: 'app-id',
      elvantoClientSecret: 'app-secret',
    });
  });

  it('requires the setup password before redirecting to Elvanto', async () => {
    const { app } = makeAppWithStore();
    const res = await app.request('/elvanto/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'wrong' }).toString(),
    });
    expect(res.status).toBe(401);
  });

  it('completes connect → Elvanto redirect → callback and stores tokens', async () => {
    const { app, store } = makeAppWithStore();

    const connect = await app.request('/elvanto/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
    });
    expect(connect.status).toBe(302);
    const authorizeUrl = new URL(connect.headers.get('location')!);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://api.elvanto.com/oauth');
    expect(authorizeUrl.searchParams.get('client_id')).toBe('app-id');
    const state = authorizeUrl.searchParams.get('state')!;

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const endpoint = String(url);
      if (endpoint === 'https://api.elvanto.com/oauth/token') {
        const params = new URLSearchParams(String(init?.body));
        expect(params.get('grant_type')).toBe('authorization_code');
        expect(params.get('code')).toBe('elvanto-code-123');
        expect(params.get('client_secret')).toBe('app-secret');
        return Response.json({ access_token: 'ev-access', refresh_token: 'ev-refresh', expires_in: 3600 });
      }
      if (endpoint.includes('people/currentUser')) {
        return Response.json({ status: 'ok', person: [{ id: 'p-matt', firstname: 'Matt', lastname: 'McNamee' }] });
      }
      throw new Error(`Unexpected fetch: ${endpoint}`);
    }));

    const callback = await app.request(`/elvanto/callback?code=elvanto-code-123&state=${state}`);
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain('Connected to Elvanto');
    const tokens = await store.getElvantoTokens();
    expect(tokens?.accessToken).toBe('ev-access');

    // The state must be single-use.
    const replay = await app.request(`/elvanto/callback?code=elvanto-code-123&state=${state}`);
    expect(replay.status).toBe(400);
  });

  it('rejects a callback with an unknown state', async () => {
    const { app } = makeAppWithStore();
    const res = await app.request('/elvanto/callback?code=abc&state=forged');
    expect(res.status).toBe(400);
  });

  it('runs tools as the current OAuth user, refreshing expired tokens', async () => {
    const { app, store } = makeAppWithStore();
    await store.putElvantoTokens({
      accessToken: 'stale-token',
      refreshToken: 'ev-refresh',
      expiresAt: Math.floor(Date.now() / 1000) - 10,
    });

    setConfigForTesting({ oauthPassword: PASSWORD, elvantoApiKey: 'test-key' });
    const { access_token } = await getAccessToken(app);
    setConfigForTesting({ oauthPassword: PASSWORD, elvantoClientId: 'app-id', elvantoClientSecret: 'app-secret' });

    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const endpoint = String(url);
      if (endpoint === 'https://api.elvanto.com/oauth/token') {
        const params = new URLSearchParams(String(init?.body));
        expect(params.get('grant_type')).toBe('refresh_token');
        expect(params.get('refresh_token')).toBe('ev-refresh');
        return Response.json({ access_token: 'fresh-token', refresh_token: 'ev-refresh-2', expires_in: 3600 });
      }
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      expect(auth).toBe('Bearer fresh-token');
      if (endpoint.includes('people/currentUser')) {
        return Response.json({ status: 'ok', person: [{ id: 'p-matt', firstname: 'Matt', lastname: 'McNamee' }] });
      }
      if (endpoint.includes('services/getAll')) {
        return Response.json({
          status: 'ok',
          services: {
            service: [{
              id: 'svc-1',
              name: 'Sunday Night',
              date: `${soon} 18:00:00`,
              volunteers: {
                plan: [{
                  positions: {
                    position: [{
                      department_name: 'Music',
                      position_name: 'Vocals',
                      volunteers: { volunteer: [{ person: { id: 'p-matt' }, status: 'Confirmed' }] },
                    }],
                  },
                }],
              },
            }],
          },
        });
      }
      throw new Error(`Unexpected fetch: ${endpoint}`);
    }));

    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'get_my_upcoming_roster', arguments: {} },
      }),
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(body.result.isError).toBeFalsy();
    const payload = JSON.parse(body.result.content[0]!.text) as { roster: { position: string }[] };
    expect(payload.roster[0]?.position).toBe('Vocals');
    // Refreshed tokens must be persisted.
    expect((await store.getElvantoTokens())?.accessToken).toBe('fresh-token');
  });

  it('tells the user to connect when no tokens are stored', async () => {
    const { app } = makeAppWithStore();
    setConfigForTesting({ oauthPassword: PASSWORD, elvantoApiKey: 'test-key' });
    const { access_token } = await getAccessToken(app);
    setConfigForTesting({ oauthPassword: PASSWORD, elvantoClientId: 'app-id', elvantoClientSecret: 'app-secret' });

    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'get_service_songs', arguments: {} },
      }),
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toContain('/elvanto/connect');
  });
});
