import type { AppConfig } from '../config.js';
import type { ElvantoTokens, OAuthStore } from '../oauth/store.js';
import { ElvantoApiError, ElvantoClient } from './client.js';

export const ELVANTO_AUTHORIZE_URL = 'https://api.elvanto.com/oauth';
export const ELVANTO_TOKEN_URL = 'https://api.elvanto.com/oauth/token';
/** ManagePeople: people/search + currentUser; ManageServices: services/getAll. */
export const ELVANTO_SCOPE = 'ManagePeople,ManageServices';

/** Refresh the Elvanto access token when it has less than this long left. */
const REFRESH_MARGIN_SECONDS = 120;

export class ElvantoNotConnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ElvantoNotConnectedError';
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function requestTokens(params: Record<string, string>): Promise<ElvantoTokens> {
  const response = await fetch(ELVANTO_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const body = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || !body.access_token) {
    throw new ElvantoApiError(
      response.status,
      body.error_description ?? body.error ?? `Elvanto token request failed (HTTP ${response.status})`,
    );
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? '',
    expiresAt: Math.floor(Date.now() / 1000) + (body.expires_in ?? 3600),
  };
}

export async function exchangeElvantoCode(
  config: AppConfig,
  code: string,
  redirectUri: string,
): Promise<ElvantoTokens> {
  return requestTokens({
    grant_type: 'authorization_code',
    client_id: config.elvantoClientId!,
    client_secret: config.elvantoClientSecret!,
    code,
    redirect_uri: redirectUri,
  });
}

async function refreshElvantoTokens(config: AppConfig, refreshToken: string): Promise<ElvantoTokens> {
  const fresh = await requestTokens({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.elvantoClientId ?? '',
    client_secret: config.elvantoClientSecret ?? '',
  });
  // Some providers omit the refresh token on refresh; keep the old one then.
  return fresh.refreshToken ? fresh : { ...fresh, refreshToken };
}

/**
 * Build an ElvantoClient from whichever credential mode is configured:
 * an admin API key (Basic auth), or the stored user OAuth tokens (Bearer,
 * refreshed transparently when close to expiry).
 */
export async function elvantoClientFor(config: AppConfig, store: OAuthStore): Promise<ElvantoClient> {
  if (config.elvantoApiKey) {
    return ElvantoClient.withApiKey(config.elvantoApiKey);
  }
  let tokens = await store.getElvantoTokens();
  if (!tokens) {
    throw new ElvantoNotConnectedError(
      'The server is not connected to Elvanto yet. Open /elvanto/connect on the server URL in a ' +
        'browser and log in to Elvanto once.',
    );
  }
  if (tokens.expiresAt < Math.floor(Date.now() / 1000) + REFRESH_MARGIN_SECONDS) {
    try {
      tokens = await refreshElvantoTokens(config, tokens.refreshToken);
      await store.putElvantoTokens(tokens);
    } catch (error) {
      // A concurrent invocation may have refreshed (and rotated the refresh
      // token) between our read and our refresh attempt — re-read before
      // declaring the connection dead.
      const latest = await store.getElvantoTokens();
      if (latest && latest.accessToken !== tokens.accessToken) {
        tokens = latest;
      } else {
        throw new ElvantoNotConnectedError(
          'The Elvanto session has expired and could not be refreshed ' +
            `(${error instanceof Error ? error.message : String(error)}). ` +
            'Open /elvanto/connect on the server URL and log in to Elvanto again.',
        );
      }
    }
  }
  return new ElvantoClient(`Bearer ${tokens.accessToken}`);
}
