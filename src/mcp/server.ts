import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { loadConfig, timezone } from '../config.js';
import { ElvantoNotConnectedError, elvantoClientFor } from '../elvanto/auth.js';
import { ElvantoApiError, ElvantoClient } from '../elvanto/client.js';
import {
  addDays,
  asArray,
  fetchServices,
  findPersonIdByEmail,
  parseRoster,
  parseSongs,
  summarizeService,
  todayInTz,
  upcomingSunday,
} from '../elvanto/services.js';
import type { OAuthStore } from '../oauth/store.js';

interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  [key: string]: unknown;
}

function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function toolError(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function withElvanto(
  store: OAuthStore,
  fn: (client: ElvantoClient) => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    const config = await loadConfig();
    return await fn(await elvantoClientFor(config, store));
  } catch (error) {
    if (error instanceof ElvantoNotConnectedError) {
      return toolError(error.message);
    }
    if (error instanceof ElvantoApiError) {
      return toolError(`Elvanto API error${error.code ? ` (code ${error.code})` : ''}: ${error.message}`);
    }
    console.error('Tool execution failed:', error);
    return toolError('Unexpected server error. Check the Lambda logs for details.');
  }
}

/**
 * Identify "me": the logged-in OAuth user when connected via Elvanto OAuth,
 * otherwise the person matching the configured person-email parameter.
 */
async function resolveMe(client: ElvantoClient): Promise<{ id: string; name: string }> {
  const config = await loadConfig();
  if (!config.elvantoApiKey) {
    // OAuth mode: currentUser is authoritative. Only fall back to the email
    // lookup when it returns empty — never on error, so a transient failure
    // can't silently resolve "me" to a different (stale-config) person.
    const response = await client.call('people/currentUser');
    const person = asArray(response.person)[0] as Record<string, unknown> | undefined;
    if (person?.id) {
      const name = [person.preferred_name || person.firstname, person.lastname]
        .filter(Boolean)
        .join(' ');
      return { id: String(person.id), name };
    }
  }
  if (!config.personEmail) {
    throw new ElvantoApiError(
      undefined,
      'Could not determine who "me" is: people/currentUser returned nothing and no person-email ' +
        'SSM parameter is set.',
    );
  }
  return findPersonIdByEmail(client, config.personEmail);
}

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD format')
  .describe('Date in YYYY-MM-DD format');

