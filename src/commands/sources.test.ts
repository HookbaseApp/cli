import { describe, it, expect, vi, beforeEach } from 'vitest';

// Command-level behaviour of the secret flows, with the API module and prompts mocked.

const api = {
  getSource: vi.fn(),
  getSources: vi.fn(),
  createSource: vi.fn(),
  updateSource: vi.fn(),
  rotateSourceSecret: vi.fn(),
  revealSourceSecret: vi.fn(),
  getSourceVerifyToken: vi.fn(),
  rotateSourceVerifyToken: vi.fn(),
  getSourcePendingVerification: vi.fn(),
  adoptSourcePendingVerification: vi.fn(),
  getProviderCatalog: vi.fn(),
  getProviderCatalogEntry: vi.fn(),
};
vi.mock('../lib/api.js', () => api);

const prompts = {
  input: vi.fn(),
  confirm: vi.fn(),
  select: vi.fn(),
  number: vi.fn(),
  password: vi.fn(),
  search: vi.fn(),
};
vi.mock('@inquirer/prompts', () => prompts);

vi.mock('../lib/requireAuth.js', () => ({ requireAuth: () => {} }));
vi.mock('../lib/config.js', () => ({
  getCurrentOrg: () => ({ id: 'org1', slug: 'acme' }),
  getApiUrl: () => 'https://api.example.test',
}));
const askAdvanced = vi.hoisted(() => ({ fn: async (): Promise<boolean> => false }));
vi.mock('../lib/advanced.js', () => ({
  askAdvanced: () => askAdvanced.fn(),
  gatedPrompt: async () => {},
  ensureFeature: () => true,
  loadFeatures: async () => {},
}));

const out: string[] = [];
const spinner = { succeed: vi.fn(), fail: vi.fn(), stop: vi.fn() };
vi.mock('../lib/logger.js', () => {
  const rec = (m: string) => { out.push(m); };
  const id = (m: string) => m;
  return {
    success: rec, error: rec, warn: rec, info: rec, log: rec, dim: rec,
    bold: id, green: id, red: id, yellow: id, blue: id, cyan: id, dimText: id,
    spinner: () => spinner,
    table: (headers: string[], rows: string[][]) => { out.push(headers.join(' | ')); for (const r of rows) out.push(r.join(' | ')); },
    box: (title: string, content: string) => { out.push(`[${title}]\n${content}`); },
  };
});

const sources = await import('./sources.js');
const text = () => out.join('\n');

function catalog(...providers: Array<{ id: string; name: string; hookbaseProvider: string; secretSource?: string; secretAfterRegistration?: boolean }>) {
  api.getProviderCatalog.mockResolvedValue({
    status: 200,
    data: {
      providers: providers.map((p) => ({
        ...p,
        category: 'x', description: '', icon: '', eventTypeCount: 0, hasSignatureVerification: true, hasIpRanges: false,
        signatureVerification: p.secretSource
          ? { supported: true, secretSource: p.secretSource, secretLabel: 'Signing secret', ...(p.secretAfterRegistration ? { secretAfterRegistration: true } : {}) }
          : null,
      })),
    },
  });
}

beforeEach(() => {
  askAdvanced.fn = async () => false;
  out.length = 0;
  for (const fn of [...Object.values(api), ...Object.values(prompts)]) fn.mockReset();
  api.getProviderCatalogEntry.mockResolvedValue({ error: 'not found', status: 404 });
});

describe('sources rotate-secret', () => {
  it('refuses a vendor-issued secret without calling the API or prompting', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'pay', provider: 'stripe' } } });
    catalog({ id: 'stripe', name: 'Stripe', hookbaseProvider: 'stripe', secretSource: 'provider' });
    await sources.sourcesRotateSecretCommand('pay', {});
    expect(api.rotateSourceSecret).not.toHaveBeenCalled();
    expect(prompts.confirm).not.toHaveBeenCalled();
    expect(text()).toContain('Stripe issues its own signing secret');
    expect(text()).toContain('400');
  });

  it('rotates an operator secret and tells the user to update the vendor', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'gh', provider: 'github' } } });
    catalog({ id: 'github', name: 'GitHub', hookbaseProvider: 'github', secretSource: 'operator' });
    api.rotateSourceSecret.mockResolvedValue({ status: 200, data: { signingSecret: 'new-secret' } });
    await sources.sourcesRotateSecretCommand('gh', { yes: true });
    expect(api.rotateSourceSecret).toHaveBeenCalledWith('gh');
    expect(text()).toContain('new-secret');
    expect(text()).toContain("GitHub's webhook settings");
  });
});

