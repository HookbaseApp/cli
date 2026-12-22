import {
  getApiUrl,
  getAuthToken,
  getCurrentOrg,
  getSessionAccessToken,
  getSessionRefreshToken,
  getSessionUser,
  setSession,
  clearSession,
  isAuthenticated,
  hasSession,
} from './config.js';
import { redactSecret } from './redact.js';
import type { ApiFixture } from './testing/fixtureFile.js';
import type { VerificationMethod } from './headerAuth.js';

interface ApiResponse<T> {
  data?: T;
  error?: string;
  /** Machine-readable error code from the API body, when present (e.g. TRANSFORM_ENGINE_UNAVAILABLE). */
  code?: string;
  /** The body's `reason`, when present (e.g. 409 RECONCILE_REFUSED: pending, running, too_soon). */
  reason?: string;
  /** The body's `retryAfter` in seconds, when present (429 RATE_LIMITED, PROVIDER_RATE_LIMITED). */
  retryAfter?: number;
  status: number;
}

/** The error fields a failed request keeps from the response body, besides the message. */
function errorBodyFields(data: Record<string, unknown>): Pick<ApiResponse<never>, 'code' | 'reason' | 'retryAfter'> {
  return {
    code: typeof data.code === 'string' ? data.code : undefined,
    ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
    ...(typeof data.retryAfter === 'number' ? { retryAfter: data.retryAfter } : {}),
  };
}

// Resource routes are mounted twice server-side: org-implicit (/api/<resource>,
// org inferred from the API key) and org-explicit (/api/organizations/:orgId/<resource>).
// A session token isn't scoped to one org the way a key is — the org-access
// middleware requires an explicit orgId in the URL for session/JWT auth — so a
// session-authenticated call has to go through the org-explicit form instead.
// This is every org-scoped prefix the CLI actually calls via request().
const ORG_SCOPED_PATH_PREFIXES = new Set([
  'analytics', 'api-keys', 'audit-logs', 'cron', 'cron-groups', 'deliveries',
  'destinations', 'events', 'filters', 'notification-channels',
  'outbound-messages', 'realtime', 'routes', 'schemas', 'send-event',
  'sources', 'transforms', 'tunnels', 'webhook-applications', 'webhook-endpoints',
]);

function toOrgScopedPath(path: string, orgId: string): string | null {
  const match = path.match(/^\/api\/([a-zA-Z0-9_-]+)(.*)$/);
  if (!match) return null;
  const [, prefix, rest] = match;
  if (!ORG_SCOPED_PATH_PREFIXES.has(prefix)) return null;
  return `/api/organizations/${orgId}/${prefix}${rest}`;
}

/**
 * One HTTP call. It is never retried: a timeout, network error or 5xx comes back to the caller as
 * is, so a non-idempotent call (connecting a source to its provider) can't run twice. The only
 * re-send is sessionRequest()'s after a 401 and a successful token refresh, which the server
 * answered before the route ran.
 */
async function request<T>(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Promise<ApiResponse<T>> {
  const apiUrl = getApiUrl();
  const token = getAuthToken();
  const hasApiKey = !!token && token.startsWith('whr_');

  if (!hasApiKey) {
    if (hasSession()) {
      const org = getCurrentOrg();
      const scopedPath = org ? toOrgScopedPath(path, org.id) : null;
      if (!scopedPath) {
        return {
          error: org
            ? 'This request is not supported with a session login — run "hookbase login" with an API key instead.'
            : 'No organization selected. Run "hookbase org switch <idOrSlug>" first.',
          status: 0,
        };
      }
      return sessionRequest<T>(method, scopedPath, body, extraHeaders);
    }

    return {
      error: 'Not authenticated. Run "hookbase login".',
      status: 0,
    };
  }

  const headers: Record<string, string> = {
    ...extraHeaders,
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  };

  try {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    // Read the body as text first: a non-JSON response (Cloudflare 502/504 HTML,
    // an empty 204) must not throw a JSON-parse error that masks the real status.
    const rawBody = await response.text();
    let data: Record<string, unknown> = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }

    if (!response.ok) {
      let errorMsg =
        (data.error as string) ||
        (data.message as string) ||
        `Request failed (HTTP ${response.status})`;
      if (data.details) {
        errorMsg += ` - ${JSON.stringify(data.details)}`;
      }
      return {
        error: errorMsg,
        ...errorBodyFields(data),
        status: response.status,
      };
    }

    return { data: data as T, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

// ============================================================================
// Auth - API Key verification
// ============================================================================

export interface VerifyApiKeyResponse {
  // GET /auth/me returns exactly one of these two depending on how the request authenticated.
  // An API key (the only credential `hookbase login` accepts) has no user identity of its own —
  // see the `if (apiKey)` branch in api/src/routes/auth.ts — so `user` is absent in that case.
  user?: {
    id: string;
    email: string;
    displayName: string;
  };
  apiKey?: {
    id: string;
    name: string;
    scopes: string[];
  };
  organizations: Array<{
    id: string;
    name: string;
    slug: string;
    plan: string;
  }>;
}

export async function verifyApiKey(apiKey: string): Promise<ApiResponse<VerifyApiKeyResponse>> {
  const apiUrl = getApiUrl();

  try {
    const response = await fetch(`${apiUrl}/api/auth/me`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
    });

    const rawBody = await response.text();
    let data: Record<string, unknown> = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }

    if (!response.ok) {
      return {
        error: (data.error as string) || (data.message as string) || `Invalid API key (HTTP ${response.status})`,
        status: response.status,
      };
    }

    return { data: data as unknown as VerifyApiKeyResponse, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

// ============================================================================
// Platform status (BetterStack, proxied through the API)
// ============================================================================

export interface PlatformStatus {
  overallStatus: string;
  components: Array<{ name: string; status: string }>;
  updatedAt: string;
  statusPageUrl: string;
}

// GET /api/status is public and unauthenticated — no bearer token, so this
// doesn't go through request()/sessionRequest() at all. Works whether or not
// the caller is logged in.
export async function getStatus(): Promise<ApiResponse<PlatformStatus>> {
  const apiUrl = getApiUrl();

  try {
    const response = await fetch(`${apiUrl}/api/status`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });

    const rawBody = await response.text();
    let data: Record<string, unknown> = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }

    if (!response.ok) {
      return {
        error: (data.error as string) || (data.message as string) || `Failed to fetch status (HTTP ${response.status})`,
        status: response.status,
      };
    }

    return { data: data as unknown as PlatformStatus, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

// /api/auth/me accepts either an API key or a session bearer token server-side
// (plain authMiddleware, no requireUserAuth() gate) — so unlike most endpoints,
// this should work with whichever credential the caller actually has.
export async function getMe(): Promise<ApiResponse<VerifyApiKeyResponse>> {
  if (isAuthenticated()) {
    return request<VerifyApiKeyResponse>('GET', '/api/auth/me');
  }
  if (hasSession()) {
    return sessionRequest<VerifyApiKeyResponse>('GET', '/api/auth/me');
  }
  return {
    error: 'Not authenticated. Run "hookbase login".',
    status: 0,
  };
}

// ============================================================================
// Session Auth (device flow) — separate credential set from API-key auth,
// used for features that require a real user session (2FA, org members,
// API key rotation).
// ============================================================================

export interface DeviceAuthStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export async function startDeviceAuth(): Promise<ApiResponse<DeviceAuthStart>> {
  const apiUrl = getApiUrl();

  try {
    const response = await fetch(`${apiUrl}/api/auth/device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    const rawBody = await response.text();
    let data: Record<string, unknown> = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }

    if (!response.ok) {
      return {
        error: (data.error as string) || `Failed to start device auth (HTTP ${response.status})`,
        status: response.status,
      };
    }

    return { data: data as unknown as DeviceAuthStart, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

export interface DeviceTokenResult {
  user: { id: string; email: string; displayName: string; avatarUrl?: string };
  accessToken: string;
  refreshToken: string;
}

export async function pollDeviceToken(deviceCode: string): Promise<ApiResponse<DeviceTokenResult>> {
  const apiUrl = getApiUrl();

  try {
    const response = await fetch(`${apiUrl}/api/auth/device/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode }),
    });

    const rawBody = await response.text();
    let data: Record<string, unknown> = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }

    // Non-terminal "keep polling" state — the caller distinguishes this from
    // a real failure via `status` (428 = authorization_pending).
    if (!response.ok) {
      return {
        error: (data.error as string) || `Device token request failed (HTTP ${response.status})`,
        status: response.status,
      };
    }

    return { data: data as unknown as DeviceTokenResult, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

export async function refreshSession(): Promise<boolean> {
  const refreshToken = getSessionRefreshToken();
  if (!refreshToken) return false;

  const apiUrl = getApiUrl();

  try {
    const response = await fetch(`${apiUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });

    if (!response.ok) return false;

    const data = await response.json() as { accessToken: string; refreshToken: string };
    if (!data.accessToken || !data.refreshToken) return false;

    // Preserve the currently-stored session user identity; the refresh
    // response doesn't repeat it.
    const user = getSessionUser();
    if (!user) return false;

    setSession(data.accessToken, data.refreshToken, user);
    return true;
  } catch {
    return false;
  }
}

export async function sessionRequest<T>(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Promise<ApiResponse<T>> {
  const apiUrl = getApiUrl();
  let token = getSessionAccessToken();

  if (!token) {
    return {
      error: 'Not logged in with a session. Run "hookbase login" first.',
      status: 0,
    };
  }

  const doFetch = async (bearerToken: string) => {
    return fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        ...extraHeaders,
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${bearerToken}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  };

  try {
    let response = await doFetch(token);

    if (response.status === 401) {
      const refreshed = await refreshSession();
      if (refreshed) {
        token = getSessionAccessToken()!;
        response = await doFetch(token);
      } else {
        clearSession();
        return {
          error: 'Session expired. Run "hookbase session login" again.',
          status: 401,
        };
      }
    }

    const rawBody = await response.text();
    let data: Record<string, unknown> = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }

    if (!response.ok) {
      if (response.status === 401) {
        clearSession();
        return {
          error: 'Session expired. Run "hookbase session login" again.',
          status: 401,
        };
      }
      let errorMsg =
        (data.error as string) ||
        (data.message as string) ||
        `Request failed (HTTP ${response.status})`;
      if (data.details) {
        errorMsg += ` - ${JSON.stringify(data.details)}`;
      }
      return { error: errorMsg, ...errorBodyFields(data), status: response.status };
    }

    return { data: data as T, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

// ============================================================================
// API Keys
// ============================================================================

export interface ApiKey {
  id: string;
  name: string;
  key?: string; // Full key, only returned on creation
  keyPrefix: string;
  scopes: string[];
  lastUsedAt: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface CreateApiKeyResponse {
  apiKey: ApiKey;
}

export async function listApiKeys(): Promise<ApiResponse<{ apiKeys: ApiKey[] }>> {

  return request<{ apiKeys: ApiKey[] }>('GET', `/api/api-keys`);
}

// Creating an API key requires a real user session (api/src/routes/apiKeys.ts:
// requireUserAuth() — key minting stays human-only, an API key can't spawn
// another one). Org resolution for a session request needs the explicit
// :orgId path param (JWT auth has no apiKeyInfo for orgAccessMiddleware to
// infer the org from), so this goes through the org-scoped route.
export async function createApiKey(
  name: string,
  scopes: string[] = ['read', 'write', 'delete'],
  expiresInDays?: number
): Promise<ApiResponse<CreateApiKeyResponse>> {
  const org = getCurrentOrg();
  if (!org) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }

  return sessionRequest<CreateApiKeyResponse>('POST', `/api/organizations/${org.id}/api-keys`, {
    name,
    scopes,
    // Server reads `expiresIn` in seconds, not days.
    expiresIn: expiresInDays ? expiresInDays * 24 * 60 * 60 : undefined,
  });
}

export async function revokeApiKey(keyId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/api-keys/${keyId}`);
}

export async function rotateApiKeySecret(keyId: string): Promise<ApiResponse<CreateApiKeyResponse>> {
  const org = getCurrentOrg();
  if (!org) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }

  return sessionRequest<CreateApiKeyResponse>('POST', `/api/organizations/${org.id}/api-keys/${keyId}/rotate-secret`);
}

// ============================================================================
// Organization Members (requires a session login — org membership is a
// human-only concept server-side, api/src/routes/organizations.ts)
// ============================================================================

function resolveOrgId(explicitOrgId?: string): string | null {
  if (explicitOrgId) return explicitOrgId;
  return getCurrentOrg()?.id || null;
}

export interface OrgMember {
  id: string;
  email: string;
  displayName: string | null;
  avatarUrl: string | null;
  role: string;
  createdAt: string;
  membershipId: string;
}

export async function getOrgMembers(orgId?: string): Promise<ApiResponse<{ members: OrgMember[] }>> {
  const id = resolveOrgId(orgId);
  if (!id) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }
  return sessionRequest<{ members: OrgMember[] }>('GET', `/api/organizations/${id}/members`);
}

export async function updateOrgMemberRole(
  userId: string,
  role: string,
  orgId?: string
): Promise<ApiResponse<{ success: boolean }>> {
  const id = resolveOrgId(orgId);
  if (!id) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }
  return sessionRequest<{ success: boolean }>('PATCH', `/api/organizations/${id}/members/${userId}`, { role });
}

export async function removeOrgMember(userId: string, orgId?: string): Promise<ApiResponse<{ success: boolean }>> {
  const id = resolveOrgId(orgId);
  if (!id) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }
  return sessionRequest<{ success: boolean }>('DELETE', `/api/organizations/${id}/members/${userId}`);
}

export interface OrgInvite {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
  createdAt?: string;
  invitedByName?: string | null;
  emailSent?: boolean;
}

export async function inviteOrgMember(
  email: string,
  role: string,
  orgId?: string
): Promise<ApiResponse<{ invite: OrgInvite }>> {
  const id = resolveOrgId(orgId);
  if (!id) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }
  return sessionRequest<{ invite: OrgInvite }>('POST', `/api/organizations/${id}/invites`, { email, role });
}

export async function listOrgInvites(orgId?: string): Promise<ApiResponse<{ invites: OrgInvite[] }>> {
  const id = resolveOrgId(orgId);
  if (!id) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }
  return sessionRequest<{ invites: OrgInvite[] }>('GET', `/api/organizations/${id}/invites`);
}

export async function deleteOrgInvite(inviteId: string, orgId?: string): Promise<ApiResponse<{ success: boolean }>> {
  const id = resolveOrgId(orgId);
  if (!id) {
    return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
  }
  return sessionRequest<{ success: boolean }>('DELETE', `/api/organizations/${id}/invites/${inviteId}`);
}

// ============================================================================
// Sources
// ============================================================================