export function buildMcpServer(store: OAuthStore): McpServer {
  const server = new McpServer({ name: 'elvanto', version: '1.0.0' });
  const tz = timezone();

  server.registerTool(
    'get_my_upcoming_roster',
    {
      title: 'My upcoming roster',
      description:
        'List the services the account owner is rostered on, soonest first. ' +
        'Use this to answer "when am I next rostered on" (take the first entry) or "what is my upcoming roster".',
      inputSchema: {
        days_ahead: z.number().int().min(1).max(365).default(90)
          .describe('How many days ahead to look (default 90)'),
      },
    },
    async ({ days_ahead }) => {
      return withElvanto(store, async (client) => {
        const me = await resolveMe(client);
        const start = todayInTz(tz);
        const services = await fetchServices(client, {
          start,
          end: addDays(start, days_ahead),
          fields: ['volunteers', 'service_times'],
        });
        const roster = services.flatMap((service) => {
          const summary = summarizeService(service);
          return parseRoster(service)
            .filter((a) => a.personId === me.id)
            .map((a) => ({
              service: summary.name,
              date: summary.date,
              location: summary.location,
              department: a.department,
              subDepartment: a.subDepartment,
              position: a.position,
              status: a.status,
            }));
        });
        if (roster.length === 0) {
          return ok({ person: me.name, message: `Not rostered on any service in the next ${days_ahead} days.` });
        }
        return ok({ person: me.name, roster });
      });
    },
  );

  server.registerTool(
    'get_service_songs',
    {
      title: 'Songs for a service day',
      description:
        'List the songs planned for services on a given date. ' +
        'If no date is given, defaults to the upcoming Sunday ("this Sunday").',
      inputSchema: { date: dateSchema.optional() },
    },
    async ({ date }) => {
      return withElvanto(store, async (client) => {
        const day = date ?? upcomingSunday(tz);
        const services = await fetchServices(client, { start: day, end: day, fields: ['songs'] });
        const result = services.map((service) => ({
          ...summarizeService(service),
          songs: parseSongs(service),
        }));
        if (result.length === 0) {
          return ok({ date: day, message: 'No published services found on this date.' });
        }
        return ok({ date: day, services: result });
      });
    },
  );

  server.registerTool(
    'get_service_roster',
    {
      title: 'Roster for a service day',
      description:
        'List everyone rostered on services for a given date, optionally filtered to one department ' +
        '(e.g. department "band" answers "who is on the band this week"). ' +
        'If no date is given, defaults to the upcoming Sunday.',
      inputSchema: {
        date: dateSchema.optional(),
        department: z.string().optional()
          .describe('Filter to positions whose department, sub-department or position name contains this text (case-insensitive), e.g. "band"'),
      },
    },
    async ({ date, department }) => {
      return withElvanto(store, async (client) => {
        const day = date ?? upcomingSunday(tz);
        const services = await fetchServices(client, { start: day, end: day, fields: ['volunteers'] });
        const needle = department?.trim().toLowerCase();
        const result = services.map((service) => {
          const roster = parseRoster(service).filter((a) => {
            if (!needle) return true;
            return [a.department, a.subDepartment, a.position].some((s) => s.toLowerCase().includes(needle));
          });
          return {
            ...summarizeService(service),
            roster: roster.map(({ personId: _personId, ...rest }) => rest),
          };
        });
        if (result.length === 0) {
          return ok({ date: day, message: 'No published services found on this date.' });
        }
        return ok({ date: day, departmentFilter: department ?? null, services: result });
      });
    },
  );

  server.registerTool(
    'list_upcoming_services',
    {
      title: 'Upcoming services',
      description: 'List upcoming published services (name, date, location) without roster or song detail.',
      inputSchema: {
        days_ahead: z.number().int().min(1).max(365).default(30)
          .describe('How many days ahead to look (default 30)'),
      },
    },
    async ({ days_ahead }) => {
      return withElvanto(store, async (client) => {
        const start = todayInTz(tz);
        const services = await fetchServices(client, {
          start,
          end: addDays(start, days_ahead),
          fields: ['service_times'],
        });
        return ok({ services: services.map(summarizeService) });
      });
    },
  );

  server.registerTool(
    'add_unavailability',
    {
      title: 'Add unavailability',
      description:
        'Register roster unavailability for the account owner: all day, non-repeating, all locations. ' +
        'Dates are inclusive. Note: Elvanto does not document a public API for this, so it may not be ' +
        'supported by your account — the tool reports clearly if so.',
      inputSchema: {
        start_date: dateSchema.describe('First day of unavailability (YYYY-MM-DD, inclusive)'),
        end_date: dateSchema.describe('Last day of unavailability (YYYY-MM-DD, inclusive)'),
        reason: z.string().max(200).default('Away').describe('Reason shown to rostering admins (default "Away")'),
      },
    },
    async ({ start_date, end_date, reason }) => {
      if (end_date < start_date) {
        return toolError('end_date must be on or after start_date.');
      }
      return withElvanto(store, async (client) => {
        const me = await resolveMe(client);
        try {
          const response = await client.call('unavailabilities/add', {
            person_id: me.id,
            start: start_date,
            end: end_date,
            reason,
          });
          return ok({
            person: me.name,
            start: start_date,
            end: end_date,
            reason,
            result: response.unavailability ?? 'Unavailability added.',
          });
        } catch (error) {
          if (error instanceof ElvantoApiError) {
            return toolError(
              `Could not add unavailability via the Elvanto API (${error.message}). ` +
                `Elvanto's public API does not document unavailability endpoints, so this may be unsupported ` +
                `for your account. Please add it manually in Elvanto under your profile → Unavailability ` +
                `(${start_date} to ${end_date}, all day, all locations, reason "${reason}").`,
            );
          }
          throw error;
        }
      });
    },
  );

  return server;
}
