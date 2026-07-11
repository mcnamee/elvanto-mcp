import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { sha256 } from './crypto.js';

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  clientSecretHash?: string;
}

export interface AuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
}

export interface TokenRecord {
  clientId: string;
  scope: string;
  expiresAt: number; // epoch seconds
}

/** Tokens for the outbound Elvanto OAuth connection (server acts as the user). */
export interface ElvantoTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch seconds
}

const SECONDS = { minute: 60, hour: 3600, day: 86400 } as const;

export const TTL = {
  client: 365 * SECONDS.day,
  code: 10 * SECONDS.minute,
  accessToken: 14 * SECONDS.day,
  refreshToken: 180 * SECONDS.day,
  failWindow: SECONDS.hour,
} as const;

export const MAX_AUTH_FAILURES_PER_HOUR = 20;

export interface OAuthStore {
  putClient(client: OAuthClient): Promise<void>;
  getClient(clientId: string): Promise<OAuthClient | undefined>;
  putCode(code: string, data: AuthCode): Promise<void>;
  /** Retrieve AND delete — authorization codes are strictly single-use. */
  consumeCode(code: string): Promise<AuthCode | undefined>;
  putToken(kind: 'token' | 'refresh', token: string, data: TokenRecord): Promise<void>;
  getToken(kind: 'token' | 'refresh', token: string): Promise<TokenRecord | undefined>;
  deleteToken(kind: 'token' | 'refresh', token: string): Promise<void>;
  /** CSRF state for the outbound Elvanto OAuth flow; single-use, short TTL. */
  putState(state: string): Promise<void>;
  consumeState(state: string): Promise<boolean>;
  putElvantoTokens(tokens: ElvantoTokens): Promise<void>;
  getElvantoTokens(): Promise<ElvantoTokens | undefined>;
  /** Returns the number of recorded auth failures in the current window, after incrementing. */
  recordAuthFailure(): Promise<number>;
  countAuthFailures(): Promise<number>;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export class DynamoOAuthStore implements OAuthStore {
  private readonly doc: DynamoDBDocumentClient;

  constructor(private readonly tableName: string = process.env.TABLE_NAME ?? '') {
    this.doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }

  private async put(pk: string, ttlSeconds: number, attributes: Record<string, unknown>): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { pk, ttl: nowSeconds() + ttlSeconds, ...attributes },
      }),
    );
  }

  private async get(pk: string): Promise<Record<string, unknown> | undefined> {
    const result = await this.doc.send(new GetCommand({ TableName: this.tableName, Key: { pk } }));
    const item = result.Item;
    // DynamoDB TTL deletion can lag by up to 48h; enforce expiry on read.
    if (!item || (typeof item.ttl === 'number' && item.ttl < nowSeconds())) return undefined;
    return item;
  }

  async putClient(client: OAuthClient): Promise<void> {
    await this.put(`client#${client.clientId}`, TTL.client, { data: client });
  }

  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    const item = await this.get(`client#${clientId}`);
    return item?.data as OAuthClient | undefined;
  }

  async putCode(code: string, data: AuthCode): Promise<void> {
    await this.put(`code#${sha256(code)}`, TTL.code, { data });
  }

  async consumeCode(code: string): Promise<AuthCode | undefined> {
    // Atomic get-and-delete so a code can never be redeemed twice.
    const result = await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { pk: `code#${sha256(code)}` },
        ReturnValues: 'ALL_OLD',
      }),
    );
    const item = result.Attributes;
    if (!item || (typeof item.ttl === 'number' && item.ttl < nowSeconds())) return undefined;
    return item.data as AuthCode;
  }

  async putToken(kind: 'token' | 'refresh', token: string, data: TokenRecord): Promise<void> {
    const ttl = kind === 'token' ? TTL.accessToken : TTL.refreshToken;
    await this.put(`${kind}#${sha256(token)}`, ttl, { data });
  }

  async getToken(kind: 'token' | 'refresh', token: string): Promise<TokenRecord | undefined> {
    const item = await this.get(`${kind}#${sha256(token)}`);
    const record = item?.data as TokenRecord | undefined;
    if (!record || record.expiresAt < nowSeconds()) return undefined;
    return record;
  }

  async deleteToken(kind: 'token' | 'refresh', token: string): Promise<void> {
    await this.doc.send(
      new DeleteCommand({ TableName: this.tableName, Key: { pk: `${kind}#${sha256(token)}` } }),
    );
  }

  async putState(state: string): Promise<void> {
    await this.put(`state#${sha256(state)}`, TTL.code, {});
  }

  async consumeState(state: string): Promise<boolean> {
    const result = await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { pk: `state#${sha256(state)}` },
        ReturnValues: 'ALL_OLD',
      }),
    );
    const item = result.Attributes;
    return !!item && !(typeof item.ttl === 'number' && item.ttl < nowSeconds());
  }

  async putElvantoTokens(tokens: ElvantoTokens): Promise<void> {
    // No ttl attribute: the connection lives until explicitly replaced.
    await this.doc.send(
      new PutCommand({ TableName: this.tableName, Item: { pk: 'elvanto#tokens', data: tokens } }),
    );
  }

  async getElvantoTokens(): Promise<ElvantoTokens | undefined> {
    const item = await this.get('elvanto#tokens');
    return item?.data as ElvantoTokens | undefined;
  }

  async recordAuthFailure(): Promise<number> {
    // If no live window exists (missing or expired item), start a fresh one so
    // the limiter keeps working beyond the first hour; otherwise increment
    // within the current window.
    const existing = await this.get('authfail');
    if (!existing) {
      await this.put('authfail', TTL.failWindow, { count: 1 });
      return 1;
    }
    const result = await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: 'authfail' },
        UpdateExpression: 'ADD #count :one',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: { ':one': 1 },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return (result.Attributes?.count as number | undefined) ?? 1;
  }

  async countAuthFailures(): Promise<number> {
    const item = await this.get('authfail');
    return (item?.count as number | undefined) ?? 0;
  }
}