describe('sources create (non-interactive)', () => {
  it('passes --signing-secret and --verify-token through', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'wa', provider: 'whatsapp', hasSigningSecret: true, signingSecret: 'app-secret', verifyToken: 'vt-123' } } });
    await sources.sourcesCreateCommand({ name: 'WA', provider: 'whatsapp', signingSecret: 'app-secret', verifyToken: 'vt-123' });
    expect(api.createSource).toHaveBeenCalledWith('WA', 'wa', 'whatsapp', expect.objectContaining({ signingSecret: 'app-secret', verifyToken: 'vt-123' }));
    // The user typed the secret: it is not echoed back as a "save this" box, the verify token is.
    expect(text()).not.toContain('Shown once');
    expect(text()).toContain('vt-123');
  });

  it('shows a generated secret once', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'gh', provider: 'github', signingSecret: 'generated-xyz' } } });
    await sources.sourcesCreateCommand({ name: 'gh', provider: 'github' });
    expect(text()).toContain('Shown once');
    expect(text()).toContain('generated-xyz');
  });

  it('notes a secret that arrives after registration', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'notion', provider: 'notion', signingSecret: null, awaitingSigningSecret: true } } });
    await sources.sourcesCreateCommand({ name: 'notion', provider: 'notion' });
    expect(text()).toContain('pending-verification notion');
  });

  it('passes --catalog-provider and shows it in the result', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'sf', provider: 'custom', catalogProvider: 'salesforce', signingSecret: 'gen' } } });
    await sources.sourcesCreateCommand({ name: 'sf', provider: 'custom', catalogProvider: ' salesforce ' });
    expect(api.createSource).toHaveBeenCalledWith('sf', 'sf', 'custom', expect.objectContaining({ catalogProvider: 'salesforce' }));
    expect(text()).toContain('Catalog:  salesforce');
  });

  it('rejects a malformed --catalog-provider before calling the API', async () => {
    await sources.sourcesCreateCommand({ name: 'sf', provider: 'custom', catalogProvider: 'Sales Force' });
    expect(api.createSource).not.toHaveBeenCalled();
    expect(text()).toContain('Invalid --catalog-provider');
  });

  it('get shows the provider connection when there is one', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', name: 'pay', slug: 'pay', provider: 'stripe', isActive: true,
      connection: { provider: 'stripe', status: 'credential_invalid', environment: 'live', reconcileEnabled: true },
    } } });
    await sources.sourcesGetCommand('pay', {});
    expect(text()).toContain('Connection:  stripe credential invalid (live), recovery on');
    expect(text()).toContain('sources connection get pay');
  });

  it('get has no connection line for an unconnected source', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', name: 'x', slug: 'x', provider: 'github', isActive: true, connection: null } } });
    await sources.sourcesGetCommand('x', {});
    expect(text()).not.toContain('Connection:');
  });

  it('list has a Connection column (provider and status)', async () => {
    api.getSources.mockResolvedValue({ status: 200, data: { sources: [
      { id: 's1', name: 'pay', slug: 'pay', provider: 'stripe', isActive: true, connection: { provider: 'stripe', status: 'active', environment: 'live', reconcileEnabled: true } },
      { id: 's2', name: 'gh', slug: 'gh', provider: 'github', isActive: true, connection: null },
    ] } });
    await sources.sourcesListCommand({});
    expect(text()).toContain('ID | Name | Slug | Provider | Secret | Connection | Status | Events | Routes');
    expect(text()).toContain('s1 | pay | pay | stripe | not set | stripe active | active');
    expect(text()).toContain('s2 | gh | gh | github | not set | - | active');
  });

  it('get shows catalogProvider when set', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', name: 'sf', slug: 'sf', provider: 'custom', catalogProvider: 'microsoft-teams', isActive: true } } });
    await sources.sourcesGetCommand('sf', {});
    expect(text()).toContain('Catalog:     microsoft-teams');
  });

  it('accepts any provider string', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'g', provider: 'grafana-hmac' } } });
    await sources.sourcesCreateCommand({ name: 'g', provider: 'grafana-hmac' });
    expect(api.createSource.mock.calls[0][2]).toBe('grafana-hmac');
  });
});

