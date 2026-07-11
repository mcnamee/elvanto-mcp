import { Hono } from 'hono';
import { loadConfig } from '../config.js';
import { randomToken, safeEqual } from '../oauth/crypto.js';
import { messagePage, passwordPage } from '../oauth/pages.js';
import { baseUrl } from '../oauth/routes.js';
import { MAX_AUTH_FAILURES_PER_HOUR, type OAuthStore } from '../oauth/store.js';
import { ELVANTO_AUTHORIZE_URL, ELVANTO_SCOPE, elvantoClientFor, exchangeElvantoCode } from './auth.js';
import { asArray } from './services.js';

/**
 * One-time browser flow that connects this server to Elvanto as YOU, for
 * accounts without admin access (no API key). Guarded by the same setup
 * password and failure lockout as the Claude-facing consent page, plus a
 * single-use state token so only a flow started here can store tokens.
 */
export function registerElvantoConnectRoutes(app: Hono, store: OAuthStore): void {
  const connectPage = (error?: string) =>
    passwordPage({
      title: 'Connect this server to Elvanto',
      intro:
        'This logs the server in to Elvanto as you. Enter your setup password, then sign in to Elvanto ' +
        'and approve access.',
      action: '/elvanto/connect',
      buttonLabel: 'Continue to Elvanto',
      error,
    });

  app.get('/elvanto/connect', async (c) => {
    const config = await loadConfig();
    if (!config.elvantoClientId || !config.elvantoClientSecret) {
      return c.html(
        messagePage(
          'Not configured',
          'Set the elvanto-client-id and elvanto-client-secret SSM parameters first (see README).',
        ),
        400,
      );
    }
    return c.html(connectPage());
  });

  app.post('/elvanto/connect', async (c) => {
    const config = await loadConfig();
    if (!config.elvantoClientId || !config.elvantoClientSecret) {
      return c.html(messagePage('Not configured', 'Elvanto OAuth client credentials are not set.'), 400);
    }
    const failures = await store.countAuthFailures();
    if (failures >= MAX_AUTH_FAILURES_PER_HOUR) {
      return c.html(messagePage('Locked out', 'Too many failed attempts. Try again in an hour.'), 429);
    }
    const form = await c.req.parseBody();
    const password = typeof form.password === 'string' ? form.password : '';
    if (!password || !safeEqual(password, config.oauthPassword)) {
      await store.recordAuthFailure();
      return c.html(connectPage('Incorrect password.'), 401);
    }

    const state = randomToken('st');
    await store.putState(state);
    const authorize = new URL(ELVANTO_AUTHORIZE_URL);
    authorize.searchParams.set('type', 'web_server');
    authorize.searchParams.set('client_id', config.elvantoClientId);
    authorize.searchParams.set('redirect_uri', `${baseUrl(c)}/elvanto/callback`);
    authorize.searchParams.set('scope', ELVANTO_SCOPE);
    authorize.searchParams.set('state', state);
    return c.redirect(authorize.toString(), 302);
  });

  app.get('/elvanto/callback', async (c) => {
    const { code, state, error } = c.req.query();
    if (error) {
      return c.html(messagePage('Elvanto declined', `Elvanto reported: ${error}`), 400);
    }
    if (!code || !state || !(await store.consumeState(state))) {
      return c.html(
        messagePage('Invalid request', 'Missing or unrecognised state. Start again from /elvanto/connect.'),
        400,
      );
    }
    const config = await loadConfig();
    let refreshable = true;
    try {
      const tokens = await exchangeElvantoCode(config, code, `${baseUrl(c)}/elvanto/callback`);
      refreshable = !!tokens.refreshToken;
      await store.putElvantoTokens(tokens);
    } catch (err) {
      return c.html(
        messagePage(
          'Connection failed',
          `Could not exchange the Elvanto code: ${err instanceof Error ? err.message : String(err)}`,
        ),
        502,
      );
    }
    const who = await currentUserName(store, config);
    return c.html(
      messagePage(
        'Connected to Elvanto',
        `${who ? `Signed in as ${who}. ` : ''}You can close this tab — Claude can now use the Elvanto tools.` +
          (refreshable
            ? ''
            : ' Note: Elvanto did not issue a refresh token, so you will need to repeat this sign-in when the session expires.'),
        true,
      ),
    );
  });
}

async function currentUserName(store: OAuthStore, config: Awaited<ReturnType<typeof loadConfig>>): Promise<string | null> {
  try {
    const client = await elvantoClientFor(config, store);
    const response = await client.call('people/currentUser');
    const person = asArray(response.person)[0] as Record<string, unknown> | undefined;
    if (!person) return null;
    const name = [person.preferred_name || person.firstname, person.lastname].filter(Boolean).join(' ');
    return name || null;
  } catch {
    return null;
  }
}
