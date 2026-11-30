import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// `hookbase trigger`: --source takes an id or a slug, and every failure leaves a non-zero exit code
// so a CI step running it fails. The api module is mocked; the wire shape is
// api/src/routes/testing.ts POST /testing/sources/:sourceId/test.

const api = vi.hoisted(() => ({
  getSources: vi.fn(),
  triggerSource: vi.fn(),
  getProviderEvents: vi.fn(),
  getProviderCatalog: vi.fn(),
}));
vi.mock('../lib/api.js', () => api);
vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));
vi.mock('../lib/providerCatalog.js', () => ({
  lookupProviderSecretInfo: vi.fn(async () => undefined),
  afterRegistrationNote: vi.fn(() => ''),
}));
const prompts = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@inquirer/prompts', () => prompts);

const out = vi.hoisted(() => [] as string[]);
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  return { success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec };
});

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
const { triggerCommand } = await import('./trigger.js');

const SOURCE = { id: '22222222-2222-4222-8222-222222222222', slug: 'orders', name: 'Orders', provider: null };
const OK = { data: { success: true, statusCode: 200, signed: false, result: { eventId: 'evt_1' } } };

beforeEach(() => {
  out.length = 0;
  logSpy.mockClear();
  api.getSources.mockReset().mockResolvedValue({ data: { sources: [SOURCE] } });
  api.triggerSource.mockReset().mockResolvedValue(OK);
  api.getProviderEvents.mockReset();
  api.getProviderCatalog.mockReset();
  prompts.select.mockReset();
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
});

const payload = '{"hello":"world"}';

describe('trigger --source', () => {
  it('sends to the source found by id', async () => {
    await triggerCommand({ source: SOURCE.id, payload });
    expect(api.triggerSource).toHaveBeenCalledWith(SOURCE.id, expect.objectContaining({ customPayload: { hello: 'world' } }));
    expect(out.join('\n')).toContain('Triggering webhook to Orders');
    expect(process.exitCode).toBeUndefined();
  });

  it('sends to the source found by slug, by its id', async () => {
    await triggerCommand({ source: 'orders', payload });
    expect(api.triggerSource).toHaveBeenCalledWith(SOURCE.id, expect.anything());
    expect(out.join('\n')).toContain('Triggering webhook to Orders');
    expect(process.exitCode).toBeUndefined();
  });

  it('passes a ref it cannot find to the API as given', async () => {
    api.triggerSource.mockResolvedValueOnce({ error: 'Source not found', status: 404 });
    await triggerCommand({ source: 'nope', payload });
    expect(api.triggerSource).toHaveBeenCalledWith('nope', expect.anything());
    expect(out.join('\n')).toContain('Failed: Source not found');
    expect(process.exitCode).toBe(1);
  });
});

describe('trigger exit code', () => {
  it('is 1 when the webhook was not accepted', async () => {
    api.triggerSource.mockResolvedValueOnce({ data: { success: false, statusCode: 500 } });
    await triggerCommand({ source: 'orders', payload });
    expect(out.join('\n')).toContain('Webhook delivery failed (500)');
    expect(process.exitCode).toBe(1);
  });

  it('is 1 when the webhook was not accepted, with --json', async () => {
    api.triggerSource.mockResolvedValueOnce({ data: { success: false, statusCode: 500 } });
    await triggerCommand({ source: 'orders', payload, json: true });
    expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toMatchObject({ success: false, statusCode: 500 });
    expect(process.exitCode).toBe(1);
  });

  it('stays 0 on success, with --json', async () => {
    await triggerCommand({ source: 'orders', payload, json: true });
    expect(process.exitCode).toBeUndefined();
  });

  it('is 1 for invalid JSON, without sending', async () => {
    await triggerCommand({ source: 'orders', payload: '{nope' });
    expect(api.triggerSource).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('is 1 when the sources cannot be loaded, and says why', async () => {
    api.getSources.mockResolvedValueOnce({ error: 'Unauthorized', status: 401 });
    await triggerCommand({ source: 'orders', payload });
    expect(out.join('\n')).toContain('Failed to load sources: Unauthorized');
    expect(api.triggerSource).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('is 1 when the org has no sources', async () => {
    api.getSources.mockResolvedValueOnce({ data: { sources: [] } });
    await triggerCommand({ source: 'orders', payload });
    expect(out.join('\n')).toContain('No sources found');
    expect(process.exitCode).toBe(1);
  });

  it('is 1 for --print without a sample', async () => {
    api.getProviderEvents.mockResolvedValueOnce({ data: { eventTypes: [], samplePayloads: {} } });
    await triggerCommand({ print: true, provider: 'stripe', event: 'nope.event' });
    expect(process.exitCode).toBe(1);
  });

  it('stays 0 when the user cancels a prompt', async () => {
    prompts.select.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'ExitPromptError' }));
    await triggerCommand({ payload });
    expect(api.triggerSource).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
});