export interface Source {
  id: string;
  name: string;
  slug: string;
  provider: string | null;
  description?: string;
  /**
   * How requests are checked (0154, lib/headerAuth.ts): the provider's 'signature', or a static
   * credential (the signing secret) in a header. Always on reads from 0154 on; absent from older
   * deployments, which read as 'signature'.
   */
  verificationMethod?: VerificationMethod;
  /** The header a 'header' source reads its token from (stored lowercase); null otherwise. */
  verificationHeader?: string | null;
  /** The secret itself is never on a read: these are its masked form (GET / and GET /:id). */
  hasSigningSecret?: boolean;
  signingSecretLast4?: string | null;
  /** No secret is set and only the vendor can issue one (e.g. Stripe, or Asana/Notion after registration). */
  awaitingSigningSecret?: boolean;
  /** Verified with a key Hookbase already has (Wise's published key, AWS SNS certificates). */
  verifiesWithoutSecret?: boolean;
  /** Create reply only: the full secret, shown once (null when there is none to show). */
  signingSecret?: string | null;
  /** Create reply only, Meta providers (WhatsApp): the verify token Meta checks at registration. */
  verifyToken?: string;
  ingestUrl?: string;
  rejectInvalidSignatures?: boolean;
  reject_invalid_signatures?: boolean;
  rate_limit_per_minute?: number;
  isActive?: boolean;
  is_active?: number;
  eventCount?: number;
  event_count?: number;
  routeCount?: number;
  route_count?: number;
  transientMode?: boolean;
  transient_mode?: number;
  allowedMethods?: string[];
  allowed_methods?: string[];
  /** The provider-catalog entry the source was created for (0142), or null. Set on create only. */
  catalogProvider?: string | null;
  /** Arrays since API #131 (they were JSON strings before). */
  ipAllowlist?: string[];
  ipDenylist?: string[];
  encryptFields?: string[];
  maskFields?: string[];
  /** List and detail: the source's provider connection (Connected Sources), or null when it has none. */
  connection?: SourceConnectionSummary | null;
  created_at?: string;
}

/** Offset-paginated list routes (sources, destinations, routes, transforms, filters) cap
 * `pageSize` at 100 and default it to 20. */
export const MAX_OFFSET_PAGE_SIZE = 100;
/** 50 pages x 100 rows: far beyond any plan limit, but finite if a server never stops. */
export const MAX_OFFSET_PAGES = 50;

interface OffsetPage {
  pagination?: { total?: number; page?: number; pageSize?: number };
}

/** What collectOffsetPages returns under `pagination`. `truncated` is set only when it stopped at
 * MAX_OFFSET_PAGES with rows still left. */
export interface CollectedPagination {
  total: number;
  page: number;
  pageSize: number;
  truncated?: boolean;
}

/**
 * Read every page of an offset-paginated list (`?page=N&pageSize=100`) and return the rows under
 * `key`, so name/slug lookups see the whole list and not just the first page. Stops when the
 * collected count reaches `pagination.total`, or when a page comes back empty or shorter than the
 * page size the server reports using (the requested 100 when it reports none). At MAX_OFFSET_PAGES
 * with rows still left it stops, warns on stderr and sets `pagination.truncated`.
 */
async function collectOffsetPages<K extends string, T>(
  path: string,
  key: K
): Promise<ApiResponse<{ [P in K]: T[] } & { pagination: CollectedPagination }>> {
  const items: T[] = [];
  let total: number | undefined;
  let status = 200;
  let done = false;

  for (let page = 1; page <= MAX_OFFSET_PAGES && !done; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const result = await request<OffsetPage & Record<K, T[]>>(
      'GET',
      `${path}${sep}page=${page}&pageSize=${MAX_OFFSET_PAGE_SIZE}`
    );
    if (result.error) {
      return { error: result.error, code: result.code, status: result.status };
    }
    status = result.status;
    const rows = (result.data?.[key] ?? []) as T[];
    items.push(...rows);
    const reported = result.data?.pagination;
    if (typeof reported?.total === 'number') total = reported.total;
    // A server that pages smaller than asked still has more after a page of its own size.
    const pageSize = typeof reported?.pageSize === 'number' && reported.pageSize > 0
      ? reported.pageSize
      : MAX_OFFSET_PAGE_SIZE;

    done = rows.length === 0 || rows.length < pageSize || (total !== undefined && items.length >= total);
  }

  const truncated = !done;
  if (truncated) {
    process.stderr.write(
      `Warning: ${path} has more than ${items.length} rows${total !== undefined ? ` (${total} reported)` : ''}; ` +
      `only the first ${items.length} were read.\n`
    );
  }

  return {
    data: {
      [key]: items,
      pagination: { total: total ?? items.length, page: 1, pageSize: items.length, ...(truncated ? { truncated } : {}) },
    } as { [P in K]: T[] } & { pagination: CollectedPagination },
    status,
  };
}

/** HTTP verbs an ingest endpoint can be restricted to. OPTIONS is excluded: CORS preflight is
 * answered before ingest runs, so it is never gateable. */
export type IngestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';

export async function getSources(): Promise<ApiResponse<{ sources: Source[] }>> {
  return collectOffsetPages<'sources', Source>('/api/sources', 'sources');
}

export async function getSource(sourceId: string): Promise<ApiResponse<{ source: Source }>> {

  return request<{ source: Source }>('GET', `/api/sources/${sourceId}`);
}

export async function createSource(
  name: string,
  slug: string,
  provider?: string,
  options?: {
    description?: string;
    signingSecret?: string;
    /** Meta providers (WhatsApp) only; the API generates one when omitted. */
    verifyToken?: string;
    rejectInvalidSignatures?: boolean;
    rateLimitPerMinute?: number;
    ipFilterMode?: 'none' | 'allowlist' | 'denylist' | 'both';
    ipAllowlist?: string[];
    ipDenylist?: string[];
    encryptFields?: string[];
    maskFields?: string[];
    dedupEnabled?: boolean;
    dedupStrategy?: string;
    dedupWindowHours?: number;
    dedupCustomHeader?: string;
    transientMode?: boolean;
    allowedMethods?: string[];
    /** Provider-catalog entry id (e.g. salesforce). Create-only; the API 400s an unknown id. */
    catalogProvider?: string;
    /** Header auth (0154). Omitted = 'signature'. A header method with no signingSecret gets a generated credential. */
    verificationMethod?: VerificationMethod;
    /** Required with verificationMethod 'header' only; the API 400s it with any other method. */
    verificationHeader?: string;
  }
): Promise<ApiResponse<{ source: Source }>> {

  const body: Record<string, unknown> = {
    name,
    slug,
    description: options?.description,
    signingSecret: options?.signingSecret,
    verifyToken: options?.verifyToken,
    rejectInvalidSignatures: options?.rejectInvalidSignatures,
    rateLimitPerMinute: options?.rateLimitPerMinute,
    ipFilterMode: options?.ipFilterMode,
    ipAllowlist: options?.ipAllowlist,
    ipDenylist: options?.ipDenylist,
    encryptFields: options?.encryptFields,
    maskFields: options?.maskFields,
    dedupEnabled: options?.dedupEnabled,
    dedupStrategy: options?.dedupStrategy,
    dedupWindowHours: options?.dedupWindowHours,
    dedupCustomHeader: options?.dedupCustomHeader,
    transientMode: options?.transientMode,
    allowedMethods: options?.allowedMethods,
    catalogProvider: options?.catalogProvider,
    verificationMethod: options?.verificationMethod,
    verificationHeader: options?.verificationHeader,
  };

  // Only include provider if it's a valid value (not empty)
  if (provider && provider.length > 0) {
    body.provider = provider;
  }

  return request<{ source: Source }>('POST', `/api/sources`, body);
}

export async function updateSource(
  sourceId: string,
  data: {
    name?: string;
    /** null removes the provider (no signature verification). */
    provider?: string | null;
    description?: string;
    isActive?: boolean;
    /** null clears it. */
    signingSecret?: string | null;
    /** Meta providers (WhatsApp) only; '' or null makes the API generate a fresh one. */
    verifyToken?: string | null;
    rejectInvalidSignatures?: boolean;
    rateLimitPerMinute?: number;
    transientMode?: boolean;
    allowedMethods?: string[];
    /**
     * Header auth (0154). Moving between 'signature' and a header method, or into or out of
     * 'basic', needs signingSecret in the same update; bearer <-> header keeps the token.
     */
    verificationMethod?: VerificationMethod;
    /** The header a 'header' source reads; the API 400s it with any other method. */
    verificationHeader?: string | null;
  }
): Promise<ApiResponse<{ success: boolean }>> {

  // PATCH answers {success:true} only — read the source back with getSource() for its new state.
  return request<{ success: boolean }>('PATCH', `/api/sources/${sourceId}`, {
    name: data.name,
    provider: data.provider,
    description: data.description,
    isActive: data.isActive,
    signingSecret: data.signingSecret,
    verifyToken: data.verifyToken,
    rejectInvalidSignatures: data.rejectInvalidSignatures,
    rateLimitPerMinute: data.rateLimitPerMinute,
    transientMode: data.transientMode,
    allowedMethods: data.allowedMethods,
    verificationMethod: data.verificationMethod,
    verificationHeader: data.verificationHeader,
  });
}