/** In-memory store for unit tests. */
export class MemoryOAuthStore implements OAuthStore {
  private items = new Map<string, { ttl: number; data: unknown }>();
  private failures = 0;
  private failWindowEnds = 0;

  private get(pk: string): unknown {
    const item = this.items.get(pk);
    if (!item || item.ttl < nowSeconds()) return undefined;
    return item.data;
  }

  async putClient(client: OAuthClient): Promise<void> {
    this.items.set(`client#${client.clientId}`, { ttl: nowSeconds() + TTL.client, data: client });
  }
  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    return this.get(`client#${clientId}`) as OAuthClient | undefined;
  }
  async putCode(code: string, data: AuthCode): Promise<void> {
    this.items.set(`code#${sha256(code)}`, { ttl: nowSeconds() + TTL.code, data });
  }
  async consumeCode(code: string): Promise<AuthCode | undefined> {
    const pk = `code#${sha256(code)}`;
    const data = this.get(pk) as AuthCode | undefined;
    this.items.delete(pk);
    return data;
  }
  async putToken(kind: 'token' | 'refresh', token: string, data: TokenRecord): Promise<void> {
    const ttl = kind === 'token' ? TTL.accessToken : TTL.refreshToken;
    this.items.set(`${kind}#${sha256(token)}`, { ttl: nowSeconds() + ttl, data });
  }
  async getToken(kind: 'token' | 'refresh', token: string): Promise<TokenRecord | undefined> {
    const record = this.get(`${kind}#${sha256(token)}`) as TokenRecord | undefined;
    if (!record || record.expiresAt < nowSeconds()) return undefined;
    return record;
  }
  async deleteToken(kind: 'token' | 'refresh', token: string): Promise<void> {
    this.items.delete(`${kind}#${sha256(token)}`);
  }
  async putState(state: string): Promise<void> {
    this.items.set(`state#${sha256(state)}`, { ttl: nowSeconds() + TTL.code, data: {} });
  }
  async consumeState(state: string): Promise<boolean> {
    const pk = `state#${sha256(state)}`;
    const valid = this.get(pk) !== undefined;
    this.items.delete(pk);
    return valid;
  }
  async putElvantoTokens(tokens: ElvantoTokens): Promise<void> {
    this.items.set('elvanto#tokens', { ttl: Number.MAX_SAFE_INTEGER, data: tokens });
  }
  async getElvantoTokens(): Promise<ElvantoTokens | undefined> {
    return this.get('elvanto#tokens') as ElvantoTokens | undefined;
  }
  async recordAuthFailure(): Promise<number> {
    if (this.failWindowEnds < nowSeconds()) {
      this.failures = 0;
      this.failWindowEnds = nowSeconds() + TTL.failWindow;
    }
    return ++this.failures;
  }
  async countAuthFailures(): Promise<number> {
    return this.failWindowEnds < nowSeconds() ? 0 : this.failures;
  }
}
