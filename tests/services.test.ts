import { describe, expect, it } from 'vitest';
import { addDays, asArray, parseRoster, parseSongs, summarizeService, upcomingSunday } from '../src/elvanto/services.js';

const serviceFixture = {
  id: 'svc-1',
  name: 'Sunday Morning',
  date: '2026-07-12 09:00:00',
  service_type: { id: 'st-1', name: 'Sunday AM' },
  location: { name: 'Main Campus' },
  volunteers: {
    plan: [
      {
        positions: {
          position: [
            {
              department_name: 'Music',
              sub_department_name: 'Band',
              position_name: 'Acoustic Guitar',
              volunteers: {
                volunteer: [
                  { person: { id: 'p-matt', firstname: 'Matthew', preferred_name: 'Matt', lastname: 'McNamee' }, status: 'Confirmed' },
                ],
              },
            },
            {
              department_name: 'Music',
              sub_department_name: 'Band',
              position_name: 'Drums',
              // single object instead of array — Elvanto does this with one entry
              volunteers: { volunteer: { person: { id: 'p-jo', firstname: 'Jo', lastname: 'Smith' }, status: 'Unconfirmed' } },
            },
            {
              department_name: 'Kids',
              sub_department_name: '',
              position_name: 'Creche',
              volunteers: '', // empty string when nobody is scheduled
            },
          ],
        },
      },
    ],
  },
  songs: {
    song: [
      { title: 'What A Beautiful Name', artist: 'Hillsong Worship', arrangement: { key_name: 'D' } },
      { title: 'Living Hope', artist: 'Phil Wickham', arrangement: '' },
    ],
  },
};

describe('asArray', () => {
  it('normalises arrays, single objects, wrapped keys and empties', () => {
    expect(asArray('')).toEqual([]);
    expect(asArray(null)).toEqual([]);
    expect(asArray([{ a: 1 }])).toEqual([{ a: 1 }]);
    expect(asArray({ a: 1 })).toEqual([{ a: 1 }]);
    expect(asArray({ plan: [{ a: 1 }] }, 'plan')).toEqual([{ a: 1 }]);
    expect(asArray({ plan: { a: 1 } }, 'plan')).toEqual([{ a: 1 }]);
  });
});

describe('parseRoster', () => {
  it('flattens departments, positions and volunteers', () => {
    const roster = parseRoster(serviceFixture);
    expect(roster).toHaveLength(2);
    expect(roster[0]).toEqual({
      department: 'Music',
      subDepartment: 'Band',
      position: 'Acoustic Guitar',
      personId: 'p-matt',
      personName: 'Matt McNamee',
      status: 'Confirmed',
    });
    expect(roster[1]?.personName).toBe('Jo Smith');
  });

  it('returns empty for services without volunteers', () => {
    expect(parseRoster({ id: 'x' })).toEqual([]);
    expect(parseRoster({ volunteers: '' })).toEqual([]);
  });
});

describe('parseSongs', () => {
  it('extracts title, artist and key', () => {
    const songs = parseSongs(serviceFixture);
    expect(songs).toEqual([
      { title: 'What A Beautiful Name', artist: 'Hillsong Worship', key: 'D' },
      { title: 'Living Hope', artist: 'Phil Wickham', key: '' },
    ]);
  });
});

describe('summarizeService', () => {
  it('summarises core fields', () => {
    expect(summarizeService(serviceFixture)).toEqual({
      id: 'svc-1',
      name: 'Sunday Morning',
      date: '2026-07-12 09:00:00',
      serviceType: 'Sunday AM',
      location: 'Main Campus',
    });
  });
});

describe('date helpers', () => {
  it('addDays handles month boundaries', () => {
    expect(addDays('2026-06-30', 1)).toBe('2026-07-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
  });

  it('upcomingSunday returns today when today is Sunday', () => {
    // 2026-07-12 is a Sunday. Noon UTC is the same date in Sydney.
    const sunday = new Date('2026-07-12T02:00:00Z');
    expect(upcomingSunday('Australia/Sydney', sunday)).toBe('2026-07-12');
  });

  it('upcomingSunday returns next Sunday mid-week', () => {
    const wednesday = new Date('2026-07-08T02:00:00Z');
    expect(upcomingSunday('Australia/Sydney', wednesday)).toBe('2026-07-12');
  });

  it('upcomingSunday respects timezone day rollover', () => {
    // Saturday 23:00 UTC is already Sunday in Sydney.
    const lateSaturdayUtc = new Date('2026-07-11T23:00:00Z');
    expect(upcomingSunday('Australia/Sydney', lateSaturdayUtc)).toBe('2026-07-12');
  });
});