export async function deleteSource(sourceId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/sources/${sourceId}`);
}

export async function rotateSourceSecret(sourceId: string): Promise<ApiResponse<{ signingSecret: string }>> {
  return request<{ signingSecret: string }>('POST', `/api/sources/${sourceId}/rotate-secret`);
}

/** The full signing secret. 404 when the source has none. Write-scope keys only. */
export async function revealSourceSecret(sourceId: string): Promise<ApiResponse<{ signingSecret: string | null }>> {
  return request<{ signingSecret: string | null }>('GET', `/api/sources/${sourceId}/reveal-secret`);
}

/** Meta (WhatsApp) verify token. 400 for any provider that has none. */
export async function getSourceVerifyToken(sourceId: string): Promise<ApiResponse<{ verifyToken: string }>> {
  return request<{ verifyToken: string }>('GET', `/api/sources/${sourceId}/verify-token`);
}

export async function rotateSourceVerifyToken(sourceId: string): Promise<ApiResponse<{ verifyToken: string }>> {
  return request<{ verifyToken: string }>('POST', `/api/sources/${sourceId}/rotate-verify-token`);
}

export interface PendingVerification {
  provider: string;
  token: string;
  receivedAt: string;
  clientIp: string | null;
}

/** A verification token the vendor delivered to the ingest URL (Notion). 404 when none waits. */
export async function getSourcePendingVerification(sourceId: string): Promise<ApiResponse<PendingVerification>> {
  return request<PendingVerification>('GET', `/api/sources/${sourceId}/pending-verification`);
}

/** Make the pending verification token this source's signing secret. */
export async function adoptSourcePendingVerification(sourceId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('POST', `/api/sources/${sourceId}/pending-verification/adopt`);
}

// ----------------------------------------------------------------------------
// Connected Sources: /api/sources/:sourceId/connection (api/src/routes/sources.ts). Hookbase
// registers the provider's webhook with an API key and recovers events the provider failed to
// deliver. The key is sent only by connectSource / updateSourceConnection and is never returned.
// ----------------------------------------------------------------------------

/** Providers a source can be connected to. */
export const CONNECTION_PROVIDERS = ['stripe', 'github', 'paddle'] as const;
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];

/** Connection statuses. Open-ended in the types, like the other status enums. */
export const CONNECTION_STATUSES = ['pending', 'active', 'error', 'credential_invalid'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** Recovery ledger item statuses (the `status` filter of GET /connection/items). */
export const RECOVERY_ITEM_STATUSES = ['pending', 'recovered', 'gave_up'] as const;
export type RecoveryItemStatus = (typeof RECOVERY_ITEM_STATUSES)[number];

/** How recovery got an event to the source: self_ingest (Stripe), redelivery (GitHub), replay (Paddle). */
export type RecoveryMethod = 'self_ingest' | 'redelivery' | 'replay';

/** What GET /sources and GET /sources/:id show about a source's connection. */
export interface SourceConnectionSummary {
  provider: ConnectionProvider | (string & {});
  status: ConnectionStatus | (string & {});
  environment: string;
  reconcileEnabled: boolean;
}

/** The result of one recovery run (`lastRun` on a connection). */
export interface RecoveryRun {
  startedAt: string;
  finishedAt: string;
  /** Events the provider listed as not delivered. */
  found: number;
  /** Events the source turned out to have received after all. */
  alreadyReceived: number;
  /** Events that reached the source. */
  recovered: number;
  /** Redeliveries (GitHub) and replays (Paddle) requested. */
  requested: number;
  gaveUp: number;
  /** More to scan: the next run is due within 2 minutes instead of 15. */
  behind: boolean;
  /** caught_up, behind, rate_limited, credential_invalid, provider_error, needs_action, ... */
  stoppedReason: string;
  /** Stripe only: the scan skipped events from before this time (past the lookback window). */
  droppedBefore?: string;
}

/** GET /sources/:id/connection. The key itself is never returned: only `credentialHint`. */
export interface SourceConnection {
  id: string;
  provider: ConnectionProvider | (string & {});
  /** live or test (Stripe), live (GitHub), live or sandbox (Paddle). */
  environment: string;
  status: ConnectionStatus | (string & {});
  /** The key's prefix and last 4 characters, e.g. "rk_live_…a1b2". */
  credentialHint: string;
  credentialExpiresAt: string | null;
  /** "Stripe (live mode)", the GitHub "owner/repo" or organization, "Paddle (sandbox)". */
  accountLabel: string | null;
  /** The provider's id for the webhook Hookbase created. */
  remoteId: string | null;
  /** ["*"] for every event. */
  events: string[];
  priorSourceSettings: Record<string, unknown> | null;
  githubTarget: { kind: 'repo' | 'org' | (string & {}); owner?: string; repo?: string; org?: string } | null;
  reconcileEnabled: boolean;
  running: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRun: RecoveryRun | null;
  lastError: string | null;
  consecutiveFailures: number;
  recoveredTotal: number;
  createdAt: string;
  updatedAt: string;
}

/** An event recovery found missing (the recovery ledger). */
export interface RecoveryItem {
  providerEventId: string;
  method: RecoveryMethod | (string & {});
  status: RecoveryItemStatus | (string & {});
  attempts: number;
  /** The provider's id for the delivery (GitHub) or notification (Paddle) retried. null for Stripe. */
  providerRef: string | null;
  /** The Hookbase event it arrived as, when known. */
  eventId: string | null;
  firstSeenAt: string;
  lastAttemptAt: string | null;
  recoveredAt: string | null;
}

/** `event.recovery` on GET /events/:id: how recovery got the event to its source. */
export interface EventRecovery {
  method: RecoveryMethod | (string & {});
  recoveredAt: string;
}

export interface ConnectSourceInput {
  provider: ConnectionProvider;
  /** The provider API key. Sent once, never logged; scrubbed from any error message. */
  credential: string;
  /** Provider event names; omit (or ["*"]) for every event. */
  events?: string[];
  /** GitHub only, exactly one of these two: "owner/repo", or an organization name. */
  githubRepository?: string;
  githubOrganization?: string;
}

/** 201 from PUT /connection. `warnings` lists anything to fix at the provider or on the source. */
export interface ConnectSourceResult {
  connection: SourceConnection;
  warnings: string[];
}

/** 200 from DELETE /connection. A provider failure doesn't fail the disconnect. */
export interface DisconnectSourceResult {
  success: boolean;
  /** The provider's webhook is gone (or was already). */
  remoteRemoved: boolean;
  /** It couldn't be removed now; Hookbase keeps trying in the background. */
  retrying: boolean;
  /** What happened to the webhook when it wasn't removed. null when it was. */
  message: string | null;
}

/** A response whose error text can't contain `credential`, whatever the server sent (or a network
 * error said). `code`, `reason` and `retryAfter` are server enums and numbers, kept as they are. */
function withoutCredential<T>(result: ApiResponse<T>, credential: string | undefined): ApiResponse<T> {
  if (!credential || result.error === undefined) return result;
  return { ...result, error: redactSecret(result.error, credential) };
}

function connectionPath(sourceId: string, rest = ''): string {
  return `/api/sources/${encodeURIComponent(sourceId)}/connection${rest}`;
}

/** The source's connection, or `connection: null` when it isn't connected. */
export async function getSourceConnection(sourceId: string): Promise<ApiResponse<{ connection: SourceConnection | null }>> {
  return request<{ connection: SourceConnection | null }>('GET', connectionPath(sourceId));
}

/**
 * Connect the source to its provider (admin/owner; API keys need the write scope). Sent once: the
 * client never retries, so a timeout or 5xx can't register a second webhook or spend another of
 * the 10 connect attempts an hour. On 503 CONNECT_OUTCOME_UNKNOWN, read the connection to see
 * whether it went through.
 */
export async function connectSource(sourceId: string, data: ConnectSourceInput): Promise<ApiResponse<ConnectSourceResult>> {
  const body: Record<string, unknown> = { provider: data.provider, credential: data.credential };
  if (data.events !== undefined) body.events = data.events;
  if (data.githubRepository !== undefined) body.githubRepository = data.githubRepository;
  if (data.githubOrganization !== undefined) body.githubOrganization = data.githubOrganization;
  return withoutCredential(await request<ConnectSourceResult>('PUT', connectionPath(sourceId), body), data.credential);
}

/**
 * Replace the connection's key, turn recovery on or off, or both. A key update shares connect's
 * rate limit and, like connect, is sent once.
 */
export async function updateSourceConnection(
  sourceId: string,
  data: { credential?: string; reconcileEnabled?: boolean }
): Promise<ApiResponse<{ connection: SourceConnection }>> {
  const body: Record<string, unknown> = {};
  if (data.credential !== undefined) body.credential = data.credential;
  if (data.reconcileEnabled !== undefined) body.reconcileEnabled = data.reconcileEnabled;
  return withoutCredential(
    await request<{ connection: SourceConnection }>('PATCH', connectionPath(sourceId), body),
    data.credential
  );
}

/** Delete the provider webhook and the stored key, and stop recovery. The source keeps its settings. */
export async function disconnectSource(sourceId: string): Promise<ApiResponse<DisconnectSourceResult>> {
  return request<DisconnectSourceResult>('DELETE', connectionPath(sourceId));
}

/** Queue a recovery run now (Pro+). 409 RECONCILE_REFUSED carries `reason`. */
export async function runSourceRecovery(sourceId: string): Promise<ApiResponse<{ queued: boolean }>> {
  return request<{ queued: boolean }>('POST', connectionPath(sourceId, '/reconcile'));
}

/** The recovery ledger, newest first. `limit` is 1-100 (server default 50). */
export async function listSourceRecoveryItems(
  sourceId: string,
  options?: { status?: string; limit?: number }
): Promise<ApiResponse<{ items: RecoveryItem[] }>> {
  const params = new URLSearchParams();
  if (options?.status) params.set('status', options.status);
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  const query = params.toString();
  return request<{ items: RecoveryItem[] }>('GET', connectionPath(sourceId, `/items${query ? `?${query}` : ''}`));
}

export async function triggerSource(sourceId: string, data: {
  template?: string;
  providerId?: string;
  eventType?: string;
  customPayload?: unknown;
  customHeaders?: Record<string, string>;
  sign?: boolean;
}): Promise<ApiResponse<{
  success: boolean;
  statusCode: number;
  signed?: boolean;
  signatureHeader?: string | null;
  /** Why signing was skipped or failed (e.g. asymmetric/bespoke schemes Hookbase cannot self-sign). */
  signingError?: string | null;
  payloadSource?: 'catalog' | 'template' | 'generic';
  result: unknown;
  request: { url: string; method: string; headers: Record<string, string>; payload: unknown };
}>> {
  const org = getCurrentOrg();
  if (!org) return { error: 'No organization selected', status: 0 };
  return request('POST', `/api/organizations/${org.id}/testing/sources/${sourceId}/test`, data);
}

export async function getTestTemplates(): Promise<ApiResponse<{
  templates: Array<{ id: string; name: string; headers: Record<string, string>; body: unknown }>;
}>> {
  const org = getCurrentOrg();
  if (!org) return { error: 'No organization selected', status: 0 };
  return request('GET', `/api/organizations/${org.id}/testing/templates`);
}

// ============================================================================
// Plan features (authoritative gating for advanced create flows)
// ============================================================================

export interface OrgFeatures {
  plan: string;
  features: Record<string, boolean>;
  limits: {
    maxSources: number;
    maxDestinations: number;
    maxRoutes: number;
    maxTunnels: number;
    customDomains: number;
  };
}

/** Fetch the plan-gated feature map for the current org. The CLI uses this to
 * decide which advanced options to offer at create time. Returns a 404 against
 * an API too old to have the endpoint — callers degrade gracefully. */
export async function getOrgFeatures(): Promise<ApiResponse<OrgFeatures>> {
  const org = getCurrentOrg();
  if (!org) return { error: 'No organization selected', status: 0 };
  return request<OrgFeatures>('GET', `/api/organizations/${org.id}/features`);
}

// ============================================================================
// Provider Catalog (public, no auth)
// ============================================================================

/**
 * Which side produces a source's credential (api/src/data/provider-catalog.ts):
 * - provider   — the vendor issues it; the user pastes it into Hookbase.
 * - operator   — Hookbase generates it; the user pastes it into the vendor.
 * - either     — the vendor issues one AND accepts one typed in (Tally, Heroku, ...): paste the
 *                vendor's, or leave it blank and Hookbase generates one, as for operator.
 * - public_key — the vendor's public verification key, pasted.
 * - built_in   — Hookbase already has the key; nothing to enter.
 * - none       — the vendor doesn't sign.
 */
export type SecretSource = 'provider' | 'operator' | 'either' | 'public_key' | 'built_in' | 'none';

/** The secret summary on list items. Not on older API deployments — fall back to the detail. */
export interface CatalogSignatureSummary {
  supported: boolean;
  kind?: 'hmac' | 'shared_secret' | 'bespoke' | 'asymmetric';
  secretSource?: SecretSource;
  secretLabel?: string;
  secretPlaceholder?: string;
  secretAfterRegistration?: boolean;
}

export interface CatalogSignatureDetail extends CatalogSignatureSummary {
  algorithm?: string;
  headerName?: string;
  secretLocationHint?: string;
  secretInstruction?: string;
  secretFormat?: 'whsec' | 'basic_auth';
  verifyToken?: { label: string; instruction: string };
}

export interface ProviderCatalogSummary {
  id: string;
  name: string;
  category: string;
  description: string;
  icon: string;
  eventTypeCount: number;
  /** The value to send as a source's `provider` — can differ from the catalog `id`. */
  hookbaseProvider: string;
  hasSignatureVerification: boolean;
  hasIpRanges: boolean;
  signatureVerification?: CatalogSignatureSummary | null;
}

export interface ProviderCatalogDetail {
  id: string;
  name: string;
  hookbaseProvider: string;
  signatureVerification: CatalogSignatureDetail | null;
}

export interface ProviderEventType {
  type: string;
  description: string;
}

/**
 * The catalog routes are public, so they skip request(): that would refuse them under a session
 * login (they aren't org-scoped) and would send a credential the endpoint doesn't need.
 */
async function publicRequest<T>(path: string): Promise<ApiResponse<T>> {
  try {
    const response = await fetch(`${getApiUrl()}${path}`, { method: 'GET' });
    const rawBody = await response.text();
    let data: Record<string, unknown> = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }
    if (!response.ok) {
      return {
        error: (data.error as string) || `Request failed (HTTP ${response.status})`,
        status: response.status,
      };
    }
    return { data: data as T, status: response.status };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Network error', status: 0 };
  }
}

export async function getProviderCatalog(): Promise<ApiResponse<{
  providers: ProviderCatalogSummary[];
  categories: string[];
  total: number;
}>> {
  return publicRequest(`/api/catalog/providers`);
}

export async function getProviderCatalogEntry(providerId: string): Promise<ApiResponse<{
  provider: ProviderCatalogDetail;
}>> {
  return publicRequest(`/api/catalog/providers/${encodeURIComponent(providerId)}`);
}

export async function getProviderEvents(providerId: string): Promise<ApiResponse<{
  providerId: string;
  providerName: string;
  eventTypes: ProviderEventType[];
  samplePayloads: Record<string, object>;
}>> {
  return publicRequest(`/api/catalog/providers/${encodeURIComponent(providerId)}/events`);
}

// ============================================================================
// Destinations
// ============================================================================

/** Every destination type `POST /destinations` accepts (api/src/routes/destinations.ts DESTINATION_TYPES). */
export const DESTINATION_TYPES = [
  'http', 'sqs', 'eventbridge', 'servicebus', 'pubsub', 'oci_queue',
  's3', 'r2', 'gcs', 'azure_blob', 'bridge',
] as const;
export type DestinationType = (typeof DESTINATION_TYPES)[number];

/**
 * A destination's purpose (api/src/utils/shadow.ts DESTINATION_PURPOSES, migration 0153). A shadow
 * destination gets sampled, scrubbed copies instead of deliveries. Set on create, never changed.
 */
export const DESTINATION_PURPOSES = ['live', 'shadow'] as const;
export type DestinationPurpose = (typeof DESTINATION_PURPOSES)[number];

/**
 * A bridge destination's config (api/src/types/warehouse.ts bridgeConfigSchema, strict). The event
 * type is fixed, or read from a payload field and optionally prefixed.
 */
export interface BridgeConfig {
  eventTypeSource: 'fixed' | 'field';
  /** Required when eventTypeSource is fixed; must be an enabled event type. */
  eventType?: string;
  /** Required when eventTypeSource is field: a dot path of at most 5 segments. */
  eventTypeField?: string;
  /** Only with eventTypeSource field: lowercase letters, digits and dots. */
  eventTypePrefix?: string;
  /** Publish only to this outbound application's endpoints. Unset: every subscribed endpoint. */
  applicationId?: string | null;
  /** Also publish events whose sender the source did not verify. Default false. */
  allowUnverifiedSources?: boolean;
}

export interface Destination {
  id: string;
  name: string;
  slug: string;
  url: string;
  method: string;
  headers?: Record<string, string>;
  auth_type: 'none' | 'basic' | 'bearer' | 'api_key' | 'custom_header';
  auth_config?: Record<string, string>;
  timeout_ms?: number;
  // GET responses (list + single) return these flat and camelCase (unlike the
  // nested `throttle: {...}` shape used in create/update request bodies).
  throttleMode?: 'off' | 'rate' | 'concurrency';
  throttleRateLimit?: number | null;
  throttleRateUnit?: 'second' | 'minute' | 'hour' | null;
  throttleMaxConcurrency?: number | null;
  throttleQueueLimit?: number | null;
  mock_mode?: boolean;
  is_active: number;
  delivery_count?: number;
  success_count?: number;
  failure_count?: number;
  route_count?: number;
  created_at?: string;
  // Warehouse, queue and bridge destination fields
  type?: DestinationType;
  /** Warehouse/queue: credentials redacted. Bridge: a BridgeConfig. */
  config?: Record<string, unknown> | string | null;
  batch_size?: number;
  batch_window_seconds?: number;
  field_mapping?: string;
  use_static_ip?: number;
  /** Whether deliveries are signed (HTTP destinations). The secret is only behind reveal-secret. */
  hasSigningSecret?: boolean;
  /** Create response only, HTTP destinations only: the signing secret, shown once. */
  signingSecret?: string | null;
  /** 'live' or 'shadow' on every response; an API from before shadow traffic sends none (read it as live). */
  purpose?: DestinationPurpose;
}

/** `GET /destinations/:id/reveal-secret` and `POST /destinations/:id/rotate-secret`. */
export interface DestinationSigningSecret {
  signingSecret: string;
  /** While the previous secret still signs (after a rotation with a grace period); null otherwise. */
  previousSecretExpiresAt: string | null;
}

/**
 * `POST /destinations/:id/test`. HTTP and warehouse tests send a request and report
 * status/latencyMs/responseBody; a bridge test is a dry run that resolves the event type from a
 * sample payload and counts the subscribed endpoints, publishing nothing; queue types return
 * success false with an explanation.
 */
export interface DestinationTestResult {
  success: boolean;
  status?: number;
  latencyMs?: number;
  responseBody?: string;
  error?: string;
  dryRun?: boolean;
  eventType?: string | null;
  eventTypeExists?: boolean;
  matchingEndpoints?: number;
}

export async function getDestinations(): Promise<ApiResponse<{ destinations: Destination[] }>> {
  return collectOffsetPages<'destinations', Destination>('/api/destinations', 'destinations');
}

export async function getDestination(destId: string): Promise<ApiResponse<{ destination: Destination }>> {

  return request<{ destination: Destination }>('GET', `/api/destinations/${destId}`);
}

export async function createDestination(data: {
  name: string;
  slug?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  authType?: 'none' | 'basic' | 'bearer' | 'api_key' | 'custom_header';
  authConfig?: Record<string, string>;
  timeoutMs?: number;
  // Gated [throttling]
  throttle?: {
    mode: 'off' | 'rate' | 'concurrency';
    rateLimit?: number | null;
    rateUnit?: 'second' | 'minute' | 'hour' | null;
    maxConcurrency?: number | null;
    queueLimit?: number | null;
  } | null;
  mockMode?: boolean;
  useStaticIp?: boolean;
  type?: DestinationType;
  config?: Record<string, unknown>;
  fieldMapping?: Array<{ source: string; target: string; type: string; default?: string }>;
  batchSize?: number;
  batchWindowSeconds?: number;
  /** Omit for a live destination (the API default). 'shadow' needs type http and no static IP. */
  purpose?: DestinationPurpose;
}): Promise<ApiResponse<{ destination: Destination }>> {

  // Generate slug from name if not provided
  const slug = data.slug || data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  return request<{ destination: Destination }>('POST', `/api/destinations`, {
    name: data.name,
    slug: slug,
    url: data.url || '',
    method: data.method || 'POST',
    headers: data.headers,
    authType: data.authType || 'none',
    authConfig: data.authConfig,
    timeoutMs: data.timeoutMs || 30000,
    throttle: data.throttle,
    useStaticIp: data.useStaticIp,
    type: data.type || 'http',
    config: data.config,
    fieldMapping: data.fieldMapping,
    batchSize: data.batchSize,
    batchWindowSeconds: data.batchWindowSeconds,
    purpose: data.purpose,
  });
}

// updateDestination has no purpose: PATCH refuses a change with 409 PURPOSE_IMMUTABLE.
export async function updateDestination(
  destId: string,
  data: {
    name?: string;
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    authType?: string;
    authConfig?: Record<string, string>;
    timeoutMs?: number;
    // Gated [throttling]
    throttle?: {
      mode: 'off' | 'rate' | 'concurrency';
      rateLimit?: number | null;
      rateUnit?: 'second' | 'minute' | 'hour' | null;
      maxConcurrency?: number | null;
      queueLimit?: number | null;
    } | null;
    mockMode?: boolean;
    isActive?: boolean;
    useStaticIp?: boolean;
    /** Replaces the stored config. A bridge's is checked as a whole (strict schema). */
    config?: Record<string, unknown> | null;
    fieldMapping?: Array<{ source: string; target: string; type: string; default?: string }>;
    batchSize?: number;
    batchWindowSeconds?: number;
  }
): Promise<ApiResponse<{ success: boolean }>> {

  // PATCH /destinations/:id answers { success: true }, not the destination.
  return request<{ success: boolean }>('PATCH', `/api/destinations/${destId}`, {
    name: data.name,
    url: data.url,
    method: data.method,
    headers: data.headers,
    authType: data.authType,
    authConfig: data.authConfig,
    timeoutMs: data.timeoutMs,
    throttle: data.throttle,
    isActive: data.isActive,
    useStaticIp: data.useStaticIp,
    config: data.config,
    fieldMapping: data.fieldMapping,
    batchSize: data.batchSize,
    batchWindowSeconds: data.batchWindowSeconds,
  });
}

export async function deleteDestination(destId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/destinations/${destId}`);
}