describe('sources create (interactive secret prompt)', () => {
  /** Drive the interactive path: name prompt, auto slug, provider search, transient, confirm. */
  function interactive(provider: string) {
    prompts.input.mockResolvedValueOnce('My Source');
    prompts.confirm.mockResolvedValue(true); // auto slug, then final confirm
    prompts.search.mockResolvedValueOnce(provider);
  }

  it('prompts (required) for a vendor-issued secret', async () => {
    catalog({ id: 'stripe', name: 'Stripe', hookbaseProvider: 'stripe', secretSource: 'provider' });
    interactive('stripe');
    prompts.password.mockResolvedValueOnce('whsec_abc');
    prompts.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'my-source', provider: 'stripe', hasSigningSecret: true } } });
    await sources.sourcesCreateCommand({});
    expect(prompts.password).toHaveBeenCalledTimes(1);
    const validate = prompts.password.mock.calls[0][0].validate as (v: string) => true | string;
    expect(validate('')).not.toBe(true);
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ signingSecret: 'whsec_abc' });
  });

  it('does not prompt for an operator secret', async () => {
    catalog({ id: 'github', name: 'GitHub', hookbaseProvider: 'github', secretSource: 'operator' });
    interactive('github');
    prompts.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'my-source', provider: 'github', signingSecret: 'gen' } } });
    await sources.sourcesCreateCommand({});
    expect(prompts.password).not.toHaveBeenCalled();
    expect(prompts.input).toHaveBeenCalledTimes(1);
    expect(api.createSource.mock.calls[0][3]).not.toHaveProperty('signingSecret');
  });

  it('prompts for a public key', async () => {
    catalog({ id: 'discord', name: 'Discord', hookbaseProvider: 'discord', secretSource: 'public_key' });
    interactive('discord');
    prompts.input.mockResolvedValueOnce('abcdef0123');
    prompts.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'my-source', provider: 'discord', hasSigningSecret: true } } });
    await sources.sourcesCreateCommand({});
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ signingSecret: 'abcdef0123' });
  });

  it('skips built-in keys and says why', async () => {
    catalog({ id: 'wise', name: 'Wise', hookbaseProvider: 'wise', secretSource: 'built_in' });
    interactive('wise');
    prompts.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'my-source', provider: 'wise', verifiesWithoutSecret: true } } });
    await sources.sourcesCreateCommand({});
    expect(prompts.password).not.toHaveBeenCalled();
    expect(text()).toContain('key Hookbase already has');
  });
});

describe('new subcommands', () => {
  it('reveal-secret prints the secret', async () => {
    api.revealSourceSecret.mockResolvedValue({ status: 200, data: { signingSecret: 's3cret' } });
    await sources.sourcesRevealSecretCommand('src', {});
    expect(text()).toContain('s3cret');
  });

  it('pending-verification shows the token and the adopt step', async () => {
    api.getSourcePendingVerification.mockResolvedValue({ status: 200, data: { provider: 'notion', token: 'secret_tok', receivedAt: '2026-10-11T00:00:00Z', clientIp: '1.2.3.4' } });
    await sources.sourcesPendingVerificationCommand('n', {});
    expect(text()).toContain('secret_tok');
    expect(text()).toContain('adopt-verification n');
  });

  it('adopt-verification asks first and honours a no', async () => {
    prompts.confirm.mockResolvedValueOnce(false);
    await sources.sourcesAdoptVerificationCommand('n', {});
    expect(api.adoptSourcePendingVerification).not.toHaveBeenCalled();
  });

  it('adopt-verification --yes skips the prompt', async () => {
    api.adoptSourcePendingVerification.mockResolvedValue({ status: 200, data: { success: true } });
    await sources.sourcesAdoptVerificationCommand('n', { yes: true });
    expect(prompts.confirm).not.toHaveBeenCalled();
    expect(api.adoptSourcePendingVerification).toHaveBeenCalledWith('n');
  });

  it('rotate-verify-token --yes rotates and shows the new token', async () => {
    api.rotateSourceVerifyToken.mockResolvedValue({ status: 200, data: { verifyToken: 'vt-new' } });
    await sources.sourcesRotateVerifyTokenCommand('wa', { yes: true });
    expect(text()).toContain('vt-new');
  });

  it('update sends --signing-secret and --verify-token', async () => {
    api.updateSource.mockResolvedValue({ status: 200, data: { success: true } });
    await sources.sourcesUpdateCommand('wa', { signingSecret: ' new ', verifyToken: '' });
    expect(api.updateSource).toHaveBeenCalledWith('wa', { signingSecret: 'new', verifyToken: '' });
  });
});

