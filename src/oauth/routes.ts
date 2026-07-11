import { Hono } from 'hono';
import type { Context } from 'hono';
import { loadConfig } from '../config.js';
import { randomToken, safeEqual, sha256, verifyPkce } from './crypto.js';
import { messagePage, passwordPage } from './pages.js';
import { MAX_AUTH_FAILURES_PER_HOUR, TTL, type OAuthStore } from './store.js';

/**
 * Minimal single-user OAuth 2.1 authorization server, just enough for the
 * Claude custom-connector flow: RFC 8414 metadata, RFC 9728 protected
 * resource metadata, RFC 7591 dynamic client registration, authorization
 * code + PKCE (S256 required), and refresh tokens with rotation.
 *
 * Consent is guarded by a single setup password stored in SSM: only someone
 * who knows it can mint tokens that reach your Elvanto data.
 */

const DEFAULT_ALLOWED_REDIRECT_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com'];

export function allowedRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const extra = (process.env.ALLOWED_REDIRECT_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const hosts = [...DEFAULT_ALLOWED_REDIRECT_HOSTS, ...extra];
  return hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

export function baseUrl(c: Context): string {
  // Function URL routing already validates Host (requests only arrive here if
  // Host matched the URL's domain), so it is safe to reflect. Deliberately
  // ignore x-forwarded-host, which any client can set.
  const host = c.req.header('host') ?? new URL(c.req.url).host;
  return `https://${host}`;
}

function oauthError(c: Context, status: 400 | 401, error: string, description: string) {
  return c.json({ error, error_description: description }, status);
}

async function readParams(c: Context): Promise<Record<string, string>> {
  const contentType = c.req.header('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(body).filter(([, v]) => typeof v === 'string') as [string, string][],
    );
  }
  const body = await c.req.parseBody();
  return Object.fromEntries(
    Object.entries(body).filter(([, v]) => typeof v === 'string') as [string, string][],
  );
}