/**
 * Test a destination. `payload` is the sample a bridge dry run resolves the event type from (it must
 * be a JSON object); HTTP, warehouse and queue tests ignore it and send Hookbase's own test payload.
 */
export async function testDestination(destId: string, payload?: unknown): Promise<ApiResponse<DestinationTestResult>> {

  return request<DestinationTestResult>(
    'POST',
    `/api/destinations/${destId}/test`,
    payload !== undefined ? { payload } : undefined
  );
}

/** The current signing secret (member+, write scope). HTTP destinations only. */
export async function revealDestinationSecret(destId: string): Promise<ApiResponse<DestinationSigningSecret>> {
  return request<DestinationSigningSecret>('GET', `/api/destinations/${destId}/reveal-secret`);
}

/** The body of POST /destinations/:destId/fixtures. */
export interface FixturesPullRequest {
  mode?: 'events' | 'catalog';
  routeIds?: string[];
  eventTypes?: string[];
  eventIds?: string[];
  perType?: number;
  limit?: number;
  includeFailed?: boolean;
  keep?: string[];
  scrub?: Array<{ path: string; kind?: string }>;
  providerId?: string;
}

export interface FixturesPullResponse {
  destination: { id: string; slug: string; name: string; method: string | null; path: string };
  mode: 'events' | 'catalog';
  scrubVersion: number;
  fixtures: ApiFixture[];
  skipped: Array<{ eventId: string | null; routeId: string; eventType: string | null; reason: string; detail?: string }>;
  skippedOmitted?: number;
  pending: Array<{ eventId: string; routeId: string; eventType: string | null }>;
  scanned: number;
  notFound: string[];
}

/**
 * Scrubbed CI fixtures for a destination (id or slug): the requests it received (`events`, Pro and
 * Business) or would receive for its providers' sample payloads (`catalog`). Changes nothing.
 */
export async function pullDestinationFixtures(destRef: string, body: FixturesPullRequest): Promise<ApiResponse<FixturesPullResponse>> {
  return request<FixturesPullResponse>('POST', `/api/destinations/${encodeURIComponent(destRef)}/fixtures`, body as Record<string, unknown>);
}

/**
 * Issue a new signing secret. During `gracePeriodSeconds` (0-86400, server default 3600) deliveries
 * carry both signatures; 0 drops the old secret at once.
 */
export async function rotateDestinationSecret(
  destId: string,
  gracePeriodSeconds?: number
): Promise<ApiResponse<DestinationSigningSecret>> {
  return request<DestinationSigningSecret>(
    'POST',
    `/api/destinations/${destId}/rotate-secret`,
    gracePeriodSeconds !== undefined ? { gracePeriodSeconds } : {}
  );
}

// ============================================================================
// Routes
// ============================================================================

export interface Route {
  id: string;
  name: string;
  source_id?: string;
  sourceId?: string;
  destination_id?: string;
  destinationId?: string;
  source_name?: string;
  sourceName?: string;
  destination_name?: string;
  destinationName?: string;
  filter_id?: string;
  filterId?: string;
  transform_id?: string;
  transformId?: string;
  schema_id?: string;
  schemaId?: string;
  priority: number;
  is_active?: number | boolean;
  isActive?: number | boolean;
  delivery_count?: number;
  deliveryCount?: number;
  created_at?: string;
  createdAt?: string;
  /** While the route's circuit is open, keep deliveries as `held` until it recovers (true, the
   * default) or dead-letter them (false). Migration 0134. */
  holdOnCircuitOpen?: boolean;
  /** GET /routes/:id only: held deliveries, counted to HELD_COUNT_CAP. */
  heldCount?: number;
  /** True when there are more held deliveries than heldCount says. */
  heldCountCapped?: boolean;
  /** Read-only: the destination's purpose. A route to a shadow destination is a shadow route. */
  mode?: DestinationPurpose;
  /** A shadow route's share of matching events copied, 0.0001 to 1; null on a live route. */
  sampleRate?: number | null;
}

/** The API stops counting held rows here (api/src/utils/holds.ts HELD_COUNT_CAP). */
export const HELD_COUNT_CAP = 10_000;

/** heldCount for display: "10000+" when the API capped the count. */
export function formatHeldCount(target: { heldCount?: number; heldCountCapped?: boolean }): string {
  const n = target.heldCount ?? 0;
  return target.heldCountCapped ? `${n}+` : String(n);
}

export interface FilterCondition {
  field: string;
  operator: 'equals' | 'not_equals' | 'contains' | 'starts_with' | 'ends_with' | 'exists' | 'not_exists' | 'greater_than' | 'less_than' | 'regex';
  value?: string;
}

export async function getRoutes(): Promise<ApiResponse<{ routes: Route[] }>> {
  return collectOffsetPages<'routes', Route>('/api/routes', 'routes');
}

export async function getRoute(routeId: string): Promise<ApiResponse<{ route: Route }>> {

  return request<{ route: Route }>('GET', `/api/routes/${routeId}`);
}

export async function createRoute(data: {
  name: string;
  sourceId: string;
  destinationId: string;
  filterId?: string;
  // Inline filter: the API expects a conditions ARRAY plus a separate logic
  // field (routes.ts POST reads filterConditions.length + filterLogic).
  filterConditions?: FilterCondition[];
  filterLogic?: 'AND' | 'OR';
  transformId?: string;
  schemaId?: string;
  priority?: number;
  isActive?: boolean;
  failoverDestinationIds?: string[];
  failoverAfterAttempts?: number;
  circuitCooldownSeconds?: number;
  circuitFailureThreshold?: number;
  circuitProbeSuccessThreshold?: number;
  notifyOnFailure?: boolean;
  notifyOnSuccess?: boolean;
  notifyOnRecovery?: boolean;
  notifyEmails?: string;
  failureThreshold?: number;
  /** Omit to keep the API default (true). */
  holdOnCircuitOpen?: boolean;
  /** Shadow routes only (0.0001 to 1; the API default is 1). A live route answers 400 SAMPLE_RATE_NOT_ALLOWED. */
  sampleRate?: number;
}): Promise<ApiResponse<{ route: Route }>> {

  return request<{ route: Route }>('POST', `/api/routes`, {
    name: data.name,
    sourceId: data.sourceId,
    destinationId: data.destinationId,
    filterId: data.filterId,
    filterConditions: data.filterConditions,
    filterLogic: data.filterLogic,
    transformId: data.transformId,
    schemaId: data.schemaId,
    priority: data.priority ?? 0,
    isActive: data.isActive ?? true,
    failoverDestinationIds: data.failoverDestinationIds,
    failoverAfterAttempts: data.failoverAfterAttempts,
    circuitCooldownSeconds: data.circuitCooldownSeconds,
    circuitFailureThreshold: data.circuitFailureThreshold,
    circuitProbeSuccessThreshold: data.circuitProbeSuccessThreshold,
    notifyOnFailure: data.notifyOnFailure,
    notifyOnSuccess: data.notifyOnSuccess,
    notifyOnRecovery: data.notifyOnRecovery,
    notifyEmails: data.notifyEmails,
    failureThreshold: data.failureThreshold,
    holdOnCircuitOpen: data.holdOnCircuitOpen,
    sampleRate: data.sampleRate,
  });
}

export async function updateRoute(
  routeId: string,
  data: {
    name?: string;
    sourceId?: string;
    destinationId?: string;
    filterId?: string;
    filterConditions?: { logic: 'AND' | 'OR'; conditions: FilterCondition[] };
    transformId?: string;
    schemaId?: string;
    priority?: number;
    isActive?: boolean;
    holdOnCircuitOpen?: boolean;
    /** Shadow routes only (0.0001 to 1). */
    sampleRate?: number;
  }
): Promise<ApiResponse<{ success: boolean }>> {

  // PATCH /routes/:id answers { success: true }, not the route.
  return request<{ success: boolean }>('PATCH', `/api/routes/${routeId}`, {
    name: data.name,
    sourceId: data.sourceId,
    destinationId: data.destinationId,
    filterId: data.filterId,
    filterConditions: data.filterConditions,
    transformId: data.transformId,
    schemaId: data.schemaId,
    priority: data.priority,
    isActive: data.isActive,
    holdOnCircuitOpen: data.holdOnCircuitOpen,
    sampleRate: data.sampleRate,
  });
}

export async function deleteRoute(routeId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/routes/${routeId}`);
}

/** The shadow log's statuses (api migration 0153 shadow_deliveries.status). */
export type ShadowDeliveryStatus = 'sending' | 'delivered' | 'failed' | 'skipped' | 'unknown';

/**
 * One sampled event on a shadow route (GET /api/routes/:id/shadow-deliveries). Shadow copies
 * never create deliveries rows, so this log is the only record of them.
 */
export interface ShadowDelivery {
  id: string;
  eventId: string;
  routeId: string;
  destinationId: string;
  status: ShadowDeliveryStatus | string;
  /** Why a copy was skipped or failed (expired, timeout, http_status, ...); null when delivered. */
  reason: string | null;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  /** The receiver's response, cut short by the API. Untrusted text. */
  responseExcerpt: string | null;
  /** How many values the redaction scrubber replaced in this copy. */
  scrubbedValues: number | null;
  createdAt: string;
  completedAt: string | null;
}

/** The API clamps limit to this. */
export const SHADOW_DELIVERIES_MAX_LIMIT = 100;

/** Newest first. Pass nextCursor back verbatim for the next page; null means no more. */
export async function getRouteShadowDeliveries(
  routeId: string,
  options?: { limit?: number; cursor?: string }
): Promise<ApiResponse<{ shadowDeliveries: ShadowDelivery[]; nextCursor: string | null }>> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  const query = params.toString();
  return request<{ shadowDeliveries: ShadowDelivery[]; nextCursor: string | null }>(
    'GET',
    `/api/routes/${encodeURIComponent(routeId)}/shadow-deliveries${query ? `?${query}` : ''}`
  );
}

export interface RouteCircuitStatus {
  circuitState: string;
  circuitOpenedAt: string | null;
  cooldownSeconds: number;
  probeAttempts: number;
  probeSuccessThreshold: number;
  failureThreshold: number;
  consecutiveFailures: number;
  timeUntilProbeSeconds: number | null;
}

export async function getRouteCircuitStatus(routeId: string): Promise<ApiResponse<RouteCircuitStatus>> {
  return request<RouteCircuitStatus>('GET', `/api/routes/${routeId}/circuit-status`);
}

export async function resetRouteCircuit(routeId: string): Promise<ApiResponse<{ success: boolean; circuitState: string; previousState: string | null }>> {
  return request<{ success: boolean; circuitState: string; previousState: string | null }>('POST', `/api/routes/${routeId}/reset-circuit`);
}

export async function updateRouteCircuitConfig(
  routeId: string,
  data: { circuitCooldownSeconds?: number; circuitFailureThreshold?: number; circuitProbeSuccessThreshold?: number }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', `/api/routes/${routeId}/circuit-config`, data);
}

// ============================================================================
// Tunnels
// ============================================================================

export interface Tunnel {
  id: string;
  name: string;
  subdomain: string;
  status: 'connected' | 'disconnected' | 'error';
  auth_token?: string;
  total_requests: number;
  last_connected_at: string | null;
  created_at?: string;
}

export interface CreateTunnelResponse {
  tunnel: Tunnel;
  tunnelUrl: string;
  wsUrl: string;
}

export async function getTunnels(): Promise<ApiResponse<{ tunnels: Tunnel[] }>> {

  return request<{ tunnels: Tunnel[] }>('GET', `/api/tunnels?pageSize=100`);
}

export async function getTunnel(tunnelId: string): Promise<ApiResponse<{ tunnel: Tunnel }>> {

  return request<{ tunnel: Tunnel }>('GET', `/api/tunnels/${tunnelId}`);
}

export async function createTunnel(
  name: string,
  subdomain?: string,
  direction?: 'inbound' | 'bidirectional',
  allowedHosts?: string[]
): Promise<ApiResponse<CreateTunnelResponse>> {

  return request<CreateTunnelResponse>('POST', `/api/tunnels`, {
    name,
    subdomain,
    direction,
    allowedHosts,
  });
}

export async function updateTunnel(tunnelId: string, data: { name?: string }): Promise<ApiResponse<{ tunnel: Tunnel }>> {

  return request<{ tunnel: Tunnel }>('PATCH', `/api/tunnels/${tunnelId}`, data);
}

export async function deleteTunnel(tunnelId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/tunnels/${tunnelId}`);
}

