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
const auth = vi.hoisted(() => ({ requireAuth: vi.fn() }));
vi.mock('../lib/requireAuth.js', () => auth);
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
  auth.requireAuth.mockReset();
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

describe('trigger --print', () => {
  it('prints the sample without needing a login', async () => {
    api.getProviderEvents.mockResolvedValueOnce({ data: { eventTypes: [{ type: 'invoice.paid' }], samplePayloads: { 'invoice.paid': { id: 'evt_x' } } } });
    await triggerCommand({ print: true, provider: 'stripe', event: 'invoice.paid' });
    expect(auth.requireAuth).not.toHaveBeenCalled();
    expect(api.getSources).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ id: 'evt_x' }, null, 2));
    expect(process.exitCode).toBeUndefined();
  });

  it('still needs a login to send', async () => {
    await triggerCommand({ source: SOURCE.id, payload });
    expect(auth.requireAuth).toHaveBeenCalledTimes(1);
  });
});

describe('trigger --event without --provider', () => {
  const catalog = (providers: Array<{ id: string; hookbaseProvider: string }>) => ({ data: { providers, categories: [], total: providers.length } });

  it('uses the catalog provider set on the source', async () => {
    api.getSources.mockResolvedValue({ data: { sources: [{ ...SOURCE, provider: 'stripe', catalogProvider: 'stripe-connect' }] } });
    await triggerCommand({ source: 'orders', event: 'invoice.paid' });
    expect(api.getProviderCatalog).not.toHaveBeenCalled();
    expect(api.triggerSource).toHaveBeenCalledWith(SOURCE.id, expect.objectContaining({ providerId: 'stripe-connect', eventType: 'invoice.paid' }));
    expect(process.exitCode).toBeUndefined();
  });

  it('falls back to the one catalog entry for the provider of the source', async () => {
    api.getSources.mockResolvedValue({ data: { sources: [{ ...SOURCE, provider: 'github' }] } });
    api.getProviderCatalog.mockResolvedValueOnce(catalog([{ id: 'github', hookbaseProvider: 'github' }, { id: 'stripe', hookbaseProvider: 'stripe' }]));
    await triggerCommand({ source: 'orders', event: 'push' });
    expect(api.triggerSource).toHaveBeenCalledWith(SOURCE.id, expect.objectContaining({ providerId: 'github', eventType: 'push' }));
  });

  it('fails without sending when the source has no provider', async () => {
    await triggerCommand({ source: 'orders', event: 'invoice.paid' });
    expect(api.triggerSource).not.toHaveBeenCalled();
    expect(out.join('\n')).toContain('--event invoice.paid needs --provider');
    expect(process.exitCode).toBe(1);
  });

  it('fails without sending when several catalog entries match', async () => {
    api.getSources.mockResolvedValue({ data: { sources: [{ ...SOURCE, provider: 'mollie' }] } });
    api.getProviderCatalog.mockResolvedValueOnce(catalog([{ id: 'mollie', hookbaseProvider: 'mollie' }, { id: 'mollie-nextgen', hookbaseProvider: 'mollie' }]));
    await triggerCommand({ source: 'orders', event: 'payment.paid' });
    expect(api.triggerSource).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('keeps --provider when given', async () => {
    await triggerCommand({ source: 'orders', provider: 'shopify', event: 'orders/create' });
    expect(api.getProviderCatalog).not.toHaveBeenCalled();
    expect(api.triggerSource).toHaveBeenCalledWith(SOURCE.id, expect.objectContaining({ providerId: 'shopify', eventType: 'orders/create' }));
  });

  it('sends no customHeaders field', async () => {
    await triggerCommand({ source: SOURCE.id, payload });
    expect(api.triggerSource.mock.calls[0][1]).not.toHaveProperty('customHeaders');
  });
});

describe('trigger: why a send went out unsigned', () => {
  it('names the header a header-auth source needs, whatever its provider', async () => {
    api.getSources.mockResolvedValue({ data: { sources: [{ ...SOURCE, provider: null, verificationMethod: 'header', verificationHeader: 'x-webhook-token' }] } });
    await triggerCommand({ source: 'orders', payload });
    expect(out.join('\n')).toContain('Sent without x-webhook-token: <token>');
    expect(out.join('\n')).toContain('rotate-secret orders');
  });

  it('passes the API signing error through for a header-auth source', async () => {
    api.getSources.mockResolvedValue({ data: { sources: [{ ...SOURCE, provider: 'stripe', verificationMethod: 'bearer' }] } });
    api.triggerSource.mockResolvedValue({ data: { ...OK.data, signingError: 'Failed to read the source credential' } });
    await triggerCommand({ source: 'orders', payload });
    expect(out.join('\n')).toContain('Sent without Authorization: Bearer <token>: Failed to read the source credential');
  });

  it("offers both ways for an 'either' provider with no secret", async () => {
    const catalogMod = await import('../lib/providerCatalog.js');
    vi.mocked(catalogMod.lookupProviderSecretInfo).mockResolvedValueOnce({ providerName: 'Tally', secretSource: 'either' });
    api.getSources.mockResolvedValue({ data: { sources: [{ ...SOURCE, provider: 'tally' }] } });
    await triggerCommand({ source: 'orders', payload });
    expect(out.join('\n')).toContain('Paste the one Tally issued');
    expect(out.join('\n')).toContain('rotate-secret orders');
  });

  it('says nothing for a source with no provider and no header auth', async () => {
    await triggerCommand({ source: 'orders', payload });
    expect(out.join('\n')).not.toContain('Sent unsigned');
    expect(out.join('\n')).not.toContain('Sent without');
  });
});
