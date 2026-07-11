import { Hono } from 'hono';
import { registerElvantoConnectRoutes } from './elvanto/routes.js';
import { buildMcpServer } from './mcp/server.js';
import { StatelessLambdaTransport } from './mcp/transport.js';
import { baseUrl, registerOAuthRoutes } from './oauth/routes.js';
import type { OAuthStore } from './oauth/store.js';

export function buildApp(store: OAuthStore): Hono {
  const app = new Hono();

  app.get('/', (c) => c.json({ name: 'elvanto-mcp', mcp_endpoint: '/mcp' }));

  registerOAuthRoutes(app, store);
  registerElvantoConnectRoutes(app, store);

  app.post('/mcp', async (c) => {
    const token = c.req.header('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
    const record = token ? await store.getToken('token', token) : undefined;
    if (!record) {
      return c.json(
        { error: 'invalid_token', error_description: 'Missing or expired access token' },
        401,
        {
          'WWW-Authenticate':
            `Bearer resource_metadata="${baseUrl(c)}/.well-known/oauth-protected-resource"`,
        },
      );
    }

    const body = await c.req.json().catch(() => null);
    if (body == null) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: body must be JSON' } },
        400,
      );
    }

    // Fresh server per request: stateless, nothing persists between calls.
    const server = buildMcpServer(store);
    const transport = new StatelessLambdaTransport();
    await server.connect(transport);
    try {
      const responses = await transport.handle(body);
      if (responses === null) return c.body(null, 202);
      return c.json(responses.length === 1 ? responses[0] : responses);
    } finally {
      await server.close().catch(() => {});
    }
  });

  // Stateless server: no SSE listening stream, no sessions to delete.
  app.get('/mcp', (c) => c.json({ error: 'Method not allowed. POST JSON-RPC messages to this endpoint.' }, 405));
  app.delete('/mcp', (c) => c.body(null, 405));

  return app;
}