export async function getTunnelStatus(tunnelId: string): Promise<ApiResponse<{ tunnel: Tunnel; liveStatus: unknown }>> {

  return request<{ tunnel: Tunnel; liveStatus: unknown }>('GET', `/api/tunnels/${tunnelId}/status`);
}

export async function regenerateTunnelToken(tunnelId: string): Promise<ApiResponse<{ tunnel: Tunnel; authToken: string; auth_token: string; wsUrl: string }>> {

  return request<{ tunnel: Tunnel; authToken: string; auth_token: string; wsUrl: string }>('POST', `/api/tunnels/${tunnelId}/regenerate-token`);
}

export async function disconnectTunnel(tunnelId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('POST', `/api/tunnels/${tunnelId}/disconnect`);
}

// camelCase is the API contract. The optional snake_case keys are what API versions before the
// rename sent for request rows; read them only as a fallback.
export interface TunnelRequest {
  id: string;
  tunnelId?: string;
  organizationId?: string;
  method: string;
  path: string;
  statusCode?: number | null;
  duration: number | null;
  requestSize?: number | null;
  responseSize?: number | null;
  success: boolean;
  errorMessage?: string | null;
  userAgent?: string | null;
  ipAddress?: string | null;
  createdAt?: string;
  status_code?: number | null;
  created_at?: string;
}

export interface TunnelRequestStats {
  total: number;
  successful: number;
  failed: number;
  avgDuration: number | null;
  maxDuration: number | null;
  totalRequestBytes: number | null;
  totalResponseBytes: number | null;
}

export async function getTunnelRequests(tunnelId: string, options?: {
  limit?: number;
  offset?: number;
}): Promise<ApiResponse<{ requests: TunnelRequest[]; total: number; stats: TunnelRequestStats; limit: number; offset: number }>> {

  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));

  const query = params.toString() ? `?${params.toString()}` : '';
  return request<{ requests: TunnelRequest[]; total: number; stats: TunnelRequestStats; limit: number; offset: number }>(
    'GET',
    `/api/tunnels/${tunnelId}/requests${query}`
  );
}

// ============================================================================
// Events
// ============================================================================

export interface Event {
  id: string;
  // Support both snake_case and camelCase naming conventions
  source_id?: string;
  sourceId?: string;
  source_name?: string;
  sourceName?: string;
  source_slug?: string;
  sourceSlug?: string;
  event_type?: string;
  eventType?: string;
  method?: string;
  path?: string;
  headers?: string | Record<string, string>;
  payload_size?: number;
  payloadSize?: number;
  signature_valid?: boolean;
  signatureValid?: boolean;
  status?: 'delivered' | 'failed' | 'pending' | 'partial' | 'no_routes';
  delivery_count?: number;
  deliveryCount?: number;
  // What the events-list endpoint (GET /api/.../events) actually sends —
  // delivery_count/deliveryCount above are never populated by that endpoint.
  deliveryStats?: {
    total: number;
    delivered: number;
    failed: number;
    pending: number;
  };
  // Transient-mode (compliance) events never persist a payload; both key
  // spellings are seen depending on the response route.
  payloadKey?: string;
  payload_key?: string;
  received_at?: string;
  receivedAt?: string;
  /** Detail only: set when connected-source recovery got the event to its source; otherwise null. */
  recovery?: EventRecovery | null;
}

// GET /api/events/:eventId returns payload/deliveries/transient as siblings of
// event, not nested inside it — api/src/routes/events.ts:527-546.
export interface EventDetailResponse {
  event: Event;
  payload: unknown;
  transient: boolean;
  deliveries: Delivery[];
}

export async function getEvents(options?: {
  limit?: number;
  offset?: number;
  sourceId?: string;
  status?: string;
  eventType?: string;
  fromDate?: string;
  toDate?: string;
  search?: string;
}): Promise<ApiResponse<{ events: Event[]; total: number; hasMore: boolean }>> {

  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));
  if (options?.sourceId) params.set('sourceId', options.sourceId);
  if (options?.status) params.set('status', options.status);
  if (options?.eventType) params.set('eventType', options.eventType);
  if (options?.fromDate) params.set('fromDate', options.fromDate);
  if (options?.toDate) params.set('toDate', options.toDate);
  if (options?.search) params.set('search', options.search);

  const queryString = params.toString();
  return request<{ events: Event[]; total: number; hasMore: boolean }>(
    'GET',
    `/api/events${queryString ? `?${queryString}` : ''}`
  );
}

export async function getEvent(eventId: string): Promise<ApiResponse<EventDetailResponse>> {

  return request<EventDetailResponse>('GET', `/api/events/${eventId}`);
}

// ============================================================================
// Deliveries
// ============================================================================

/** Inbound delivery statuses (deliveries.status CHECK, api migrations through 0134). */
export const DELIVERY_STATUSES = [
  'pending', 'delivered', 'failed', 'failed_over', 'schema_failed', 'throttled', 'awaiting_retry', 'held',
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** The camelCase row `GET /deliveries` and `GET /deliveries/:id` return. */
export interface Delivery {
  id: string;
  organizationId?: string;
  eventId: string;
  routeId: string;
  destinationId: string;
  destinationName?: string | null;
  /** Detail only. */
  destinationUrl?: string | null;
  /** List only. */
  eventType?: string | null;
  // Open-ended so a status added server-side still type-checks; known values: DELIVERY_STATUSES.
  status: DeliveryStatus | (string & {});
  attemptCount: number;
  maxAttempts: number;
  /** When the next retry runs. Null while held. */
  nextRetryAt?: string | null;
  /** Set only while `held`: when the hold gives up and the delivery fails. */
  holdExpiresAt?: string | null;
  responseStatus?: number | null;
  responseBody?: string | null;
  latencyMs?: number | null;
  errorMessage?: string | null;
  deliveredAt?: string | null;
  createdAt: string;
  updatedAt?: string | null;
}

export async function getDeliveries(options?: {
  limit?: number;
  offset?: number;
  eventId?: string;
  routeId?: string;
  destinationId?: string;
  status?: string;
}): Promise<ApiResponse<{ deliveries: Delivery[]; limit: number; offset: number }>> {

  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));
  if (options?.eventId) params.set('eventId', options.eventId);
  if (options?.routeId) params.set('routeId', options.routeId);
  if (options?.destinationId) params.set('destinationId', options.destinationId);
  if (options?.status) params.set('status', options.status);

  const queryString = params.toString();
  return request<{ deliveries: Delivery[]; limit: number; offset: number }>(
    'GET',
    `/api/deliveries${queryString ? `?${queryString}` : ''}`
  );
}

export async function getDelivery(deliveryId: string): Promise<ApiResponse<{ delivery: Delivery }>> {

  return request<{ delivery: Delivery }>('GET', `/api/deliveries/${deliveryId}`);
}

/** One-shot edits for `POST /deliveries/:id/replay`. All optional; none of them change the route. */
export interface ReplayDeliveryOptions {
  /** Replaces the stored payload for this replay. Exclusive with payloadPatch. */
  modifiedPayload?: unknown;
  /** RFC 7386 merge patch applied server-side to the stored payload. Exclusive with modifiedPayload. */
  payloadPatch?: Record<string, unknown>;
  /** Destination id or slug (same org) to send this replay to instead. */
  destinationOverride?: string;
  /** Outbound headers to add or replace for this replay (max 50). */
  headersOverride?: Record<string, string>;
}

/** The flat envelope `POST /deliveries/:id/replay` returns. */
export interface ReplayDeliveryResult {
  deliveryId: string;
  message: string;
  modified: boolean;
  destinationOverridden: boolean;
  transformOverridden: boolean;
  transformPersisted: boolean;
  headersOverridden: boolean;
  targetDestinationId: string;
}

export async function replayDelivery(
  deliveryId: string,
  options: ReplayDeliveryOptions = {}
): Promise<ApiResponse<ReplayDeliveryResult>> {
  const body: Record<string, unknown> = {};
  if (options.modifiedPayload !== undefined) body.modifiedPayload = options.modifiedPayload;
  if (options.payloadPatch !== undefined) body.payloadPatch = options.payloadPatch;
  if (options.destinationOverride) body.destinationOverride = options.destinationOverride;
  if (options.headersOverride && Object.keys(options.headersOverride).length > 0) {
    body.headersOverride = options.headersOverride;
  }
  return request<ReplayDeliveryResult>(
    'POST',
    `/api/deliveries/${deliveryId}/replay`,
    Object.keys(body).length > 0 ? body : undefined
  );
}

/**
 * `POST /deliveries/bulk-replay`: at most 100 ids. A delivery whose payload is gone or was never
 * stored (transient) is `skipped` with a reason. An id that is not found is in neither `results` nor
 * `skipped`, and when none are found the API answers 404 "No valid deliveries found".
 */
export interface BulkReplayResult {
  message: string;
  queued: number;
  skipped: number;
  results: Array<{ originalId: string; newId?: string; status: 'queued' | 'skipped'; reason?: string }>;
}

export async function bulkReplayDeliveries(deliveryIds: string[]): Promise<ApiResponse<BulkReplayResult>> {

  return request<BulkReplayResult>('POST', `/api/deliveries/bulk-replay`, {
    deliveryIds,
  });
}

// ============================================================================
// Transforms
// ============================================================================

export type TransformType = 'jsonata' | 'javascript' | 'typescript' | 'liquid' | 'xslt' | 'jmespath' | 'jsonlogic' | 'jq';

export interface TransformEngine {
  type: string;
  label: string;
  description: string;
  fileExtension: string;
  starterCode: string;
  aiGenerate: boolean;
  /** False when the server cannot run this language (e.g. jq without transform isolation). */
  available: boolean;
}

export async function getTransformEngines(): Promise<ApiResponse<{ engines: TransformEngine[]; contentFormats?: string[] }>> {
  return request<{ engines: TransformEngine[]; contentFormats?: string[] }>('GET', `/api/transforms/engines`);
}

export interface Transform {
  id: string;
  name: string;
  type: TransformType;
  expression: string;
  input_format: 'json' | 'xml' | 'text';
  output_format: 'json' | 'xml' | 'text';
  is_active: number;
  route_count?: number;
  created_at?: string;
}

export async function getTransforms(): Promise<ApiResponse<{ transforms: Transform[] }>> {
  return collectOffsetPages<'transforms', Transform>('/api/transforms', 'transforms');
}

export async function getTransform(transformId: string): Promise<ApiResponse<{ transform: Transform }>> {

  return request<{ transform: Transform }>('GET', `/api/transforms/${transformId}`);
}

export async function createTransform(data: {
  name: string;
  code: string;
  transformType?: TransformType;
  description?: string;
  inputFormat?: 'json' | 'xml' | 'text';
  outputFormat?: 'json' | 'xml' | 'text';
}): Promise<ApiResponse<{ transform: Transform }>> {

  // Field names match the API contract (transforms.ts POST): code/transformType,
  // NOT expression/type.
  return request<{ transform: Transform }>('POST', `/api/transforms`, {
    name: data.name,
    description: data.description,
    code: data.code,
    transformType: data.transformType || 'jsonata',
    inputFormat: data.inputFormat || 'json',
    outputFormat: data.outputFormat || 'json',
  });
}

export async function updateTransform(
  transformId: string,
  data: {
    name?: string;
    expression?: string;
    isActive?: boolean;
  }
): Promise<ApiResponse<{ transform: Transform }>> {

  return request<{ transform: Transform }>('PATCH', `/api/transforms/${transformId}`, {
    name: data.name,
    expression: data.expression,
    is_active: data.isActive,
  });
}

export async function deleteTransform(transformId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/transforms/${transformId}`);
}

/**
 * The only request headers a delivery's transform sees (api/src/ingest/tracked-headers.ts), so the
 * only ones POST /transforms/test passes on. It drops any other name and lists it in droppedHeaders.
 */
export const TRANSFORM_HEADERS = [
  'content-type', 'user-agent', 'x-github-event', 'x-gitlab-event', 'stripe-signature', 'x-hookbase-hop',
] as const;

/** The most headers POST /transforms/test takes (api/src/transforms/inboundHeaders.ts). */
export const TRANSFORM_TEST_MAX_HEADERS = 100;

/**
 * The transform types that read the request headers (`headers` in JavaScript, TypeScript and
 * Liquid, `$headers` in jq and JSONata). JMESPath, JSON Logic and XSLT see the payload only
 * (api/src/transforms/inboundHeaders.ts HEADER_AWARE_TRANSFORM_TYPES).
 */
export const HEADER_AWARE_TRANSFORM_TYPES: readonly string[] = ['javascript', 'typescript', 'liquid', 'jq', 'jsonata'];

/**
 * POST /transforms/test's answer. A transform that doesn't compile or throws, and a bad `headers`
 * value (code INVALID_HEADERS), are a 200 with success false; only the size caps (413) and the
 * rate limit (429, 503) use an error status.
 */
export interface TransformTestResult {
  success: boolean;
  result?: unknown;
  contentType?: string;
  /** Header names the request gave that a delivery never has, lowercased. Absent when none. */
  droppedHeaders?: string[];
  error?: string;
  code?: string;
}

/** Runs code against a sample payload; nothing is saved. Field names: api/src/routes/transforms.ts POST /test. */
export async function testTransform(data: {
  code: string;
  payload: unknown;
  transformType?: TransformType;
  inputFormat?: 'json' | 'xml' | 'text';
  outputFormat?: 'json' | 'xml' | 'text';
  headers?: Record<string, string>;
}): Promise<ApiResponse<TransformTestResult>> {
  const body: Record<string, unknown> = { code: data.code, payload: data.payload };
  if (data.transformType !== undefined) body.transformType = data.transformType;
  if (data.inputFormat !== undefined) body.inputFormat = data.inputFormat;
  if (data.outputFormat !== undefined) body.outputFormat = data.outputFormat;
  if (data.headers !== undefined) body.headers = data.headers;
  return request<TransformTestResult>('POST', `/api/transforms/test`, body);
}

// ============================================================================
// Filters
// ============================================================================

/**
 * A saved filter as api/src/routes/filters.ts returns it (camelCase, real booleans). Its conditions
 * read the event payload only: a `headers.x` field reads a payload field named `headers`.
 */
export interface Filter {
  id: string;
  name: string;
  slug?: string;
  description?: string | null;
  logic: 'AND' | 'OR';
  /**
   * GET (list and detail) sends the conditions as JSON text (fn_filter_get returns
   * conditions::text); the create reply sends the array. Read them with filterConditionsOf().
   */
  conditions: FilterCondition[] | string;
  /**
   * false: routes that use the filter by filterId (without inline conditions) don't apply it, and
   * forward every event that passes their schema (0164). null or absent counts as on.
   */
  isActive?: boolean | null;
  createdAt?: string;
  updatedAt?: string;
}

/** A filter's conditions as an array, whichever form the response used ([] when unreadable). */
export function filterConditionsOf(filter: Pick<Filter, 'conditions'>): FilterCondition[] {
  const raw = filter.conditions;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { value = []; }
  }
  return Array.isArray(value) ? (value as FilterCondition[]) : [];
}

/** Whether a filter is on. Only an explicit false is off, as the route loaders read it (0164). */
export function isFilterActive(filter: Pick<Filter, 'isActive'>): boolean {
  return filter.isActive !== false;
}

export async function getFilters(): Promise<ApiResponse<{ filters: Filter[] }>> {
  return collectOffsetPages<'filters', Filter>('/api/filters', 'filters');
}

export async function getFilter(filterId: string): Promise<ApiResponse<{ filter: Filter }>> {

  return request<{ filter: Filter }>('GET', `/api/filters/${filterId}`);
}

export async function createFilter(data: {
  name: string;
  description?: string;
  logic: 'AND' | 'OR';
  conditions: FilterCondition[];
}): Promise<ApiResponse<{ filter: Filter }>> {
  // A filter is always created on: POST refuses isActive false, so it is never sent.
  const body: Record<string, unknown> = { name: data.name, logic: data.logic, conditions: data.conditions };
  if (data.description !== undefined) body.description = data.description;
  return request<{ filter: Filter }>('POST', `/api/filters`, body);
}

export interface UpdateFilterInput {
  name?: string;
  /** '' clears it. */
  description?: string;
  logic?: 'AND' | 'OR';
  /** Replaces every condition. */
  conditions?: FilterCondition[];
  /** true re-checks the saved conditions (unless conditions are sent too); false is never refused. */
  isActive?: boolean;
}

/** PATCH /filters/:id takes camelCase fields and answers { success: true }, not the filter. */
export async function updateFilter(
  filterId: string,
  data: UpdateFilterInput
): Promise<ApiResponse<{ success: boolean }>> {
  const body: Record<string, unknown> = {};
  if (data.name !== undefined) body.name = data.name;
  if (data.description !== undefined) body.description = data.description;
  if (data.logic !== undefined) body.logic = data.logic;
  if (data.conditions !== undefined) body.conditions = data.conditions;
  if (data.isActive !== undefined) body.isActive = data.isActive;
  return request<{ success: boolean }>('PATCH', `/api/filters/${filterId}`, body);
}

export async function deleteFilter(filterId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/filters/${filterId}`);
}

