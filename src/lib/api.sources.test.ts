import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Wire shapes from api/src/routes/sources.ts (createSourceSchema / updateSourceSchema are .strict())
// and api/src/routes/catalog.ts (public, no auth).

vi.mock('./config.js', () => ({
  getApiUrl: () => 'https://api.example.test',
  getAuthToken: () => 'whr_test_key',
  getCurrentOrg: () => null,
  getSessionAccessToken: () => null,
  getSessionRefreshToken: () => null,
  getSessionUser: () => null,
  setSession: () => {},
  clearSession: () => {},
  isAuthenticated: () => true,
  hasSession: () => false,
}));

const fetchMock = vi.fn();

function respond(body: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce({ ok: status < 400, status, text: async () => JSON.stringify(body) });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function call(i = 0): { url: string; method: string; body?: Record<string, unknown>; headers?: Record<string, string> } {
  const [url, init] = fetchMock.mock.calls[i];
  return {
    url: url as string,
    method: init.method as string,
    body: init.body ? JSON.parse(init.body as string) : undefined,
    headers: init.headers as Record<string, string> | undefined,
  };
}

describe('source secret wiring', () => {
  it('createSource sends signingSecret and verifyToken', async () => {
    const api = await import('./api.js');
    respond({ source: { id: 's1' } });
    await api.createSource('n', 'n', 'whatsapp', { signingSecret: 'app-secret', verifyToken: 'tok' });
    const { body } = call();
    expect(body).toMatchObject({ provider: 'whatsapp', signingSecret: 'app-secret', verifyToken: 'tok' });
    expect(body).not.toHaveProperty('signing_secret');
  });

  it('createSource sends catalogProvider only when given', async () => {
    const api = await import('./api.js');
    respond({ source: { id: 's1' } });
    respond({ source: { id: 's2' } });
    await api.createSource('n', 'n', 'custom', { catalogProvider: 'salesforce' });
    await api.createSource('n', 'n', 'github');
    expect(call(0).body).toMatchObject({ provider: 'custom', catalogProvider: 'salesforce' });
    expect(call(1).body).not.toHaveProperty('catalogProvider');
  });

  it('createSource sends verificationMethod and verificationHeader only when given', async () => {
    const api = await import('./api.js');
    respond({ source: { id: 's1' } });
    respond({ source: { id: 's2' } });
    await api.createSource('n', 'n', undefined, { verificationMethod: 'header', verificationHeader: 'X-Webhook-Token' });
    await api.createSource('n', 'n', 'github');
    expect(call(0).body).toMatchObject({ verificationMethod: 'header', verificationHeader: 'X-Webhook-Token' });
    expect(call(0).body).not.toHaveProperty('provider');
    expect(call(0).body).not.toHaveProperty('verification_method');
    expect(call(1).body).not.toHaveProperty('verificationMethod');
    expect(call(1).body).not.toHaveProperty('verificationHeader');
  });

  it('updateSource sends verificationMethod and verificationHeader only when given', async () => {
    const api = await import('./api.js');
    respond({ success: true });
    respond({ success: true });
    await api.updateSource('s1', { verificationMethod: 'bearer', signingSecret: 'token-0123456789abcdef' });
    await api.updateSource('s1', { name: 'x' });
    expect(call(0).body).toEqual({ verificationMethod: 'bearer', signingSecret: 'token-0123456789abcdef' });
    expect(call(1).body).toEqual({ name: 'x' });
  });

  it('updateSource sends signingSecret (null clears) and verifyToken', async () => {
    const api = await import('./api.js');
    respond({ success: true });
    await api.updateSource('s1', { signingSecret: null, verifyToken: '' });
    const { method, url, body } = call();
    expect(method).toBe('PATCH');
    expect(url).toBe('https://api.example.test/api/sources/s1');
    expect(body!.signingSecret).toBeNull();
    expect(body!.verifyToken).toBe('');
  });

  it.each([
    ['revealSourceSecret', 'GET', '/api/sources/my-src/reveal-secret'],
    ['getSourceVerifyToken', 'GET', '/api/sources/my-src/verify-token'],
    ['rotateSourceVerifyToken', 'POST', '/api/sources/my-src/rotate-verify-token'],
    ['getSourcePendingVerification', 'GET', '/api/sources/my-src/pending-verification'],
    ['adoptSourcePendingVerification', 'POST', '/api/sources/my-src/pending-verification/adopt'],
    ['rotateSourceSecret', 'POST', '/api/sources/my-src/rotate-secret'],
  ] as const)('%s -> %s %s', async (fn, method, path) => {
    const api = await import('./api.js');
    respond({});
    await (api[fn] as (id: string) => Promise<unknown>)('my-src');
    expect(call()).toMatchObject({ method, url: `https://api.example.test${path}` });
  });
});

describe('provider catalog', () => {
  it('is fetched without credentials', async () => {
    const api = await import('./api.js');
    respond({ providers: [], categories: [], total: 0 });
    await api.getProviderCatalog();
    const c = call();
    expect(c.url).toBe('https://api.example.test/api/catalog/providers');
    expect(c.headers?.Authorization).toBeUndefined();
  });

  it('detail encodes the id', async () => {
    const api = await import('./api.js');
    respond({ provider: {} });
    await api.getProviderCatalogEntry('mollie-nextgen');
    expect(call().url).toBe('https://api.example.test/api/catalog/providers/mollie-nextgen');
  });
});

// Connected Sources (api/src/routes/sources.ts: connectSourceSchema / updateConnectionSchema are .strict()).
describe('source connection', () => {
  const KEY = 'rk_test_FAKE-qz7Xv-Wq4mJ-9dLr-T2c8';
  const connection = { id: 'c1', provider: 'stripe', status: 'active', credentialHint: 'rk_test_…WXYZ' };

  it.each([
    ['getSourceConnection', 'GET', '/api/sources/my-src/connection'],
    ['disconnectSource', 'DELETE', '/api/sources/my-src/connection'],
    ['runSourceRecovery', 'POST', '/api/sources/my-src/connection/reconcile'],
    ['listSourceRecoveryItems', 'GET', '/api/sources/my-src/connection/items'],
  ] as const)('%s -> %s %s', async (fn, method, path) => {
    const api = await import('./api.js');
    respond({});
    await (api[fn] as (id: string) => Promise<unknown>)('my-src');
    expect(call()).toMatchObject({ method, url: `https://api.example.test${path}`, body: undefined });
  });

  it('encodes the source id', async () => {
    const api = await import('./api.js');
    respond({ connection: null });
    await api.getSourceConnection('a/../b');
    expect(call().url).toBe('https://api.example.test/api/sources/a%2F..%2Fb/connection');
  });

  it('connectSource PUTs only the fields given', async () => {
    const api = await import('./api.js');
    respond({ connection, warnings: [] }, 201);
    respond({ connection, warnings: ['w'] }, 201);
    await api.connectSource('pay', { provider: 'stripe', credential: KEY });
    const res = await api.connectSource('gh', { provider: 'github', credential: KEY, events: ['push'], githubRepository: 'o/r' });
    expect(call(0)).toMatchObject({ method: 'PUT', url: 'https://api.example.test/api/sources/pay/connection' });
    expect(call(0).body).toEqual({ provider: 'stripe', credential: KEY });
    expect(call(1).body).toEqual({ provider: 'github', credential: KEY, events: ['push'], githubRepository: 'o/r' });
    expect(res.data).toEqual({ connection, warnings: ['w'] });
  });

  it('updateSourceConnection PATCHes only the fields given', async () => {
    const api = await import('./api.js');
    respond({ connection });
    respond({ connection });
    await api.updateSourceConnection('pay', { reconcileEnabled: false });
    await api.updateSourceConnection('pay', { credential: KEY, reconcileEnabled: true });
    expect(call(0)).toMatchObject({ method: 'PATCH', url: 'https://api.example.test/api/sources/pay/connection', body: { reconcileEnabled: false } });
    expect(call(0).body).not.toHaveProperty('credential');
    expect(call(1).body).toEqual({ credential: KEY, reconcileEnabled: true });
  });

  it('listSourceRecoveryItems sends status and limit', async () => {
    const api = await import('./api.js');
    respond({ items: [] });
    await api.listSourceRecoveryItems('pay', { status: 'gave_up', limit: 10 });
    expect(call().url).toBe('https://api.example.test/api/sources/pay/connection/items?status=gave_up&limit=10');
  });

  it('keeps code, reason and retryAfter from the error body', async () => {
    const api = await import('./api.js');
    respond({ error: 'Recovery ran recently', code: 'RECONCILE_REFUSED', reason: 'too_soon' }, 409);
    respond({ error: 'Too many connect attempts', code: 'RATE_LIMITED', retryAfter: 2220 }, 429);
    const run = await api.runSourceRecovery('pay');
    const connect = await api.connectSource('pay', { provider: 'stripe', credential: KEY });
    expect(run).toMatchObject({ status: 409, code: 'RECONCILE_REFUSED', reason: 'too_soon', error: 'Recovery ran recently' });
    expect(connect).toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfter: 2220 });
  });

  it('leaves reason and retryAfter off when the body has none', async () => {
    const api = await import('./api.js');
    respond({ error: 'Source not found' }, 404);
    const res = await api.getSourceConnection('nope');
    expect(res).not.toHaveProperty('reason');
    expect(res).not.toHaveProperty('retryAfter');
  });

  describe('is sent once (the client never retries)', () => {
    it.each([
      ['503 CONNECT_OUTCOME_UNKNOWN', () => respond({ error: 'unknown', code: 'CONNECT_OUTCOME_UNKNOWN' }, 503)],
      ['502 without a JSON body', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 502, text: async () => '<html>Bad gateway</html>' })],
      ['a network error', () => fetchMock.mockRejectedValueOnce(new Error('fetch failed'))],
      ['429 RATE_LIMITED', () => respond({ error: 'slow down', code: 'RATE_LIMITED', retryAfter: 60 }, 429)],
    ])('connect after %s', async (_label, fail) => {
      const api = await import('./api.js');
      fail();
      respond({ connection, warnings: [] }, 201); // would be taken by a retry
      const res = await api.connectSource('pay', { provider: 'stripe', credential: KEY });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.error).toBeTruthy();
    });

    it('a key update after a 503', async () => {
      const api = await import('./api.js');
      respond({ error: 'unavailable' }, 503);
      respond({ connection });
      await api.updateSourceConnection('pay', { credential: KEY });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('getSourceConnection after a 503 too', async () => {
      const api = await import('./api.js');
      respond({ error: 'unavailable' }, 503);
      respond({ connection });
      const res = await api.getSourceConnection('pay');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(503);
    });
  });

  describe('never puts the key in an error', () => {
    it('scrubs a server error that echoes it (message and details)', async () => {
      const api = await import('./api.js');
      respond({ error: `bad key ${KEY}`, code: 'INVALID_CREDENTIAL', details: { fieldErrors: { credential: [`got ${KEY}`] } } }, 400);
      const res = await api.connectSource('pay', { provider: 'stripe', credential: KEY });
      expect(res.error).not.toContain(KEY);
      expect(res.error).toContain('[redacted]');
      expect(JSON.stringify(res)).not.toContain(KEY);
      expect(res.code).toBe('INVALID_CREDENTIAL');
    });

    it('scrubs a network error message', async () => {
      const api = await import('./api.js');
      fetchMock.mockRejectedValueOnce(new Error(`socket hang up while sending ${KEY}`));
      const res = await api.updateSourceConnection('pay', { credential: KEY });
      expect(JSON.stringify(res)).not.toContain(KEY);
    });
  });
});
