const API_BASE = 'https://api.elvanto.com/v1';

export class ElvantoApiError extends Error {
  constructor(
    public readonly code: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ElvantoApiError';
  }
}

interface ElvantoEnvelope {
  status?: string;
  error?: { code?: number; message?: string };
  [key: string]: unknown;
}

/**
 * Minimal Elvanto REST client. Every endpoint is a POST of JSON to
 * https://api.elvanto.com/v1/{endpoint}.json with the API key as the
 * HTTP Basic username.
 */
export class ElvantoClient {
  /**
   * @param authHeader Full Authorization header value: either
   *   `Basic <base64(apiKey:x)>` or `Bearer <oauth access token>`.
   */
  constructor(private readonly authHeader: string) {}

  static withApiKey(apiKey: string): ElvantoClient {
    return new ElvantoClient(`Basic ${Buffer.from(`${apiKey}:x`).toString('base64')}`);
  }

  async call<T extends ElvantoEnvelope = ElvantoEnvelope>(
    endpoint: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const response = await fetch(`${API_BASE}/${endpoint}.json`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params),
    });
    let body: ElvantoEnvelope;
    try {
      body = (await response.json()) as ElvantoEnvelope;
    } catch {
      throw new ElvantoApiError(response.status, `Elvanto returned a non-JSON response (HTTP ${response.status})`);
    }
    if (body.status !== 'ok') {
      throw new ElvantoApiError(body.error?.code, body.error?.message ?? `Elvanto request failed (HTTP ${response.status})`);
    }
    return body as T;
  }
}