export interface FilterTestResult {
  matches: boolean;
  logic: 'AND' | 'OR';
  results: Array<{ field: string; operator: string; value?: string; fieldValue: unknown; passed: boolean }>;
}

export async function testFilter(data: {
  logic: 'AND' | 'OR';
  conditions: FilterCondition[];
  payload: unknown;
}): Promise<ApiResponse<FilterTestResult>> {

  return request<FilterTestResult>('POST', `/api/filters/test`, data);
}

// ============================================================================
// Schemas (JSON Schema validation)
// ============================================================================

export interface Schema {
  id: string;
  name: string;
  slug?: string;
  description?: string | null;
  jsonSchema?: unknown;
  routeCount?: number;
  createdAt?: string;
}

export async function getSchemas(): Promise<ApiResponse<{ schemas: Schema[] }>> {
  return request<{ schemas: Schema[] }>('GET', `/api/schemas`);
}

export async function getSchema(schemaId: string): Promise<ApiResponse<{ schema: Schema }>> {
  return request<{ schema: Schema }>('GET', `/api/schemas/${schemaId}`);
}

export async function createSchema(data: {
  name: string;
  jsonSchema: unknown;
  description?: string;
}): Promise<ApiResponse<{ schema: Schema }>> {
  return request<{ schema: Schema }>('POST', `/api/schemas`, {
    name: data.name,
    description: data.description,
    jsonSchema: data.jsonSchema,
  });
}

export async function deleteSchema(schemaId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', `/api/schemas/${schemaId}`);
}

export async function updateSchema(
  schemaId: string,
  data: { name?: string; description?: string; jsonSchema?: unknown }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PUT', `/api/schemas/${schemaId}`, data);
}

export interface SchemaValidationError {
  path: string;
  message: string;
}

export async function validateSchema(
  schemaId: string,
  payload: unknown
): Promise<ApiResponse<{ valid: boolean; errors: SchemaValidationError[]; payload: unknown }>> {
  return request<{ valid: boolean; errors: SchemaValidationError[]; payload: unknown }>('POST', `/api/schemas/${schemaId}/validate`, { payload });
}

// ============================================================================
// Notification channels
// ============================================================================

export interface NotificationChannel {
  id: string;
  name: string;
  type: 'email' | 'slack' | 'webhook' | 'teams' | 'pagerduty' | 'discord';
  config?: Record<string, unknown>;
  isActive?: boolean;
}

export async function getNotificationChannels(): Promise<ApiResponse<{ channels: NotificationChannel[] }>> {
  return request<{ channels: NotificationChannel[] }>('GET', `/api/notification-channels`);
}

export async function createNotificationChannel(data: {
  name: string;
  type: NotificationChannel['type'];
  config: Record<string, unknown>;
}): Promise<ApiResponse<{ channel: NotificationChannel }>> {
  return request<{ channel: NotificationChannel }>('POST', `/api/notification-channels`, {
    name: data.name,
    type: data.type,
    config: data.config,
  });
}

export async function getNotificationChannel(channelId: string): Promise<ApiResponse<{ channel: NotificationChannel }>> {
  return request<{ channel: NotificationChannel }>('GET', `/api/notification-channels/${channelId}`);
}

export async function updateNotificationChannel(
  channelId: string,
  data: { name?: string; config?: Record<string, unknown>; isActive?: boolean }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', `/api/notification-channels/${channelId}`, data);
}

export async function testNotificationChannel(
  channelId: string
): Promise<ApiResponse<{ success: boolean; message?: string; error?: string }>> {
  return request<{ success: boolean; message?: string; error?: string }>('POST', `/api/notification-channels/${channelId}/test`);
}

/** Link a notification channel to a route (called after route creation). */
export async function linkNotificationChannel(
  channelId: string,
  data: {
    routeId: string;
    notifyOnFailure?: boolean;
    notifyOnSuccess?: boolean;
    notifyOnRecovery?: boolean;
    notifyOnCircuitOpen?: boolean;
  },
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('POST', `/api/notification-channels/${channelId}/routes`, data);
}

export interface NotificationChannelRouteLink {
  routeId: string;
  routeName: string;
  notifyOnFailure: boolean;
  notifyOnSuccess: boolean;
  notifyOnRecovery: boolean;
  notifyOnCircuitOpen: boolean;
}

export async function getNotificationChannelRoutes(
  channelId: string
): Promise<ApiResponse<{ routes: NotificationChannelRouteLink[] }>> {
  return request<{ routes: NotificationChannelRouteLink[] }>('GET', `/api/notification-channels/${channelId}/routes`);
}

