import { GetParametersByPathCommand, SSMClient } from '@aws-sdk/client-ssm';

export interface AppConfig {
  /** Password required to approve the OAuth connection from Claude. */
  oauthPassword: string;
  /** Elvanto REST API key (admin-only credential). Optional; never returned to clients. */
  elvantoApiKey?: string;
  /** Elvanto OAuth application credentials — the non-admin alternative to an API key. */
  elvantoClientId?: string;
  elvantoClientSecret?: string;
  /** Fallback email identifying "me" when not using Elvanto OAuth. */
  personEmail?: string;
}

const PARAM_PREFIX = process.env.CONFIG_PREFIX ?? '/elvanto-mcp';

const CACHE_TTL_MS = 5 * 60 * 1000;

let cached: { config: AppConfig; fetchedAt: number } | undefined;
let ssm: SSMClient | undefined;

export async function loadConfig(): Promise<AppConfig> {
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.config;
  }
  ssm ??= new SSMClient({});
  const byName = new Map<string, string>();
  let nextToken: string | undefined;
  do {
    const result = await ssm.send(
      new GetParametersByPathCommand({
        Path: PARAM_PREFIX,
        WithDecryption: true,
        NextToken: nextToken,
      }),
    );
    for (const p of result.Parameters ?? []) {
      if (p.Name && p.Value) byName.set(p.Name.slice(PARAM_PREFIX.length + 1), p.Value);
    }
    nextToken = result.NextToken;
  } while (nextToken);

  const config: AppConfig = {
    oauthPassword: byName.get('oauth-password') ?? '',
    elvantoApiKey: byName.get('elvanto-api-key'),
    elvantoClientId: byName.get('elvanto-client-id'),
    elvantoClientSecret: byName.get('elvanto-client-secret'),
    personEmail: byName.get('person-email'),
  };
  if (!config.oauthPassword) {
    throw new Error(
      `Missing SSM parameter ${PARAM_PREFIX}/oauth-password. See README for setup instructions.`,
    );
  }
  if (!config.elvantoApiKey && !(config.elvantoClientId && config.elvantoClientSecret)) {
    throw new Error(
      `Missing Elvanto credentials in SSM: set either ${PARAM_PREFIX}/elvanto-api-key, or both ` +
        `${PARAM_PREFIX}/elvanto-client-id and ${PARAM_PREFIX}/elvanto-client-secret. See README.`,
    );
  }
  cached = { config, fetchedAt: Date.now() };
  return config;
}

/** Test hook: inject config and bypass SSM. */
export function setConfigForTesting(config: AppConfig | undefined): void {
  cached = config ? { config, fetchedAt: Number.MAX_SAFE_INTEGER } : undefined;
}

export function timezone(): string {
  return process.env.CHURCH_TIMEZONE || 'Australia/Sydney';
}