describe("secretSource 'either'", () => {
  function interactive(provider: string) {
    prompts.input.mockResolvedValueOnce('My Source');
    prompts.search.mockResolvedValueOnce(provider);
    // auto slug, transient (no), final confirm
    prompts.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  }

  it('asks optionally: a blank answer sends no secret and Hookbase generates one', async () => {
    catalog({ id: 'tally', name: 'Tally', hookbaseProvider: 'tally', secretSource: 'either' });
    interactive('tally');
    prompts.password.mockResolvedValueOnce('');
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'my-source', provider: 'tally', signingSecret: 'gen-tally' } } });
    await sources.sourcesCreateCommand({});
    expect(prompts.password).toHaveBeenCalledTimes(1);
    const { message, validate } = prompts.password.mock.calls[0][0] as { message: string; validate: (v: string) => true | string };
    expect(message).toContain('paste the one Tally issued, or leave blank');
    expect(validate('')).toBe(true);
    expect(api.createSource.mock.calls[0][3]).not.toHaveProperty('signingSecret');
    expect(text()).toContain('gen-tally');
  });

  it('sends a pasted vendor secret', async () => {
    catalog({ id: 'tally', name: 'Tally', hookbaseProvider: 'tally', secretSource: 'either' });
    interactive('tally');
    prompts.password.mockResolvedValueOnce(' vendor-secret ');
    api.createSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'my-source', provider: 'tally', hasSigningSecret: true } } });
    await sources.sourcesCreateCommand({});
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ signingSecret: 'vendor-secret' });
    expect(text()).not.toContain('Shown once');
  });

  it('rotate-secret is allowed', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'forms', provider: 'tally' } } });
    catalog({ id: 'tally', name: 'Tally', hookbaseProvider: 'tally', secretSource: 'either' });
    api.rotateSourceSecret.mockResolvedValue({ status: 200, data: { signingSecret: 'rotated' } });
    await sources.sourcesRotateSecretCommand('forms', { yes: true });
    expect(api.rotateSourceSecret).toHaveBeenCalledWith('forms');
    expect(text()).toContain('rotated');
  });
});

