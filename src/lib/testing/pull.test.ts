import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api.js', () => ({ pullDestinationFixtures: vi.fn() }));

import * as api from '../api.js';
import type { ApiFixture } from './fixtureFile.js';
import { listFixtureFiles, readFixture } from './fixtureFile.js';
import { pullDestination, PullApiError, type PullOptions } from './pull.js';

const mockPull = vi.mocked(api.pullDestinationFixtures);
const DEST = { id: '11111111-1111-4111-8111-111111111111', slug: 'orders-api', name: 'Orders API', method: 'POST', path: '/hooks' };
const ROUTE_A = '33333333-3333-4333-8333-333333333333';
const ROUTE_B = '44444444-4444-4444-8444-444444444444';

function ev(n: number, over: Partial<ApiFixture['origin']> = {}, body: unknown = { n }): ApiFixture {
  const id = `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  return {
    origin: {
      kind: 'event',
      eventId: id,
      eventType: 'order.created',
      receivedAt: `2026-11-20T10:00:0${n % 10}.000Z`,
      deliveryStatus: 'delivered',
      source: { id: '22222222-2222-4222-8222-222222222222', slug: 'shop', name: 'Shop' },
      route: { id: ROUTE_A, name: 'a' },
      catalog: null,
      ...over,
    },
    request: { method: 'POST', path: '/hooks', headers: { 'Content-Type': 'application/json' }, omittedHeaders: [], bodyEncoding: 'json', body },
    scrub: { version: 1, fields: [], kept: [], warnings: [] },
  };
}

type Resp = Awaited<ReturnType<typeof api.pullDestinationFixtures>>;
function ok(fixtures: ApiFixture[], extra: Partial<NonNullable<Resp['data']>> = {}): Resp {
  return { status: 200, data: { destination: DEST, mode: 'events', scrubVersion: 1, fixtures, skipped: [], pending: [], scanned: fixtures.length, notFound: [], ...extra } };
}

let out: string;
function options(over: Partial<PullOptions> = {}): PullOptions {
  return { destinations: ['orders-api'], mode: 'events', perType: 1, limit: 20, includeFailed: false, keep: [], scrub: [], out, update: 'missing', dryRun: false, sleep: async () => {}, ...over };
}

beforeEach(() => {
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-pull-'));
  mockPull.mockReset();
});
afterEach(() => fs.rmSync(out, { recursive: true, force: true }));

describe('pullDestination', () => {
  it('writes one file per fixture under dest/source, with the request body sent to the API', async () => {
    mockPull.mockResolvedValueOnce(ok([ev(1), ev(2, { eventType: 'order.paid' })]));
    const r = await pullDestination('orders-api', options({ eventTypes: ['order.*'], scrub: [{ path: '$.note', kind: 'name' }], keep: ['$.country'] }));
    expect(mockPull).toHaveBeenCalledWith('orders-api', {
      mode: 'events', perType: 1, limit: 20, includeFailed: false, keep: ['$.country'], scrub: [{ path: '$.note', kind: 'name' }], eventTypes: ['order.*'],
    });
    expect(r.files.map((f) => [f.file, f.action])).toEqual([
      ['orders-api/shop/order.created--00000001.json', 'added'],
      ['orders-api/shop/order.paid--00000002.json', 'added'],
    ]);
    const f = readFixture(path.join(out, 'orders-api/shop/order.created--00000001.json'));
    expect(f.origin.destination).toEqual({ id: DEST.id, slug: DEST.slug, name: DEST.name });
    expect(f.request.body).toEqual({ n: 1 });
  });

  it('asks again for pending events by id and stops when a pass adds nothing', async () => {
    const pendingId = '00000009-0000-4000-8000-000000000000';
    const stuckId = '00000008-0000-4000-8000-000000000000';
    mockPull
      .mockResolvedValueOnce(ok([ev(1)], { pending: [{ eventId: pendingId, routeId: ROUTE_A, eventType: 'order.paid' }, { eventId: stuckId, routeId: ROUTE_A, eventType: 'order.x' }] }))
      .mockResolvedValueOnce(ok([ev(9, { eventType: 'order.paid' })], { pending: [{ eventId: stuckId, routeId: ROUTE_A, eventType: 'order.x' }] }))
      .mockResolvedValueOnce(ok([], { pending: [{ eventId: stuckId, routeId: ROUTE_A, eventType: 'order.x' }] }));
    const r = await pullDestination('orders-api', options());
    expect(mockPull).toHaveBeenCalledTimes(3);
    expect(mockPull.mock.calls[1][1]).toMatchObject({ eventIds: [pendingId, stuckId], limit: 50 });
    expect(r.files).toHaveLength(2);
    expect(r.pending).toEqual([{ eventId: stuckId, routeId: ROUTE_A, eventType: 'order.x' }]);
  });

  it('waits out one 429 and then fails with the API error', async () => {
    const sleep = vi.fn(async () => {});
    mockPull.mockResolvedValueOnce({ status: 429, error: 'Too many', code: 'RATE_LIMITED', retryAfter: 3 }).mockResolvedValueOnce(ok([ev(1)]));
    await pullDestination('orders-api', options({ sleep }));
    expect(sleep).toHaveBeenCalledWith(3);

    mockPull.mockReset();
    mockPull.mockResolvedValue({ status: 403, error: 'Upgrade', code: 'FEATURE_DISABLED' });
    const err = await pullDestination('orders-api', options()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PullApiError);
    expect((err as PullApiError).code).toBe('FEATURE_DISABLED');
  });

  it('missing mode fills groups up to perType and leaves existing files alone', async () => {
    mockPull.mockResolvedValueOnce(ok([ev(1)]));
    await pullDestination('orders-api', options());
    const file = path.join(out, 'orders-api/shop/order.created--00000001.json');
    const before = fs.readFileSync(file, 'utf8');
    mockPull.mockResolvedValueOnce(ok([ev(2), ev(3, { route: { id: ROUTE_B, name: 'b' } })]));
    const r = await pullDestination('orders-api', options());
    // Route A's group already has its one fixture; route B's is new.
    expect(r.files.map((f) => f.file)).toEqual(['orders-api/shop/order.created--00000003.json']);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('suffixes the route when one event came over two routes, case-insensitively', async () => {
    mockPull.mockResolvedValueOnce(ok([ev(1), ev(1, { route: { id: ROUTE_B, name: 'b' } })]));
    const r = await pullDestination('orders-api', options({ perType: 5 }));
    expect(r.files.map((f) => f.file)).toEqual([
      'orders-api/shop/order.created--00000001.json',
      'orders-api/shop/order.created--00000001--r44444444.json',
    ]);
    fs.writeFileSync(path.join(out, 'orders-api/shop/ORDER.PAID--00000005.json'), '{}');
    mockPull.mockResolvedValueOnce(ok([ev(5, { eventType: 'order.paid' })]));
    const r2 = await pullDestination('orders-api', options());
    expect(r2.files[0].file).toBe('orders-api/shop/order.paid--00000005--r33333333.json');
  });

  it('refresh re-renders the files on disk in place and keeps expired ones', async () => {
    mockPull.mockResolvedValueOnce(ok([ev(1), ev(2, { eventType: 'order.paid' })]));
    await pullDestination('orders-api', options());
    mockPull.mockResolvedValueOnce(ok([ev(1, {}, { n: 1, changed: true })], { notFound: ['00000002-0000-4000-8000-000000000000'] }));
    const r = await pullDestination('orders-api', options({ update: 'refresh' }));
    expect(mockPull.mock.calls[1][1]).toMatchObject({ mode: 'events', eventIds: ['00000001-0000-4000-8000-000000000000', '00000002-0000-4000-8000-000000000000'] });
    expect(r.files.map((f) => [f.file, f.action])).toEqual([['orders-api/shop/order.created--00000001.json', 'updated']]);
    expect(r.expired).toEqual(['orders-api/shop/order.paid--00000002.json']);
    expect(readFixture(path.join(out, 'orders-api/shop/order.created--00000001.json')).request.body).toEqual({ n: 1, changed: true });
    expect(listFixtureFiles(out)).toHaveLength(2);
  });

  it('replace deletes only after a successful pull, and dry runs write nothing', async () => {
    mockPull.mockResolvedValueOnce(ok([ev(1)]));
    await pullDestination('orders-api', options());
    mockPull.mockResolvedValueOnce({ status: 500, error: 'boom' });
    await expect(pullDestination('orders-api', options({ update: 'replace' }))).rejects.toThrow(PullApiError);
    expect(listFixtureFiles(out)).toHaveLength(1);

    mockPull.mockResolvedValueOnce(ok([ev(4)]));
    const dry = await pullDestination('orders-api', options({ update: 'replace', dryRun: true }));
    expect(dry.files.map((f) => [f.file, f.action])).toEqual([
      ['orders-api/shop/order.created--00000001.json', 'removed'],
      ['orders-api/shop/order.created--00000004.json', 'added'],
    ]);
    expect(listFixtureFiles(out)).toEqual(['orders-api/shop/order.created--00000001.json']);

    mockPull.mockResolvedValueOnce(ok([ev(4)]));
    await pullDestination('orders-api', options({ update: 'replace' }));
    expect(listFixtureFiles(out)).toEqual(['orders-api/shop/order.created--00000004.json']);
  });

  it('never writes outside the fixtures directory, whatever the slugs say', async () => {
    mockPull.mockResolvedValueOnce({
      status: 200,
      data: { ...ok([]).data!, destination: { ...DEST, slug: '../../escape' }, fixtures: [ev(1, { source: { id: 's', slug: '..', name: 'x' }, eventType: '../../../etc/passwd' })] },
    });
    const r = await pullDestination('orders-api', options());
    expect(r.files[0].file).toBe('.._.._escape/source/.._.._.._etc_passwd--00000001.json');
    expect(fs.existsSync(path.join(out, r.files[0].file))).toBe(true);
  });
});

describe('writing (security review)', () => {
  let outside: string;
  beforeEach(() => {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-outside-'));
  });
  afterEach(() => fs.rmSync(outside, { recursive: true, force: true }));

  it('never writes through a symlinked directory under the fixtures root', async () => {
    fs.symlinkSync(outside, path.join(out, 'orders-api'));
    mockPull.mockResolvedValueOnce(ok([ev(1)]));
    await expect(pullDestination('orders-api', options())).rejects.toThrow(/is not a directory \(a symlink\?\)/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('never writes through a dangling symlink at a fixture name', async () => {
    fs.mkdirSync(path.join(out, 'orders-api', 'shop'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'x.json'), path.join(out, 'orders-api', 'shop', 'order.created--00000001.json'));
    mockPull.mockResolvedValueOnce(ok([ev(1)]));
    // The name counts as taken, so the fixture gets the next free name; writes use wx as a second guard.
    const r = await pullDestination('orders-api', options());
    expect(r.files.map((x) => x.file)).toEqual(['orders-api/shop/order.created--00000001--r33333333.json']);
    expect(fs.existsSync(path.join(outside, 'x.json'))).toBe(false);
  });
});