export function registerOAuthRoutes(app: Hono, store: OAuthStore): void {
  const metadata = (c: Context) => {
    const issuer = baseUrl(c);
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: ['elvanto'],
    });
  };
  app.get('/.well-known/oauth-authorization-server', metadata);
  app.get('/.well-known/oauth-authorization-server/mcp', metadata);

  const resourceMetadata = (c: Context) => {
    const issuer = baseUrl(c);
    return c.json({
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['elvanto'],
    });
  };
  app.get('/.well-known/oauth-protected-resource', resourceMetadata);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMetadata);

  // RFC 7591 dynamic client registration (open, as the MCP spec expects).
  // Registration alone grants nothing: authorization always requires the
  // setup password, and redirect URIs are restricted to Claude domains.
  app.post('/oauth/register', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return oauthError(c, 400, 'invalid_client_metadata', 'Body must be JSON');
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === 'string')
      : [];
    if (redirectUris.length === 0) {
      return oauthError(c, 400, 'invalid_redirect_uri', 'redirect_uris is required');
    }
    for (const uri of redirectUris) {
      if (!allowedRedirectUri(uri)) {
        return oauthError(
          c,
          400,
          'invalid_redirect_uri',
          `Redirect URI not allowed: ${uri}. Only HTTPS URIs on Claude/Anthropic domains are accepted ` +
            '(extend via the AllowedRedirectHosts stack parameter).',
        );
      }
    }
    const requestedMethod = typeof body.token_endpoint_auth_method === 'string'
      ? body.token_endpoint_auth_method
      : 'none';
    const method = requestedMethod === 'client_secret_post' || requestedMethod === 'client_secret_basic'
      ? 'client_secret_post'
      : 'none';
    const clientId = randomToken('client');
    const clientSecret = method === 'none' ? undefined : randomToken('secret');
    await store.putClient({
      clientId,
      clientName: typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : 'MCP client',
      redirectUris,
      tokenEndpointAuthMethod: method,
      ...(clientSecret ? { clientSecretHash: sha256(clientSecret) } : {}),
    });
    return c.json(
      {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: redirectUris,
        token_endpoint_auth_method: method,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_name: typeof body.client_name === 'string' ? body.client_name : 'MCP client',
      },
      201,
    );
  });

  app.get('/oauth/authorize', async (c) => {
    const q = c.req.query();
    const problem = await validateAuthorizeRequest(store, q);
    if (problem) return c.html(errorPage(problem), 400);
    return c.html(authorizePage(q, null));
  });

  app.post('/oauth/authorize', async (c) => {
    const form = await readParams(c);
    const problem = await validateAuthorizeRequest(store, form);
    if (problem) return c.html(errorPage(problem), 400);

    const failures = await store.countAuthFailures();
    if (failures >= MAX_AUTH_FAILURES_PER_HOUR) {
      return c.html(errorPage('Too many failed attempts. Try again in an hour.'), 429);
    }
    const config = await loadConfig();
    if (!form.password || !safeEqual(form.password, config.oauthPassword)) {
      await store.recordAuthFailure();
      return c.html(authorizePage(form, 'Incorrect password.'), 401);
    }

    const code = randomToken('code');
    await store.putCode(code, {
      clientId: form.client_id!,
      redirectUri: form.redirect_uri!,
      codeChallenge: form.code_challenge!,
      scope: form.scope ?? 'elvanto',
    });
    const redirect = new URL(form.redirect_uri!);
    redirect.searchParams.set('code', code);
    if (form.state) redirect.searchParams.set('state', form.state);
    return c.redirect(redirect.toString(), 302);
  });

  app.post('/oauth/token', async (c) => {
    const params = await readParams(c);
    const clientId = params.client_id;
    if (!clientId) return oauthError(c, 400, 'invalid_request', 'client_id is required');
    const client = await store.getClient(clientId);
    if (!client) return oauthError(c, 401, 'invalid_client', 'Unknown client');
    if (client.tokenEndpointAuthMethod === 'client_secret_post') {
      if (!params.client_secret || sha256(params.client_secret) !== client.clientSecretHash) {
        return oauthError(c, 401, 'invalid_client', 'Bad client credentials');
      }
    }

    if (params.grant_type === 'authorization_code') {
      if (!params.code || !params.code_verifier) {
        return oauthError(c, 400, 'invalid_request', 'code and code_verifier are required');
      }
      const authCode = await store.consumeCode(params.code);
      if (!authCode || authCode.clientId !== clientId) {
        return oauthError(c, 400, 'invalid_grant', 'Authorization code is invalid or expired');
      }
      if (params.redirect_uri !== authCode.redirectUri) {
        return oauthError(c, 400, 'invalid_grant', 'redirect_uri is required and must match the authorization request');
      }
      if (!verifyPkce(params.code_verifier, authCode.codeChallenge)) {
        return oauthError(c, 400, 'invalid_grant', 'PKCE verification failed');
      }
      return c.json(await issueTokens(store, clientId, authCode.scope));
    }

    if (params.grant_type === 'refresh_token') {
      if (!params.refresh_token) {
        return oauthError(c, 400, 'invalid_request', 'refresh_token is required');
      }
      const record = await store.getToken('refresh', params.refresh_token);
      if (!record || record.clientId !== clientId) {
        return oauthError(c, 400, 'invalid_grant', 'Refresh token is invalid or expired');
      }
      // Rotate: the presented refresh token is retired in the same step.
      await store.deleteToken('refresh', params.refresh_token);
      return c.json(await issueTokens(store, clientId, record.scope));
    }

    return oauthError(c, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
  });
}

async function validateAuthorizeRequest(
  store: OAuthStore,
  q: Record<string, string | undefined>,
): Promise<string | null> {
  if (q.response_type !== 'code') return 'response_type must be "code".';
  if (!q.client_id) return 'client_id is missing.';
  const client = await store.getClient(q.client_id);
  if (!client) return 'Unknown client. Re-add the connector so it can re-register.';
  if (!q.redirect_uri || !client.redirectUris.includes(q.redirect_uri)) {
    return 'redirect_uri does not match the registered client.';
  }
  if (!q.code_challenge || q.code_challenge_method !== 'S256') {
    return 'PKCE with S256 is required.';
  }
  return null;
}

async function issueTokens(store: OAuthStore, clientId: string, scope: string) {
  const accessToken = randomToken('at');
  const refreshToken = randomToken('rt');
  const now = Math.floor(Date.now() / 1000);
  await store.putToken('token', accessToken, { clientId, scope, expiresAt: now + TTL.accessToken });
  await store.putToken('refresh', refreshToken, { clientId, scope, expiresAt: now + TTL.refreshToken });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: TTL.accessToken,
    refresh_token: refreshToken,
    scope,
  };
}

function authorizePage(params: Record<string, string | undefined>, error: string | null): string {
  const hiddenKeys = ['response_type', 'client_id', 'redirect_uri', 'state', 'scope', 'code_challenge', 'code_challenge_method'];
  return passwordPage({
    title: 'Connect Claude to Elvanto',
    intro: 'A client is asking for access to your Elvanto MCP server. Enter your setup password to approve.',
    action: '/oauth/authorize',
    hiddenFields: Object.fromEntries(hiddenKeys.map((key) => [key, params[key]])),
    error,
  });
}

function errorPage(message: string): string {
  return messagePage('Cannot continue', message);
}