describe('header auth (verificationMethod)', () => {
  const basicPair = Buffer.from('hookbase:generated-password-123').toString('base64');

  it('create --verification-method bearer sends it and shows the token as the exact header', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', slug: 'zap', provider: null, verificationMethod: 'bearer', verificationHeader: null,
      signingSecret: 'tok_generated_0123456789', rejectInvalidSignatures: false,
    } } });
    await sources.sourcesCreateCommand({ name: 'zap', verificationMethod: 'Bearer' });
    const adv = api.createSource.mock.calls[0][3];
    expect(adv).toMatchObject({ verificationMethod: 'bearer' });
    expect(adv).not.toHaveProperty('verificationHeader');
    expect(adv).not.toHaveProperty('signingSecret');
    expect(text()).toContain('[Bearer token]');
    expect(text()).toContain('Shown once');
    expect(text()).toContain('Authorization: Bearer tok_generated_0123456789');
    expect(text()).toContain('Verify:   bearer token');
    expect(text()).toContain('Reject invalid signatures');
  });

  it('create --verification-method header shows <header>: <token>', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', slug: 'acme', provider: 'github', verificationMethod: 'header', verificationHeader: 'x-webhook-token',
      signingSecret: 'tok_header_0123456789', rejectInvalidSignatures: true,
    } } });
    await sources.sourcesCreateCommand({ name: 'acme', provider: 'github', verificationMethod: 'header', verificationHeader: ' X-Webhook-Token ' });
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ verificationMethod: 'header', verificationHeader: 'X-Webhook-Token' });
    expect(text()).toContain('X-Webhook-Token: tok_header_0123456789');
    expect(text()).not.toContain('Reject invalid signatures');
  });

  it('create --verification-method basic shows the username, password and header', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', slug: 'erp', provider: null, verificationMethod: 'basic', verificationHeader: null, signingSecret: basicPair,
    } } });
    await sources.sourcesCreateCommand({ name: 'erp', verificationMethod: 'basic' });
    expect(text()).toContain('Username: hookbase');
    expect(text()).toContain('Password: generated-password-123');
    expect(text()).toContain(`Authorization: Basic ${basicPair}`);
    // No rejectInvalidSignatures on the reply: no "it's off" hint.
    expect(text()).not.toContain('Reject invalid signatures');
  });

  it('the advanced wizard asks to reject requests without the credential, defaulting to yes', async () => {
    askAdvanced.fn = async () => true;
    prompts.confirm.mockResolvedValueOnce(true); // reject: yes
    prompts.confirm.mockResolvedValue(false); // dedup: no
    api.createSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', slug: 'zap', provider: null, verificationMethod: 'bearer', signingSecret: 'tok_generated_0123456789', rejectInvalidSignatures: true,
    } } });
    await sources.sourcesCreateCommand({ name: 'zap', verificationMethod: 'bearer' });
    const first = prompts.confirm.mock.calls[0][0] as { message: string; default: boolean };
    expect(first.message).toContain('without the right credential');
    expect(first.default).toBe(true);
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ verificationMethod: 'bearer', rejectInvalidSignatures: true });
    expect(text()).not.toContain('Reject invalid signatures');
  });

  it('a "no" in the wizard is sent, and the reply saying off brings the hint', async () => {
    askAdvanced.fn = async () => true;
    prompts.confirm.mockResolvedValue(false);
    api.createSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', slug: 'zap', provider: 'github', verificationMethod: 'bearer', signingSecret: 'tok_generated_0123456789', rejectInvalidSignatures: false,
    } } });
    await sources.sourcesCreateCommand({ name: 'zap', provider: 'github', verificationMethod: 'bearer' });
    expect(prompts.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'Reject requests without the right credential?' }));
    // Asked once: the signature question isn't asked on top of it.
    expect(prompts.confirm.mock.calls.filter((c) => String((c[0] as { message: string }).message).includes('Reject'))).toHaveLength(1);
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ rejectInvalidSignatures: false });
    expect(text()).toContain('"Reject invalid signatures" is off');
  });

  it('a typed credential is sent and not echoed; the header shape is', async () => {
    api.createSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', slug: 'zap', provider: null, verificationMethod: 'bearer', verificationHeader: null,
      signingSecret: 'my-own-token-0123456789', hasSigningSecret: true, signingSecretLast4: '6789',
    } } });
    await sources.sourcesCreateCommand({ name: 'zap', verificationMethod: 'bearer', signingSecret: 'my-own-token-0123456789' });
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ verificationMethod: 'bearer', signingSecret: 'my-own-token-0123456789' });
    expect(text()).not.toContain('Shown once');
    expect(text()).toContain('Credential: set (6789)');
    expect(text()).toContain('Authorization: Bearer <token>');
  });

  it.each([
    [{ verificationMethod: 'token' }, 'Invalid --verification-method "token"'],
    [{ verificationMethod: 'header' }, 'needs --verification-header'],
    [{ verificationMethod: 'bearer', verificationHeader: 'X-Token' }, 'only applies with --verification-method header'],
    [{ verificationHeader: 'X-Token' }, 'only applies with --verification-method header'],
  ])('create refuses %o before any prompt or request', async (flags, message) => {
    await sources.sourcesCreateCommand({ name: 'x', ...flags });
    expect(api.createSource).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();
    expect(text()).toContain(message);
  });

  it('interactive create with a header method skips the provider secret prompt', async () => {
    catalog({ id: 'stripe', name: 'Stripe', hookbaseProvider: 'stripe', secretSource: 'provider' });
    prompts.input.mockResolvedValueOnce('My Source');
    prompts.search.mockResolvedValueOnce('stripe');
    prompts.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    api.createSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', slug: 'my-source', provider: 'stripe', verificationMethod: 'bearer', signingSecret: 'tok_generated_0123456789',
    } } });
    await sources.sourcesCreateCommand({ verificationMethod: 'bearer' });
    expect(prompts.password).not.toHaveBeenCalled();
    expect(api.createSource.mock.calls[0][3]).toMatchObject({ verificationMethod: 'bearer' });
    expect(api.createSource.mock.calls[0][3]).not.toHaveProperty('signingSecret');
    expect(text()).toContain('Hookbase will generate the credential');
    expect(text()).toContain('Authorization: Bearer tok_generated_0123456789');
  });

  it('get shows the method and header; list tags the secret column', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: {
      id: 's1', name: 'acme', slug: 'acme', provider: null, isActive: true,
      verificationMethod: 'header', verificationHeader: 'x-webhook-token', hasSigningSecret: true, signingSecretLast4: 'abcd',
    } } });
    await sources.sourcesGetCommand('acme', {});
    expect(text()).toContain('Verify:      token in the x-webhook-token header');
    expect(text()).toContain('Credential:  set (abcd)');

    out.length = 0;
    api.getSources.mockResolvedValue({ status: 200, data: { sources: [
      { id: 's1', name: 'acme', slug: 'acme', provider: null, isActive: true, verificationMethod: 'header', verificationHeader: 'x-webhook-token', hasSigningSecret: true },
      { id: 's2', name: 'zap', slug: 'zap', provider: 'github', isActive: true, verificationMethod: 'bearer', hasSigningSecret: true },
      { id: 's3', name: 'gh', slug: 'gh', provider: 'github', isActive: true, verificationMethod: 'signature', hasSigningSecret: true },
    ] } });
    await sources.sourcesListCommand({});
    expect(text()).toContain('s1 | acme | acme | none | set (header x-webhook-token)');
    expect(text()).toContain('s2 | zap | zap | github | set (bearer)');
    expect(text()).toContain('s3 | gh | gh | github | set |');
  });

  it('get has no Verify line for a signature source', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', name: 'gh', slug: 'gh', provider: 'github', isActive: true, verificationMethod: 'signature' } } });
    await sources.sourcesGetCommand('gh', {});
    expect(text()).not.toContain('Verify:');
    expect(text()).toContain('Secret:');
  });

  it('update sends --verification-method and --verification-header and says what the sender must send', async () => {
    api.updateSource.mockResolvedValue({ status: 200, data: { success: true } });
    await sources.sourcesUpdateCommand('acme', { verificationMethod: 'header', verificationHeader: 'X-Webhook-Token' });
    expect(api.updateSource).toHaveBeenCalledWith('acme', { verificationMethod: 'header', verificationHeader: 'X-Webhook-Token' });
    expect(text()).toContain('X-Webhook-Token: <token>');
    expect(text()).toContain('reveal-secret acme');
  });

  it('update passes a switch with its new credential through', async () => {
    api.updateSource.mockResolvedValue({ status: 200, data: { success: true } });
    await sources.sourcesUpdateCommand('erp', { verificationMethod: 'basic', signingSecret: 'ci:password-0123456789' });
    expect(api.updateSource).toHaveBeenCalledWith('erp', { verificationMethod: 'basic', signingSecret: 'ci:password-0123456789' });
  });

  it('update leaves a lone --verification-header to the API (it keeps the current method)', async () => {
    api.updateSource.mockResolvedValue({ status: 200, data: { success: true } });
    await sources.sourcesUpdateCommand('acme', { verificationHeader: 'X-Other-Token' });
    expect(api.updateSource).toHaveBeenCalledWith('acme', { verificationHeader: 'X-Other-Token' });
  });

  it.each([
    [{ verificationMethod: 'hmac' }, 'Invalid --verification-method "hmac"'],
    [{ verificationMethod: 'signature', verificationHeader: 'X-Token' }, 'only applies with --verification-method header'],
  ])('update refuses %o without calling the API', async (flags, message) => {
    await sources.sourcesUpdateCommand('acme', flags);
    expect(api.updateSource).not.toHaveBeenCalled();
    expect(text()).toContain(message);
  });

  it('rotate-secret rotates a header-auth credential even for a vendor-issued-secret provider', async () => {
    api.getSource.mockResolvedValue({ status: 200, data: { source: { id: 's1', slug: 'pay', provider: 'stripe', verificationMethod: 'bearer' } } });
    catalog({ id: 'stripe', name: 'Stripe', hookbaseProvider: 'stripe', secretSource: 'provider' });
    api.rotateSourceSecret.mockResolvedValue({ status: 200, data: { signingSecret: 'tok_rotated_0123456789' } });
    await sources.sourcesRotateSecretCommand('pay', { yes: true });
    expect(api.rotateSourceSecret).toHaveBeenCalledWith('pay');
    expect(text()).toContain('Authorization: Bearer tok_rotated_0123456789');
    expect(text()).not.toContain('Stripe issues its own signing secret');
  });
});
