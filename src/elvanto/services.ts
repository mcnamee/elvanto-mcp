import { ElvantoApiError, ElvantoClient } from './client.js';

/**
 * Elvanto's XML-derived JSON is inconsistent: nested collections may be an
 * array, a single object, an object wrapping an array (e.g. { plan: [...] }),
 * or an empty string when there is no data. Normalise everything to an array.
 */
export function asArray<T = Record<string, unknown>>(value: unknown, innerKey?: string): T[] {
  if (value == null || value === '') return [];
  if (Array.isArray(value)) return value as T[];
  if (typeof value === 'object') {
    if (innerKey && innerKey in (value as Record<string, unknown>)) {
      return asArray<T>((value as Record<string, unknown>)[innerKey]);
    }
    return [value as T];
  }
  return [];
}

export interface RosterAssignment {
  department: string;
  subDepartment: string;
  position: string;
  personId: string;
  personName: string;
  status: string;
}

export interface ServiceSummary {
  id: string;
  name: string;
  date: string;
  serviceType: string;
  location: string;
}

export interface SongSummary {
  title: string;
  artist: string;
  key: string;
}

function str(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

export function summarizeService(service: Record<string, unknown>): ServiceSummary {
  const type = service.service_type as Record<string, unknown> | undefined;
  const location = service.location as Record<string, unknown> | undefined;
  return {
    id: str(service.id),
    name: str(service.name) || str(type?.name) || 'Service',
    date: str(service.date),
    serviceType: str(type?.name),
    location: str(location?.name),
  };
}

/**
 * Flatten the volunteers field of a service into simple assignments.
 * Expected shape (all levels defensively normalised):
 *   volunteers.plan[].positions.position[]
 *     .{department_name, sub_department_name, position_name}
 *     .volunteers.volunteer[].{person, status}
 */
export function parseRoster(service: Record<string, unknown>): RosterAssignment[] {
  const assignments: RosterAssignment[] = [];
  for (const plan of asArray(service.volunteers, 'plan')) {
    for (const position of asArray((plan as Record<string, unknown>).positions, 'position')) {
      const pos = position as Record<string, unknown>;
      for (const volunteer of asArray(pos.volunteers, 'volunteer')) {
        const vol = volunteer as Record<string, unknown>;
        const person = (vol.person ?? {}) as Record<string, unknown>;
        const personName = [str(person.preferred_name) || str(person.firstname), str(person.lastname)]
          .filter(Boolean)
          .join(' ');
        assignments.push({
          department: str(pos.department_name),
          subDepartment: str(pos.sub_department_name),
          position: str(pos.position_name),
          personId: str(person.id),
          personName,
          status: str(vol.status),
        });
      }
    }
  }
  return assignments;
}

export function parseSongs(service: Record<string, unknown>): SongSummary[] {
  return asArray(service.songs, 'song').map((songValue) => {
    const song = songValue as Record<string, unknown>;
    const arrangement = (song.arrangement ?? {}) as Record<string, unknown>;
    return {
      title: str(song.title),
      artist: str(song.artist),
      key: str(arrangement.key_name ?? arrangement.key ?? song.key),
    };
  });
}

export interface FetchServicesOptions {
  start: string; // YYYY-MM-DD inclusive
  end: string; // YYYY-MM-DD inclusive
  fields: string[];
}

export async function fetchServices(
  client: ElvantoClient,
  options: FetchServicesOptions,
): Promise<Record<string, unknown>[]> {
  // Elvanto's `end` semantics around midnight are ambiguous, so ask for one
  // extra day and filter to the requested window by date locally.
  const endPadded = addDays(options.end, 1);
  const pageSize = 100;
  const all: Record<string, unknown>[] = [];
  for (let page = 1; page <= 10; page++) {
    const response = await client.call('services/getAll', {
      start: options.start,
      end: endPadded,
      status: 'published',
      page,
      page_size: pageSize,
      fields: options.fields,
    });
    const services = (response.services ?? {}) as Record<string, unknown>;
    const batch = asArray(services.service);
    all.push(...batch);
    const total = Number(services.total ?? batch.length);
    if (batch.length < pageSize || all.length >= total) break;
  }
  return all.filter((service) => {
    const day = String(service.date ?? '').slice(0, 10);
    return day >= options.start && day <= options.end;
  });
}

export async function findPersonIdByEmail(client: ElvantoClient, email: string): Promise<{ id: string; name: string }> {
  try {
    const response = await client.call('people/search', { search: { email } });
    const people = (response.people ?? {}) as Record<string, unknown>;
    const person = asArray(people.person)[0] as Record<string, unknown> | undefined;
    if (person?.id) {
      const name = [str(person.preferred_name) || str(person.firstname), str(person.lastname)]
        .filter(Boolean)
        .join(' ');
      return { id: str(person.id), name };
    }
  } catch (error) {
    // Error code 404 means "no people match" — fall through to the friendly error.
    if (!(error instanceof ElvantoApiError && error.code === 404)) throw error;
  }
  throw new ElvantoApiError(
    404,
    `No Elvanto person found with email ${email}. Check the person-email SSM parameter.`,
  );
}

// ---- Date helpers (church-local, no external deps) ----

export function todayInTz(tz: string, now: Date = new Date()): string {
  return formatYmd(now, tz);
}

export function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days));
  return date.toISOString().slice(0, 10);
}

/** The next Sunday on or after today in the given timezone. */
export function upcomingSunday(tz: string, now: Date = new Date()): string {
  const today = todayInTz(tz, now);
  const dayOfWeek = new Date(`${today}T00:00:00Z`).getUTCDay();
  return addDays(today, (7 - dayOfWeek) % 7);
}

function formatYmd(date: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  return parts; // en-CA yields YYYY-MM-DD
}