export async function updateNotificationChannelRouteLink(
  channelId: string,
  routeId: string,
  data: {
    notifyOnFailure?: boolean;
    notifyOnSuccess?: boolean;
    notifyOnRecovery?: boolean;
    notifyOnCircuitOpen?: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', `/api/notification-channels/${channelId}/routes/${routeId}`, data);
}

export async function unlinkNotificationChannelRoute(
  channelId: string,
  routeId: string
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', `/api/notification-channels/${channelId}/routes/${routeId}`);
}

export async function deleteNotificationChannel(channelId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', `/api/notification-channels/${channelId}`);
}

// ============================================================================
// Analytics
// ============================================================================

export interface AnalyticsOverview {
  totalEvents: number;
  totalDeliveries: number;
  successRate: number;
  avgLatency: number;
  activeSources: number;
  activeDestinations: number;
  activeRoutes: number;
}

export async function getAnalyticsOverview(): Promise<ApiResponse<AnalyticsOverview>> {

  return request<AnalyticsOverview>('GET', `/api/analytics/overview`);
}

export interface DashboardAnalytics {
  overview: {
    totalEvents: number;
    totalDeliveries: number;
    successfulDeliveries: number;
    failedDeliveries: number;
    successRate: number;
    avgResponseTime: number;
  };
  topSources: Array<{
    id: string;
    name: string;
    slug: string;
    eventCount: number;
  }>;
  topDestinations: Array<{
    id: string;
    name: string;
    deliveryCount: number;
    successRate: number;
  }>;
  recentEvents: Event[];
  eventsByHour?: Array<{
    hour: string;
    count: number;
  }>;
  deliveriesByStatus?: Array<{
    status: string;
    count: number;
  }>;
}

export async function getDashboardAnalytics(range: '1h' | '24h' | '7d' | '30d' = '24h'): Promise<ApiResponse<DashboardAnalytics>> {

  return request<DashboardAnalytics>('GET', `/api/analytics/dashboard?range=${range}`);
}

export async function getRecentActivity(limit: number = 20): Promise<ApiResponse<{ events: Event[] }>> {

  return request<{ events: Event[] }>('GET', `/api/realtime/recent?limit=${limit}`);
}

// ============================================================================
// Cron Jobs
// ============================================================================

export interface CronJob {
  id: string;
  organizationId: string;
  groupId?: string | null;
  name: string;
  description?: string | null;
  cronExpression: string;
  timezone: string;
  url: string;
  method: string;
  headers?: string | null;
  payload?: string | null;
  timeoutMs: number;
  useStaticIp?: boolean;
  isActive: number;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  notifyOnSuccess?: number;
  notifyOnFailure?: number;
  notifyEmails?: string | null;
  consecutiveFailures?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CronExecution {
  id: string;
  organizationId: string;
  cronJobId: string;
  /** 'skipped': refused at the monthly event quota and not sent; errorMessage says why. */
  status: 'pending' | 'success' | 'failed' | 'running' | 'skipped';
  responseStatus?: number | null;
  responseBody?: string | null;
  responseHeaders?: string | null;
  errorMessage?: string | null;
  latencyMs?: number | null;
  startedAt: string;
  completedAt?: string | null;
}

// Trigger response uses camelCase (different from DB records)
export interface CronTriggerResult {
  id: string;
  status: 'success' | 'failed';
  responseStatus?: number;
  latencyMs?: number;
  error?: string;
}

export interface CronGroup {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  description?: string | null;
  isCollapsed?: number;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export async function getCronJobs(): Promise<ApiResponse<{ cronJobs: CronJob[] }>> {

  return request<{ cronJobs: CronJob[] }>('GET', `/api/cron?pageSize=100`);
}

export async function getCronJob(jobId: string): Promise<ApiResponse<{ cronJob: CronJob }>> {

  return request<{ cronJob: CronJob }>('GET', `/api/cron/${jobId}`);
}

export async function createCronJob(data: {
  name: string;
  description?: string;
  cronExpression: string;
  timezone?: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  payload?: string;
  timeoutMs?: number;
  groupId?: string;
  notifyOnSuccess?: boolean;
  notifyOnFailure?: boolean;
  notifyEmails?: string;
  useStaticIp?: boolean;
}): Promise<ApiResponse<{ cronJob: CronJob }>> {

  return request<{ cronJob: CronJob }>('POST', `/api/cron`, {
    name: data.name,
    description: data.description,
    cronExpression: data.cronExpression,
    timezone: data.timezone || 'UTC',
    url: data.url,
    method: data.method || 'POST',
    headers: data.headers,
    payload: data.payload,
    timeoutMs: data.timeoutMs || 30000,
    groupId: data.groupId,
    notifyOnSuccess: data.notifyOnSuccess,
    notifyOnFailure: data.notifyOnFailure,
    notifyEmails: data.notifyEmails,
    useStaticIp: data.useStaticIp,
  });
}

export async function updateCronJob(
  jobId: string,
  data: {
    name?: string;
    description?: string;
    cronExpression?: string;
    timezone?: string;
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    payload?: string;
    timeoutMs?: number;
    groupId?: string | null;
    isActive?: boolean;
    notifyOnSuccess?: boolean;
    notifyOnFailure?: boolean;
    notifyEmails?: string;
    useStaticIp?: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('PATCH', `/api/cron/${jobId}`, data);
}

export async function deleteCronJob(jobId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/cron/${jobId}`);
}

export async function triggerCronJob(jobId: string): Promise<ApiResponse<{ execution: CronTriggerResult }>> {

  return request<{ execution: CronTriggerResult }>('POST', `/api/cron/${jobId}/trigger`);
}

export async function getCronExecutions(
  jobId: string,
  limit: number = 20
): Promise<ApiResponse<{ executions: CronExecution[] }>> {

  return request<{ executions: CronExecution[] }>(
    'GET',
    `/api/cron/${jobId}/executions?limit=${limit}`
  );
}

// ============================================================================
// Cron Groups
// ============================================================================

export async function getCronGroups(): Promise<ApiResponse<{ groups: CronGroup[] }>> {

  return request<{ groups: CronGroup[] }>('GET', `/api/cron-groups`);
}

export async function getCronGroup(groupId: string): Promise<ApiResponse<{ group: CronGroup }>> {

  return request<{ group: CronGroup }>('GET', `/api/cron-groups/${groupId}`);
}

export async function createCronGroup(data: {
  name: string;
  description?: string;
}): Promise<ApiResponse<{ group: CronGroup }>> {

  return request<{ group: CronGroup }>('POST', `/api/cron-groups`, data);
}

export async function updateCronGroup(
  groupId: string,
  data: {
    name?: string;
    description?: string;
    sortOrder?: number;
    isCollapsed?: boolean;
  }
): Promise<ApiResponse<{ group: CronGroup }>> {

  return request<{ group: CronGroup }>('PATCH', `/api/cron-groups/${groupId}`, data);
}

export async function deleteCronGroup(groupId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/cron-groups/${groupId}`);
}

export async function reorderCronGroups(groupIds: string[]): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('POST', `/api/cron-groups/reorder`, { groupIds });
}

// ============================================================================
// Outbound Webhooks - Applications
// ============================================================================

// Mirrors formatApplicationRow() in api/src/routes/webhook-applications.ts, which is camelCase.
// The previous shape here was snake_case with `description`, `uid` and `is_active` -- none of which
// the API returns, and `webhook_applications` has no description column at all (that's
// webhook_endpoints). The display code papered over it by reading both spellings; the fields that
// only ever existed here are gone rather than kept as optional, so tsc flags any remaining reader.
export interface WebhookApplication {
  id: string;
  organizationId: string;
  externalId: string | null;
  name: string;
  metadata?: Record<string, unknown> | null;
  rateLimitPerSecond?: number | null;
  rateLimitPerMinute?: number | null;
  rateLimitPerHour?: number | null;
  isDisabled: boolean;
  disabledAt?: string | null;
  disabledReason?: string | null;
  totalEndpoints?: number;
  totalMessagesSent?: number;
  totalMessagesFailed?: number;
  lastEventAt?: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy?: string | null;
  apiKeyId?: string | null;
  sendEventUrl?: string;
  /** Present on list and single-get responses only; computed, not a column. */
  endpointCount?: number;
}

// Every outbound list route (webhook-applications, webhook-endpoints, outbound-messages,
// outbound-messages/dlq/messages) answers `{ data: [...], pagination: { hasMore, nextCursor } }`
// with a server-side page cap of 100. The cursor is opaque: it goes back verbatim as `?cursor=`
// and is never parsed, so a change to its internal format on the server can't break the CLI.
export interface CursorPagination {
  hasMore: boolean;
  nextCursor: string | null;
}

export interface CursorPage<T> {
  data: T[];
  pagination: CursorPagination;
}

export interface PageOptions {
  limit?: number;
  cursor?: string;
}

/** The most rows any outbound list route returns per request. */
export const MAX_PAGE_SIZE = 100;

function pageQuery(params: URLSearchParams, options?: PageOptions): string {
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  const queryString = params.toString();
  return queryString ? `?${queryString}` : '';
}

/**
 * Follow `nextCursor` until `max` rows are collected (default: all of them) or the server reports
 * no more. Pages are requested at min(100, rows still wanted), so the returned `nextCursor` always
 * resumes exactly after the last row returned.
 */
export async function collectPages<T>(
  fetchPage: (page: { limit: number; cursor?: string }) => Promise<ApiResponse<CursorPage<T>>>,
  options: { max?: number; cursor?: string } = {}
): Promise<ApiResponse<CursorPage<T>>> {
  const max = options.max ?? Infinity;
  const items: T[] = [];
  let cursor = options.cursor;
  let hasMore = false;
  let status = 200;

  while (items.length < max) {
    const result = await fetchPage({ limit: Math.min(MAX_PAGE_SIZE, max - items.length), cursor });
    if (result.error) {
      return { error: result.error, status: result.status };
    }
    status = result.status;
    items.push(...(result.data?.data ?? []));

    const nextCursor = result.data?.pagination?.nextCursor ?? null;
    hasMore = result.data?.pagination?.hasMore === true && nextCursor !== null;
    if (!hasMore) break;
    // A server that hands back the cursor it was given would loop forever; stop instead.
    if (nextCursor === cursor) break;
    cursor = nextCursor!;
  }

  return {
    data: { data: items, pagination: { hasMore, nextCursor: hasMore ? cursor ?? null : null } },
    status,
  };
}

/** One page of GET /api/webhook-applications (server default 50, max 100). */
export async function getWebhookApplications(options?: PageOptions): Promise<ApiResponse<CursorPage<WebhookApplication>>> {

  return request<CursorPage<WebhookApplication>>(
    'GET',
    `/api/webhook-applications${pageQuery(new URLSearchParams(), options)}`
  );
}

/** Every application, following the cursor past page one. */
export async function listAllWebhookApplications(): Promise<ApiResponse<CursorPage<WebhookApplication>>> {
  return collectPages((page) => getWebhookApplications(page));
}

export async function getWebhookApplication(appId: string): Promise<ApiResponse<{ data: WebhookApplication }>> {

  return request<{ data: WebhookApplication }>('GET', `/api/webhook-applications/${appId}`);
}

// POST /api/webhook-applications -- createApplicationSchema accepts exactly
// externalId?, name, metadata?, rateLimitPerSecond?, rateLimitPerMinute?, rateLimitPerHour?.
// `uid` and `description` were being sent and silently dropped by z.object(); once that schema
// becomes .strict() they would 400 instead.
export async function createWebhookApplication(data: {
  name: string;
  externalId?: string;
  rateLimitPerMinute?: number;
}): Promise<ApiResponse<{ data: WebhookApplication }>> {

  return request<{ data: WebhookApplication }>('POST', `/api/webhook-applications`, {
    name: data.name,
    externalId: data.externalId,
    rateLimitPerMinute: data.rateLimitPerMinute,
  });
}

// PATCH /api/webhook-applications/:id -- updateApplicationSchema accepts exactly
// name?, metadata?, the three rate limits, isDisabled? and disabledReason?. There is no
// description field on an application, so it is not accepted here either.
export async function updateWebhookApplication(
  appId: string,
  data: {
    name?: string;
    rateLimitPerMinute?: number;
    isDisabled?: boolean;
    disabledReason?: string;
  }
): Promise<ApiResponse<{ data: WebhookApplication }>> {

  return request<{ data: WebhookApplication }>('PATCH', `/api/webhook-applications/${appId}`, data);
}

export async function deleteWebhookApplication(appId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/webhook-applications/${appId}`);
}

// ============================================================================
// Outbound Webhooks - Endpoints
// ============================================================================

// Mirrors formatEndpoint() in api/src/routes/webhook-endpoints.ts (camelCase, real booleans).
// The old snake_case shape (is_active, success_rate, message_count, timeout_ms, ...) was never
// sent by the API, so the list's Success Rate column always read "-".
export interface WebhookEndpoint {
  id: string;
  applicationId: string;
  /** http, polling, or a provider kind (sqs, s3, ...). */
  endpointType?: string;
  url: string;
  /** Polling endpoints: where the consumer pulls from. */
  pollUrl?: string | null;
  /** Strictly ordered, one-at-a-time delivery. */
  fifoEnabled?: boolean;
  description?: string | null;
  /** Masked: the first 12 characters plus "...". The full secret is only on create/rotate. */
  secretPrefix?: string;
  hasSecret?: boolean;
  secretVersion?: number;
  headers?: Array<{ name: string; value: string }>;
  timeoutSeconds?: number;
  isDisabled: boolean;
  disabledAt?: string | null;
  disabledReason?: string | null;
  rateLimitPerSecond?: number | null;
  successStatusCodes?: Array<number | string> | null;
  backoffType?: string | null;
  retryDelays?: number[] | null;
  ipAllowlistNotes?: string | null;
  useStaticIp?: boolean;
  circuitState?: 'closed' | 'open' | 'half_open';
  circuitOpenedAt?: string | null;
  circuitFailureCount?: number;
  circuitFailureThreshold?: number;
  circuitSuccessThreshold?: number;
  circuitCooldownSeconds?: number;
  /** While the circuit is open, keep messages as `held` until it recovers (true, the default) or
   * dead-letter them (false). FIFO and polling endpoints never hold. Migration 0134. */
  holdOnCircuitOpen?: boolean;
  /** GET /webhook-endpoints/:id only: held messages, counted to HELD_COUNT_CAP. */
  heldCount?: number;
  heldCountCapped?: boolean;
  totalMessages?: number;
  totalSuccesses?: number;
  totalFailures?: number;
  avgResponseTimeMs?: number | null;
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
  lastResponseStatus?: number | null;
  isVerified?: boolean;
  verifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy?: string | null;
  apiKeyId?: string | null;
  /** List responses only. */
  subscriptionCount?: number;
  /** Create response only: the plaintext signing secret. */
  secret?: string;
}

/** Success rate in [0,1] from the endpoint's counters, or undefined before its first message. */
export function endpointSuccessRate(endpoint: Pick<WebhookEndpoint, 'totalMessages' | 'totalSuccesses'>): number | undefined {
  const total = endpoint.totalMessages ?? 0;
  if (total <= 0) return undefined;
  return (endpoint.totalSuccesses ?? 0) / total;
}

/** One page of GET /api/webhook-endpoints (server default 50, max 100). */
export async function getWebhookEndpoints(
  appId?: string,
  options?: PageOptions
): Promise<ApiResponse<CursorPage<WebhookEndpoint>>> {

  const params = new URLSearchParams();
  if (appId) params.set('applicationId', appId);
  return request<CursorPage<WebhookEndpoint>>('GET', `/api/webhook-endpoints${pageQuery(params, options)}`);
}

/** Every endpoint (optionally of one application), following the cursor past page one. */
export async function listAllWebhookEndpoints(appId?: string): Promise<ApiResponse<CursorPage<WebhookEndpoint>>> {
  return collectPages((page) => getWebhookEndpoints(appId, page));
}

export async function getWebhookEndpoint(endpointId: string): Promise<ApiResponse<{ data: WebhookEndpoint }>> {

  return request<{ data: WebhookEndpoint }>('GET', `/api/webhook-endpoints/${endpointId}`);
}

export async function createWebhookEndpoint(data: {
  applicationId: string;
  url: string;
  description?: string;
  headers?: Array<{ name: string; value: string }>;
  // API-native units: requests/second (0 = unlimited) and seconds (1-120).
  rateLimitPerSecond?: number;
  timeoutSeconds?: number;
  useStaticIp?: boolean;
  /** Omit to keep the API default (true). */
  holdOnCircuitOpen?: boolean;
}): Promise<ApiResponse<{ data: WebhookEndpoint & { secret: string }; warning?: string }>> {

  return request<{ data: WebhookEndpoint & { secret: string }; warning?: string }>('POST', `/api/webhook-endpoints`, {
    applicationId: data.applicationId,
    url: data.url,
    description: data.description,
    headers: data.headers,
    // Only send when set; the API defaults timeout to 30s / rate limit to unlimited.
    rateLimitPerSecond: data.rateLimitPerSecond,
    timeoutSeconds: data.timeoutSeconds,
    useStaticIp: data.useStaticIp,
    holdOnCircuitOpen: data.holdOnCircuitOpen,
  });
}

export async function updateWebhookEndpoint(
  endpointId: string,
  data: {
    url?: string;
    description?: string;
    headers?: Array<{ name: string; value: string }>;
    // API-native units: requests/second (0 = unlimited) and seconds (1-120).
    rateLimitPerSecond?: number;
    timeoutSeconds?: number;
    isActive?: boolean;
    useStaticIp?: boolean;
    holdOnCircuitOpen?: boolean;
  }
): Promise<ApiResponse<{ data: WebhookEndpoint }>> {

  // The API update schema speaks `isDisabled`, not `isActive`. Translate so
  // `--active/--inactive` actually take effect instead of being silently dropped.
  const body: Record<string, unknown> = {
    url: data.url,
    description: data.description,
    headers: data.headers,
    rateLimitPerSecond: data.rateLimitPerSecond,
    timeoutSeconds: data.timeoutSeconds,
    useStaticIp: data.useStaticIp,
    holdOnCircuitOpen: data.holdOnCircuitOpen,
  };
  if (data.isActive !== undefined) {
    body.isDisabled = !data.isActive;
  }

  return request<{ data: WebhookEndpoint }>('PATCH', `/api/webhook-endpoints/${endpointId}`, body);
}

export async function deleteWebhookEndpoint(endpointId: string): Promise<ApiResponse<{ success: boolean }>> {

  return request<{ success: boolean }>('DELETE', `/api/webhook-endpoints/${endpointId}`);
}

// POST /api/webhook-endpoints/:id/test (api/src/routes/webhook-endpoints.ts). The outcome is
// nested under `delivery`; there is no top-level statusCode/responseTime/error.
export interface EndpointTestResult {
  success: boolean;
  testEvent: { id: string; type: string; timestamp: string };
  delivery: {
    status: 'success' | 'failed';
    responseStatus: number | null;
    responseTimeMs: number | null;
    responseBody: string;
    errorMessage: string | null;
  };
  signature: { header: string; value: string; timestamp: number | string };
}

export async function testWebhookEndpoint(endpointId: string): Promise<ApiResponse<EndpointTestResult>> {

  return request<EndpointTestResult>('POST', `/api/webhook-endpoints/${endpointId}/test`);
}

// POST /api/webhook-endpoints/:id/rotate-secret -- body { gracePeriodSeconds? } (0-86400, server
// default 3600). The response is bare, not wrapped in `data`.
export interface RotateSecretResult {
  secret: string;
  previousSecretExpiresAt: string;
  secretVersion: number;
}

export async function rotateWebhookEndpointSecret(
  endpointId: string,
  options?: { gracePeriodSeconds?: number }
): Promise<ApiResponse<RotateSecretResult>> {

  return request<RotateSecretResult>(
    'POST',
    `/api/webhook-endpoints/${endpointId}/rotate-secret`,
    options?.gracePeriodSeconds !== undefined ? { gracePeriodSeconds: options.gracePeriodSeconds } : {}
  );
}

export async function resetWebhookEndpointCircuit(endpointId: string): Promise<ApiResponse<{ success: boolean; circuitState: string }>> {
  return request<{ success: boolean; circuitState: string }>('POST', `/api/webhook-endpoints/${endpointId}/reset-circuit`);
}

export async function replayFailedWebhookEndpointMessages(
  endpointId: string,
  options?: { since?: string; includeUnattempted?: boolean }
): Promise<ApiResponse<{ data: { replayed: number; newMessageIds: string[] } }>> {
  return request<{ data: { replayed: number; newMessageIds: string[] } }>('POST', `/api/webhook-endpoints/${endpointId}/replay-failed`, {
    since: options?.since,
    includeUnattempted: options?.includeUnattempted,
  });
}

// ============================================================================
// Outbound Webhooks - Send Events
// ============================================================================

// outbound_messages.status. Open-ended on purpose: a status added server-side must still display.
export type OutboundMessageStatus =
  | 'pending'
  | 'processing'
  | 'success'
  | 'failed'
  | 'awaiting_retry'
  | 'awaiting_pull'
  | 'fifo_waiting'
  | 'held'
  | 'exhausted'
  | 'dlq'
  | (string & {});

/** The values `messages list --status` accepts. awaiting_pull: on a polling endpoint, waiting for
 * the consumer to pull it (0115). fifo_waiting: queued behind an earlier message on a FIFO endpoint
 * (0116). held: waiting while the endpoint's circuit is open (0134). */
export const OUTBOUND_MESSAGE_STATUSES = [
  'pending', 'processing', 'success', 'failed', 'awaiting_retry', 'awaiting_pull', 'fifo_waiting', 'held', 'exhausted', 'dlq',
] as const;

// Mirrors the list (GET /outbound-messages) and detail (GET /outbound-messages/:id) mappings in
// api/src/routes/outbound-messages.ts. The detail-only fields are optional.
export interface WebhookMessage {
  id: string;
  eventId: string;
  eventType: string;
  applicationId: string;
  endpointId: string;
  status: OutboundMessageStatus;
  attempts: number;
  maxAttempts: number;
  lastResponseStatus: number | null;
  lastErrorMessage: string | null;
  /** When a held message's hold ends; null for any other status. */
  holdExpiresAt?: string | null;
  createdAt: string;
  completedAt: string | null;
  endpointUrl?: string;
  applicationName?: string;
  // GET /:id only
  subscriptionId?: string | null;
  eventTypeId?: string | null;
  lastErrorType?: string | null;
  payloadKey?: string | null;
  payloadSizeBytes?: number | null;
  payloadHash?: string | null;
  metadata?: unknown;
  priority?: number | null;
  endpointDescription?: string | null;
  traceId?: string | null;
  eventVersion?: string | null;
  deliveredEventVersion?: string | null;
  /** The inbound event and delivery a bridge destination published this event from, or null. */
  bridge?: { inboundEventId: string; deliveryId: string | null; hop: number | null } | null;
  payload?: unknown;
}

// POST /api/send-event (api/src/routes/send-event.ts). `endpointIds` is the plural the API now
// merges with `endpointId`; deployments that predate it strip the plural and fan out to every
// subscribed endpoint, so a single target is ALSO sent as `endpointId`, which every deployment
// honours. The idempotency key goes in the body (honoured everywhere) and as the Idempotency-Key
// header (honoured by newer deployments; the body wins when both are set).
export interface SendEventResult {
  eventId: string;
  messagesQueued: number;
  endpoints: Array<{ id: string; url: string }>;
  /** Of messagesQueued, those held because their endpoint's circuit is open. Absent when none were. */
  messagesHeld?: number;
  eventVersion?: string;
}

export async function sendWebhookEvent(data: {
  applicationId?: string;
  eventType: string;
  payload: unknown;
  endpointIds?: string[];
  idempotencyKey?: string;
}): Promise<ApiResponse<{ data: SendEventResult }>> {

  const endpointIds = data.endpointIds?.filter((id) => id.length > 0);
  const body: Record<string, unknown> = {
    applicationId: data.applicationId,
    eventType: data.eventType,
    payload: data.payload,
  };
  if (endpointIds && endpointIds.length > 0) {
    body.endpointIds = endpointIds;
    if (endpointIds.length === 1) body.endpointId = endpointIds[0];
  }
  const headers: Record<string, string> = {};
  if (data.idempotencyKey) {
    body.idempotencyKey = data.idempotencyKey;
    headers['Idempotency-Key'] = data.idempotencyKey;
  }

  return request<{ data: SendEventResult }>('POST', `/api/send-event`, body, headers);
}

// ============================================================================
// Outbound Webhooks - Messages
// ============================================================================

/** One page of GET /api/outbound-messages (server default 50, max 100). */
export async function getWebhookMessages(options?: PageOptions & {
  applicationId?: string;
  endpointId?: string;
  status?: string;
  eventType?: string;
}): Promise<ApiResponse<CursorPage<WebhookMessage>>> {

  const params = new URLSearchParams();
  if (options?.applicationId) params.set('applicationId', options.applicationId);
  if (options?.endpointId) params.set('endpointId', options.endpointId);
  if (options?.status) params.set('status', options.status);
  if (options?.eventType) params.set('eventType', options.eventType);

  return request<CursorPage<WebhookMessage>>('GET', `/api/outbound-messages${pageQuery(params, options)}`);
}

export async function getWebhookMessage(messageId: string): Promise<ApiResponse<{ data: WebhookMessage }>> {

  return request<{ data: WebhookMessage }>('GET', `/api/outbound-messages/${messageId}`);
}

/** Response of POST /outbound-messages/:id/replay and POST /outbound-messages/dlq/:id/retry. */
export interface MessageReplayResult {
  originalMessageId: string;
  newMessageId: string;
  status: 'queued';
}

export async function retryWebhookMessage(messageId: string): Promise<ApiResponse<{ data: MessageReplayResult }>> {

  // The API exposes `/replay` (there is no `/retry` route for a single message).
  return request<{ data: MessageReplayResult }>('POST', `/api/outbound-messages/${messageId}/replay`);
}

export interface OutboundMessageAttempt {
  id: string;
  messageId: string;
  attemptNumber: number;
  status: string;
  responseStatus?: number;
  responseHeaders?: unknown;
  responseBody?: string;
  responseTimeMs?: number;
  totalTimeMs?: number;
  errorType?: string;
  errorMessage?: string;
  errorCode?: string;
  requestUrl?: string;
  requestHeaders?: unknown;
  requestBodySize?: number;
  triggeredBy?: string;
  triggeredByUser?: string;
  createdAt: string;
  completedAt?: string;
}

export async function getWebhookMessageAttempts(messageId: string): Promise<ApiResponse<{ data: OutboundMessageAttempt[] }>> {

  return request<{ data: OutboundMessageAttempt[] }>('GET', `/api/outbound-messages/${messageId}/attempts`);
}

export interface OutboundStatsSummary {
  pending: number;
  processing: number;
  success: number;
  failed: number;
  awaitingRetry: number;
  held: number;
  exhausted: number;
  dlq: number;
  total: number;
}

export async function getOutboundStatsSummary(): Promise<ApiResponse<{ data: OutboundStatsSummary }>> {

  return request<{ data: OutboundStatsSummary }>('GET', `/api/outbound-messages/stats/summary`);
}

export interface DlqStats {
  total: number;
  byReason: Record<string, number>;
  byEndpoint: Array<{ endpointId: string; endpointUrl?: string; count: number }>;
  byEventType: Array<{ eventType: string; count: number }>;
}

export async function getDlqStats(): Promise<ApiResponse<{ data: DlqStats }>> {

  return request<{ data: DlqStats }>('GET', `/api/outbound-messages/dlq/stats`);
}

// ============================================================================
// Outbound Webhooks - Dead Letter Queue (DLQ)
// ============================================================================

// Mirrors GET /outbound-messages/dlq/messages in api/src/routes/outbound-messages.ts.
export interface DlqMessage {
  id: string;
  eventId: string;
  eventType: string;
  applicationId: string;
  endpointId: string;
  status: OutboundMessageStatus;
  attempts: number;
  maxAttempts: number;
  lastResponseStatus: number | null;
  lastErrorType: string | null;
  lastErrorMessage: string | null;
  dlqReason: string | null;
  dlqMovedAt: string | null;
  dlqRetryCount: number | null;
  dlqLastRetryAt: string | null;
  createdAt: string;
  completedAt: string | null;
  endpointUrl?: string;
  applicationName?: string;
}

/** One page of GET /api/outbound-messages/dlq/messages (server default 50, max 100). */
export async function getDlqMessages(options?: PageOptions & {
  applicationId?: string;
  endpointId?: string;
}): Promise<ApiResponse<CursorPage<DlqMessage>>> {

  const params = new URLSearchParams();
  if (options?.applicationId) params.set('applicationId', options.applicationId);
  if (options?.endpointId) params.set('endpointId', options.endpointId);

  // Use the dedicated DLQ endpoint: it returns `dlqReason` / `lastError*`, which
  // the generic `?status=dlq` list selection does not include.
  return request<CursorPage<DlqMessage>>('GET', `/api/outbound-messages/dlq/messages${pageQuery(params, options)}`);
}

// There is no single-item DLQ route; the generic message detail carries the payload and the
// `last*` fields but not `dlqReason`.
export async function getDlqMessage(messageId: string): Promise<ApiResponse<{ data: WebhookMessage }>> {

  return request<{ data: WebhookMessage }>('GET', `/api/outbound-messages/${messageId}`);
}

// POST /dlq/:id/retry, not /:id/replay: only the DLQ route bumps the original's
// dlq_retry_count / dlq_last_retry_at, and it 404s for a message that is no longer in the DLQ.
export async function retryDlqMessage(messageId: string): Promise<ApiResponse<{ data: MessageReplayResult }>> {

  return request<{ data: MessageReplayResult }>('POST', `/api/outbound-messages/dlq/${messageId}/retry`);
}

/** Response of POST /outbound-messages/dlq/retry-bulk, summed over every 100-id chunk sent. */
export interface DlqBulkRetryResult {
  queued: number;
  skipped: number;
  messages: Array<{ originalMessageId: string; newMessageId: string }>;
}

// POST /dlq/retry-bulk takes at most 100 ids per call; larger selections go in chunks. A chunk with
// no message still in the DLQ answers 404 "No valid DLQ messages found", which counts as skipped.
export async function bulkRetryDlqMessages(messageIds: string[]): Promise<ApiResponse<DlqBulkRetryResult>> {

  const total: DlqBulkRetryResult = { queued: 0, skipped: 0, messages: [] };
  let status = 201;
  for (let i = 0; i < messageIds.length; i += MAX_PAGE_SIZE) {
    const chunk = messageIds.slice(i, i + MAX_PAGE_SIZE);
    const result = await request<{ data: DlqBulkRetryResult }>(
      'POST',
      `/api/outbound-messages/dlq/retry-bulk`,
      { messageIds: chunk }
    );
    if (result.error) {
      if (result.status === 404) {
        total.skipped += chunk.length;
        continue;
      }
      const done = total.queued > 0 ? ` (${total.queued} message(s) were already queued)` : '';
      return { error: `${result.error}${done}`, status: result.status };
    }
    status = result.status;
    total.queued += result.data?.data?.queued ?? 0;
    total.skipped += result.data?.data?.skipped ?? 0;
    total.messages.push(...(result.data?.data?.messages ?? []));
  }
  return { data: total, status };
}

export async function deleteDlqMessage(messageId: string): Promise<ApiResponse<{ success: boolean }>> {

  // DLQ archive/discard lives under /dlq/:id (there is no DELETE /:id route).
  return request<{ success: boolean }>('DELETE', `/api/outbound-messages/dlq/${messageId}`);
}

// ============================================================================
// Audit Logs
// ============================================================================

export interface AuditLog {
  id: string;
  organizationId: string;
  userId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  details: unknown;
  ipAddress: string | null;
  createdAt: string;
  userName: string | null;
  userEmail: string | null;
  apiKeyId: string | null;
  apiKeyName: string | null;
}

export async function getAuditLogs(options?: {
  action?: string;
  entityType?: string;
  userId?: string;
  limit?: number;
  offset?: number;
}): Promise<ApiResponse<{ logs: AuditLog[]; total: number; limit: number; offset: number }>> {

  const params = new URLSearchParams();
  if (options?.action) params.set('action', options.action);
  if (options?.entityType) params.set('entityType', options.entityType);
  if (options?.userId) params.set('userId', options.userId);
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));

  const queryString = params.toString();
  return request<{ logs: AuditLog[]; total: number; limit: number; offset: number }>(
    'GET',
    `/api/audit-logs${queryString ? `?${queryString}` : ''}`
  );
}

export async function getAuditLogActions(): Promise<ApiResponse<{ actions: string[] }>> {
  return request<{ actions: string[] }>('GET', `/api/audit-logs/actions`);
}

export async function getAuditLogUsers(): Promise<ApiResponse<{ users: Array<{ id: string; name: string; email: string }> }>> {
  return request<{ users: Array<{ id: string; name: string; email: string }> }>('GET', `/api/audit-logs/users`);
}

// Not routed through request()/sessionRequest() — the export endpoint returns
// text/csv, and both of those parse the body as JSON, which would corrupt it.
// Like request(), this needs to work with either an API key (implicit-org
// path) or a session (org-explicit path, since a session isn't tied to one org).
export async function exportAuditLogs(): Promise<{ csv?: string; error?: string; status: number }> {
  const apiUrl = getApiUrl();
  const apiKey = getAuthToken();
  const hasApiKey = !!apiKey && apiKey.startsWith('whr_');

  let url: string;
  let bearerToken: string;
  if (hasApiKey) {
    url = `${apiUrl}/api/audit-logs/export`;
    bearerToken = apiKey!;
  } else if (hasSession()) {
    const org = getCurrentOrg();
    if (!org) {
      return { error: 'No organization selected. Run "hookbase org switch <idOrSlug>" first.', status: 0 };
    }
    const sessionToken = getSessionAccessToken();
    if (!sessionToken) {
      return { error: 'Not logged in with a session. Run "hookbase login" first.', status: 0 };
    }
    url = `${apiUrl}/api/organizations/${org.id}/audit-logs/export`;
    bearerToken = sessionToken;
  } else {
    return { error: 'Not authenticated. Run "hookbase login".', status: 0 };
  }

  const doFetch = (token: string) =>
    fetch(url, { method: 'GET', headers: { 'Authorization': `Bearer ${token}` } });

  try {
    let response = await doFetch(bearerToken);

    if (response.status === 401 && !hasApiKey) {
      const refreshed = await refreshSession();
      if (!refreshed) {
        clearSession();
        return { error: 'Session expired. Run "hookbase session login" again.', status: 401 };
      }
      response = await doFetch(getSessionAccessToken()!);
    }

    const rawBody = await response.text();

    if (!response.ok) {
      if (response.status === 401 && !hasApiKey) {
        clearSession();
        return { error: 'Session expired. Run "hookbase session login" again.', status: 401 };
      }
      let errorMsg = `Request failed (HTTP ${response.status})`;
      try {
        const data = JSON.parse(rawBody) as Record<string, unknown>;
        errorMsg = (data.error as string) || (data.message as string) || errorMsg;
      } catch {
        // Non-JSON error body; keep the generic message.
      }
      return { error: errorMsg, status: response.status };
    }

    return { csv: rawBody, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

// ============================================================================
// Two-Factor Authentication (2FA/TOTP)
// ============================================================================

export interface TwoFactorStatus {
  enabled: boolean;
}

export async function get2FAStatus(): Promise<ApiResponse<TwoFactorStatus>> {
  return sessionRequest<TwoFactorStatus>('GET', '/api/auth/2fa/status');
}

export interface TwoFactorSetup {
  secret: string;
  otpauthUrl: string;
}

export async function setup2FA(): Promise<ApiResponse<TwoFactorSetup>> {
  return sessionRequest<TwoFactorSetup>('POST', '/api/auth/2fa/setup');
}

export interface TwoFactorVerifyResult {
  success: boolean;
  recoveryCodes: string[];
  message: string;
}

export async function verify2FA(code: string): Promise<ApiResponse<TwoFactorVerifyResult>> {
  return sessionRequest<TwoFactorVerifyResult>('POST', '/api/auth/2fa/verify', { code });
}

export interface TwoFactorDisableResult {
  success: boolean;
  message: string;
}

export async function disable2FA(code: string, password: string): Promise<ApiResponse<TwoFactorDisableResult>> {
  return sessionRequest<TwoFactorDisableResult>('POST', '/api/auth/2fa/disable', { code, password });
}

export interface RecoveryCodesResult {
  success: boolean;
  recoveryCodes: string[];
}

export async function regenerateRecoveryCodes(code: string): Promise<ApiResponse<RecoveryCodesResult>> {
  return sessionRequest<RecoveryCodesResult>('POST', '/api/auth/2fa/recovery-codes', { code });
}
