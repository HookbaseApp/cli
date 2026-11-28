import { describe, it, expect, vi, beforeEach } from 'vitest';

// `events get` output, with the API module mocked.

const api = { getEvent: vi.fn() };
vi.mock('../lib/api.js', () => api);
vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));

const out: string[] = [];
const spinner = { succeed: vi.fn(), fail: vi.fn(), stop: vi.fn() };
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  const id = (m: string) => m;
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: id, green: id, red: id, yellow: id, blue: id, cyan: id, dimText: id,
    spinner: () => spinner,
    table: () => {},
    box: () => {},
  };
});

const events = await import('./events.js');
const text = () => out.join('\n');

function detail(recovery: unknown) {
  return {
    status: 200,
    data: {
      event: { id: 'e1', sourceName: 'pay', eventType: 'invoice.paid', status: 'delivered', receivedAt: '2026-11-28T00:00:00Z', recovery },
      payload: null,
      transient: false,
      deliveries: [],
    },
  };
}

beforeEach(() => {
  out.length = 0;
  api.getEvent.mockReset();
});

describe('events get', () => {
  it('shows how recovery got the event to its source', async () => {
    api.getEvent.mockResolvedValue(detail({ method: 'self_ingest', recoveredAt: '2026-11-28T00:05:00Z' }));
    await events.eventsGetCommand('e1', {});
    const line = out.find((l) => l.startsWith('Recovered:'));
    expect(line).toBeDefined();
    expect(line).toContain('self-ingest');
    expect(line).toContain(new Date('2026-11-28T00:05:00Z').toLocaleString());
  });

  it('has no Recovered line when recovery did not deliver it', async () => {
    api.getEvent.mockResolvedValue(detail(null));
    await events.eventsGetCommand('e1', {});
    expect(text()).not.toContain('Recovered:');
  });
});
