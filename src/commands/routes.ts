import { input, confirm, select, checkbox, number } from '@inquirer/prompts';
import { ExitPromptError } from '@inquirer/core';
import * as api from '../lib/api.js';
import { loadTransformEngines, transformEngineChoices, engineUnavailableMessage } from '../lib/transformEngines.js';
import * as logger from '../lib/logger.js';
import { askAdvanced, gatedPrompt, ensureFeature, loadFeatures } from '../lib/advanced.js';

import { requireAuth } from '../lib/requireAuth.js';
import { formatOutput } from '../lib/output.js';
import {
  formatRouteMode, formatSampleRate, formatShadowStatus, isShadowDestination, isShadowRoute, parseSampleRate,
  sanitizeTerminalText, shadowErrorMessage, shadowReasonText, truncateText,
} from '../lib/shadow.js';

/** Helper to check if an error is a prompt cancellation (Ctrl+C) */
function isPromptCancelled(error: unknown): boolean {
  return error instanceof ExitPromptError ||
    (error instanceof Error && error.name === 'ExitPromptError');
}

const FILTER_OPERATORS = [
  'equals', 'not_equals', 'contains', 'starts_with', 'ends_with',
  'exists', 'not_exists', 'greater_than', 'less_than', 'regex',
] as const;

/** Resolve an id-or-slug-or-name against a fetched list; undefined if no match. */
function resolveOne(value: string, items: Array<{ id: string; name?: string; slug?: string }>): string | undefined {
  const v = value.trim();
  const m = items.find((i) => i.id === v || i.slug === v || i.name === v);
  return m?.id;
}

/** Prompt for a list of filter conditions (blank field ends the loop). */
export async function promptFilterConditions(): Promise<api.FilterCondition[]> {
  const conditions: api.FilterCondition[] = [];
  for (;;) {
    // Conditions read the payload only: "headers.x" reads a payload field named headers.
    const field = await input({ message: 'Payload field path, e.g. data.object.status (blank to finish):' });
    if (!field.trim()) break;
    const operator = await select({
      message: 'Operator:',
      choices: FILTER_OPERATORS.map((o) => ({ name: o, value: o })),
    });
    let value: string | undefined;
    if (operator !== 'exists' && operator !== 'not_exists') {
      value = await input({ message: 'Value:' });
    }
    conditions.push({ field: field.trim(), operator, value });
  }
  return conditions;
}

/** Create a transform inline; returns its id or null on failure. */
async function createTransformInline(): Promise<string | null> {
  const name = await input({ message: 'Transform name:', validate: (v) => v.length > 0 || 'Required' });
  const transformType = await select({
    message: 'Transform type:',
    choices: transformEngineChoices(await loadTransformEngines()),
    default: 'jsonata',
  }) as api.TransformType;
  const code = await input({ message: 'Transform code:', validate: (v) => v.length > 0 || 'Required' });
  const res = await api.createTransform({ name, code, transformType });
  if (res.error || !res.data?.transform) {
    logger.error(`Transform not created: ${engineUnavailableMessage(res) ?? (res.error || 'unknown error')}`);
    return null;
  }
  logger.dim(`  Created transform ${res.data.transform.id}`);
  return res.data.transform.id;
}

/** Create a validation schema inline; returns its id or null on failure. */
async function createSchemaInline(): Promise<string | null> {
  const name = await input({ message: 'Schema name:', validate: (v) => v.length > 0 || 'Required' });
  const raw = await input({ message: 'JSON Schema (paste a JSON object):' });
  let jsonSchema: unknown;
  try {
    jsonSchema = JSON.parse(raw);
  } catch {
    logger.error('Invalid JSON; schema not created');
    return null;
  }
  const res = await api.createSchema({ name, jsonSchema });
  if (res.error || !res.data?.schema) {
    logger.error(`Schema not created: ${res.error || 'unknown error'}`);
    return null;
  }
  logger.dim(`  Created schema ${res.data.schema.id}`);
  return res.data.schema.id;
}

/** Prompt for a notification channel's type-specific config (matches the API's
 * validateChannelConfig contract). */
export async function promptChannelConfig(type: api.NotificationChannel['type']): Promise<Record<string, unknown>> {
  switch (type) {
    case 'email': {
      const raw = await input({ message: 'Recipient emails (comma-separated):' });
      return { emails: raw.split(',').map((e) => e.trim()).filter(Boolean) };
    }
    case 'slack':
      return { webhookUrl: await input({ message: 'Slack webhook URL (https://hooks.slack.com/…):' }) };
    case 'teams':
      return { webhookUrl: await input({ message: 'Teams webhook URL (…webhook.office.com/…):' }) };
    case 'discord':
      return { webhookUrl: await input({ message: 'Discord webhook URL (https://discord.com/api/webhooks/…):' }) };
    case 'pagerduty':
      return { routingKey: await input({ message: 'PagerDuty routing key (32 chars):' }) };
    case 'webhook':
      return { url: await input({ message: 'Webhook URL (http/https):' }) };
    default:
      return {};
  }
}

/** Create a notification channel inline; returns its id or null on failure. */
async function createChannelInline(): Promise<string | null> {
  const name = await input({ message: 'Channel name:', validate: (v) => v.length > 0 || 'Required' });
  const type = await select({
    message: 'Channel type:',
    choices: [
      { name: 'Slack', value: 'slack' },
      { name: 'Webhook', value: 'webhook' },
      { name: 'Email', value: 'email' },
      { name: 'Microsoft Teams', value: 'teams' },
      { name: 'PagerDuty', value: 'pagerduty' },
      { name: 'Discord', value: 'discord' },
    ],
  }) as api.NotificationChannel['type'];
  const cfg = await promptChannelConfig(type);
  const res = await api.createNotificationChannel({ name, type, config: cfg });
  if (res.error || !res.data?.channel) {
    logger.error(`Channel not created: ${res.error || 'unknown error'}`);
    return null;
  }
  logger.dim(`  Created channel ${res.data.channel.id}`);
  return res.data.channel.id;
}

/** Interactive advanced sub-prompts for a route, each gated by plan feature.
 * Mutates routeData; appends channel ids to link post-creation into channelLinks. */
async function runRouteAdvancedWizard(
  routeData: NonNullable<Parameters<typeof api.createRoute>[0]>,
  channelLinks: string[],
  primaryDestinationId: string,
  shadow = false,
): Promise<void> {
  // ---- Filter (ungated) ----
  const filterChoice = await select({
    message: 'Apply a filter?',
    choices: [
      { name: 'None', value: 'none' },
      { name: 'Pick an existing filter', value: 'pick' },
      { name: 'Create conditions inline', value: 'create' },
    ],
    default: 'none',
  });
  if (filterChoice === 'pick') {
    const items = (await api.getFilters()).data?.filters || [];
    if (items.length === 0) logger.dim('  No existing filters');
    else routeData.filterId = await select({ message: 'Filter:', choices: items.map((f) => ({ name: api.isFilterActive(f) ? f.name : `${f.name} (off: the route forwards every event)`, value: f.id })) });
  } else if (filterChoice === 'create') {
    const conditions = await promptFilterConditions();
    if (conditions.length > 0) {
      routeData.filterConditions = conditions;
      routeData.filterLogic = conditions.length > 1
        ? await select({ message: 'Combine conditions with:', choices: [{ name: 'AND', value: 'AND' }, { name: 'OR', value: 'OR' }], default: 'AND' }) as 'AND' | 'OR'
        : 'AND';
    }
  }

  // ---- Transform (transforms) ----
  await gatedPrompt('transforms', 'Transforms', async () => {
    const choice = await select({
      message: 'Apply a transform?',
      choices: [{ name: 'None', value: 'none' }, { name: 'Pick existing', value: 'pick' }, { name: 'Create new', value: 'create' }],
      default: 'none',
    });
    if (choice === 'pick') {
      const items = (await api.getTransforms()).data?.transforms || [];
      if (items.length === 0) logger.dim('  No existing transforms');
      else routeData.transformId = await select({ message: 'Transform:', choices: items.map((t) => ({ name: t.name, value: t.id })) });
    } else if (choice === 'create') {
      const id = await createTransformInline();
      if (id) routeData.transformId = id;
    }
  }, undefined);

  // ---- Validation schema (schemas) ----
  await gatedPrompt('schemas', 'Validation schemas', async () => {
    const choice = await select({
      message: 'Validate payloads against a JSON schema?',
      choices: [{ name: 'None', value: 'none' }, { name: 'Pick existing', value: 'pick' }, { name: 'Create new', value: 'create' }],
      default: 'none',
    });
    if (choice === 'pick') {
      const items = (await api.getSchemas()).data?.schemas || [];
      if (items.length === 0) logger.dim('  No existing schemas');
      else routeData.schemaId = await select({ message: 'Schema:', choices: items.map((s) => ({ name: s.name, value: s.id })) });
    } else if (choice === 'create') {
      const id = await createSchemaInline();
      if (id) routeData.schemaId = id;
    }
  }, undefined);

  // A shadow route's copies never fail over, open a circuit or raise failure alerts (the shadow
  // consumer touches none of them), so the rest of the wizard doesn't apply.
  if (shadow) {
    logger.dim('  Failover, the circuit breaker and failure notifications don\'t apply to a shadow route.');
    return;
  }

  // ---- Failover destinations (failover) ----
  await gatedPrompt('failover', 'Failover destinations', async () => {
    // Failover targets are live destinations only (the API refuses a shadow one).
    const dests = ((await api.getDestinations()).data?.destinations || [])
      .filter((d) => d.id !== primaryDestinationId && !isShadowDestination(d));
    if (dests.length === 0) { logger.dim('  No other destinations to fail over to'); return; }
    const picked = await checkbox({
      message: 'Failover destinations (max 3):',
      choices: dests.map((d) => ({ name: `${d.name}${d.url ? ` (${d.url})` : ''}`, value: d.id })),
    });
    if (picked.length > 0) {
      routeData.failoverDestinationIds = picked.slice(0, 3);
      routeData.failoverAfterAttempts = (await number({ message: 'Fail over after N attempts (1-5):', min: 1, max: 5, default: 3, required: false })) ?? 3;
    }
  }, undefined);

  // ---- Circuit breaker (circuit_breaker) ----
  await gatedPrompt('circuit_breaker', 'Circuit breaker', async () => {
    if (await confirm({ message: 'Configure a circuit breaker?', default: false })) {
      const failures = await number({ message: 'Open circuit after N consecutive failures:', min: 1, max: 100, default: 5, required: false });
      if (failures) routeData.circuitFailureThreshold = failures;
      const cooldown = await number({ message: 'Cooldown before probing again (seconds):', min: 1, max: 86400, default: 60, required: false });
      if (cooldown) routeData.circuitCooldownSeconds = cooldown;
      const probes = await number({ message: 'Successful probes required to close circuit:', min: 1, max: 100, default: 1, required: false });
      if (probes) routeData.circuitProbeSuccessThreshold = probes;
    }
  }, undefined);

  // ---- Notifications: email (ungated) ----
  if (await confirm({ message: 'Send failure notifications by email?', default: false })) {
    const emails = await input({ message: 'Notify emails (comma-separated):' });
    const list = emails.split(',').map((e) => e.trim()).filter(Boolean);
    if (list.length > 0) {
      routeData.notifyEmails = list.join(',');
      routeData.notifyOnFailure = true;
      routeData.notifyOnRecovery = true;
    }
  }

  // ---- Notifications: channels (notification_channels) ----
  await gatedPrompt('notification_channels', 'Notification channels', async () => {
    const choice = await select({
      message: 'Notify a channel (Slack, webhook, …) on failure?',
      choices: [{ name: 'None', value: 'none' }, { name: 'Pick existing', value: 'pick' }, { name: 'Create new', value: 'create' }],
      default: 'none',
    });
    if (choice === 'pick') {
      const items = (await api.getNotificationChannels()).data?.channels || [];
      if (items.length === 0) logger.dim('  No existing channels');
      else channelLinks.push(await select({ message: 'Channel:', choices: items.map((ch) => ({ name: `${ch.name} (${ch.type})`, value: ch.id })) }));
    } else if (choice === 'create') {
      const id = await createChannelInline();
      if (id) channelLinks.push(id);
    }
  }, undefined);
}

/** Said when a --sample-rate had more precision than the API keeps. */
function roundedNote(rate: number): string {
  return `Sample rate rounded to ${formatSampleRate(rate)} (Hookbase keeps it in steps of 0.01%).`;
}

function formatCircuit(state?: string): string {
  switch (state) {
    case 'closed': return logger.green('closed');
    case 'open': return logger.red('open');
    case 'half_open': return logger.yellow('half_open');
    default: return logger.dimText('-');
  }
}

export async function routesListCommand(options: { json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Fetching routes...');
  const result = await api.getRoutes();

  if (result.error) {
    spinner.fail('Failed to fetch routes');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  const routes = result.data?.routes || [];

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(routes, options.xml, options.yaml));
    return;
  }

  if (routes.length === 0) {
    logger.info('No routes found');
    logger.dim('Create one with "hookbase routes create"');
    return;
  }

  logger.table(
    // GET /routes carries no delivery count (the old Deliveries column always read 0); show the circuit.
    // A shadow route has no circuit (its copies never open one), so its Circuit cell is '-'.
    ['ID', 'Name', 'Source', 'Destination', 'Mode', 'Priority', 'Status', 'Circuit'],
    routes.map((r: any) => [
      r.id || '-',
      r.name || '-',
      r.source_name || r.sourceName || r.source_id || r.sourceId || '-',
      r.destination_name || r.destinationName || r.destination_id || r.destinationId || '-',
      isShadowRoute(r) ? logger.cyan(formatRouteMode(r)) : formatRouteMode(r),
      String(r.priority ?? 0),
      (r.is_active ?? r.isActive) ? logger.green('active') : logger.dimText('inactive'),
      isShadowRoute(r) ? logger.dimText('-') : formatCircuit(r.circuitState),
    ])
  );
}

/** Resolve advanced route flags into routeData (+ channel links), gated by plan
 * feature. Returns false to abort (feature denied or an id/slug didn't resolve). */
async function applyRouteAdvancedFlags(
  options: {
    transform?: string; schema?: string; filter?: string;
    failover?: string; failoverAfter?: string;
    circuitCooldown?: string; circuitFailures?: string;
    notifyEmails?: string; notifyChannel?: string[];
  },
  routeData: NonNullable<Parameters<typeof api.createRoute>[0]>,
  channelLinks: string[],
  primaryDestinationId: string,
): Promise<boolean> {
  if (options.transform !== undefined) {
    if (!ensureFeature('transforms', 'Transforms')) return false;
    const id = resolveOne(options.transform, (await api.getTransforms()).data?.transforms || []);
    if (!id) { logger.error(`Transform "${options.transform}" not found`); return false; }
    routeData.transformId = id;
  }
  if (options.schema !== undefined) {
    if (!ensureFeature('schemas', 'Validation schemas')) return false;
    const id = resolveOne(options.schema, (await api.getSchemas()).data?.schemas || []);
    if (!id) { logger.error(`Schema "${options.schema}" not found`); return false; }
    routeData.schemaId = id;
  }
  if (options.filter !== undefined) {
    const filters = (await api.getFilters()).data?.filters || [];
    const id = resolveOne(options.filter, filters);
    if (!id) { logger.error(`Filter "${options.filter}" not found`); return false; }
    routeData.filterId = id;
    const filter = filters.find((f) => f.id === id);
    if (filter && !api.isFilterActive(filter)) {
      logger.warn(`Filter "${options.filter}" is off: the route forwards every event that passes its schema until the filter is turned on ("hookbase filters update ${id} --active").`);
    }
  }
  if (options.failover !== undefined) {
    if (!ensureFeature('failover', 'Failover destinations')) return false;
    const dests = (await api.getDestinations()).data?.destinations || [];
    const ids: string[] = [];
    for (const token of options.failover.split(',').map((s) => s.trim()).filter(Boolean)) {
      const id = resolveOne(token, dests);
      if (!id) { logger.error(`Failover destination "${token}" not found`); return false; }
      if (id === primaryDestinationId) { logger.error('Failover destinations cannot include the primary destination'); return false; }
      if (dests.some((d) => d.id === id && isShadowDestination(d))) {
        logger.error(`Failover destination "${token}" is a shadow destination; failover destinations must be live ones`);
        return false;
      }
      ids.push(id);
    }
    if (ids.length > 0) {
      routeData.failoverDestinationIds = ids.slice(0, 3);
      routeData.failoverAfterAttempts = options.failoverAfter ? parseInt(options.failoverAfter, 10) : 3;
    }
  } else if (options.failoverAfter !== undefined) {
    routeData.failoverAfterAttempts = parseInt(options.failoverAfter, 10);
  }
  if (options.circuitCooldown !== undefined || options.circuitFailures !== undefined) {
    if (!ensureFeature('circuit_breaker', 'Circuit breaker')) return false;
    if (options.circuitCooldown !== undefined) routeData.circuitCooldownSeconds = parseInt(options.circuitCooldown, 10);
    if (options.circuitFailures !== undefined) routeData.circuitFailureThreshold = parseInt(options.circuitFailures, 10);
  }
  if (options.notifyEmails !== undefined) {
    const list = options.notifyEmails.split(',').map((e) => e.trim()).filter(Boolean);
    if (list.length > 0) {
      routeData.notifyEmails = list.join(',');
      routeData.notifyOnFailure = true;
      routeData.notifyOnRecovery = true;
    }
  }
  if (options.notifyChannel && options.notifyChannel.length > 0) {
    if (!ensureFeature('notification_channels', 'Notification channels')) return false;
    const items = (await api.getNotificationChannels()).data?.channels || [];
    for (const token of options.notifyChannel) {
      const id = resolveOne(token, items);
      if (!id) { logger.error(`Notification channel "${token}" not found`); return false; }
      channelLinks.push(id);
    }
  }
  return true;
}

export async function routesCreateCommand(options: {
  name?: string;
  source?: string;
  destination?: string;
  priority?: string;
  transform?: string;
  schema?: string;
  filter?: string;
  failover?: string;
  failoverAfter?: string;
  circuitCooldown?: string;
  circuitFailures?: string;
  notifyEmails?: string;
  notifyChannel?: string[];
  /** --hold-on-circuit-open / --no-hold-on-circuit-open; undefined keeps the API default (hold). */
  holdOnCircuitOpen?: boolean;
  /** Shadow routes only: a fraction (0.05) or a percentage (5%). */
  sampleRate?: string;
  yes?: boolean;
  json?: boolean;
  xml?: boolean;
  yaml?: boolean;
}): Promise<void> {
  requireAuth();

  // Checked before any call, so a typo doesn't cost a round trip (or a half-answered wizard).
  let sampleRate: number | undefined;
  if (options.sampleRate !== undefined) {
    const parsed = parseSampleRate(options.sampleRate);
    if (!parsed.ok) { logger.error(parsed.error); return; }
    sampleRate = parsed.rate;
    if (parsed.rounded && !(options.json || options.xml || options.yaml)) logger.dim(roundedNote(parsed.rate));
  }

  let name = options.name;
  let sourceId = options.source;
  let destinationId = options.destination;
  let priority = options.priority ? parseInt(options.priority, 10) : 0;

  const routeData: NonNullable<Parameters<typeof api.createRoute>[0]> = { name: '', sourceId: '', destinationId: '' };
  const channelLinks: string[] = [];

  const anyAdvancedFlag =
    options.transform !== undefined || options.schema !== undefined ||
    options.filter !== undefined || options.failover !== undefined ||
    options.failoverAfter !== undefined || options.circuitCooldown !== undefined ||
    options.circuitFailures !== undefined || options.notifyEmails !== undefined ||
    (options.notifyChannel !== undefined && options.notifyChannel.length > 0);

  // Interactive mode - wrapped in try-catch to handle Ctrl+C gracefully
  try {
    // Fetch sources/destinations up front — used both to prompt and to resolve
    // id/slug/name flags to real ids (so failover exclusion + create work).
    const [sourcesResult, destinationsResult] = await Promise.all([api.getSources(), api.getDestinations()]);
    const sources = sourcesResult.data?.sources || [];
    const destinations = destinationsResult.data?.destinations || [];

    if (sources.length === 0) { logger.error('No sources found. Create a source first with "hookbase sources create"'); return; }
    if (destinations.length === 0) { logger.error('No destinations found. Create a destination first with "hookbase destinations create"'); return; }

    name = name || await input({ message: 'Route name:', validate: (value) => value.length > 0 || 'Name is required' });

    if (sourceId) {
      const rid = resolveOne(sourceId, sources);
      if (!rid) { logger.error(`Source "${sourceId}" not found`); return; }
      sourceId = rid;
    } else {
      sourceId = await select({ message: 'Select source:', choices: sources.map((s) => ({ name: `${s.name} (${s.slug})`, value: s.id })) });
    }

    if (destinationId) {
      const rid = resolveOne(destinationId, destinations);
      if (!rid) { logger.error(`Destination "${destinationId}" not found`); return; }
      destinationId = rid;
    } else {
      destinationId = await select({
        message: 'Select destination:',
        choices: destinations.map((d) => ({ name: `${d.name} (${d.url || d.type || d.slug})${isShadowDestination(d) ? ' [shadow]' : ''}`, value: d.id })),
      });
    }

    // Shadow traffic: the route's mode is its destination's purpose. Refuse what the API would
    // (SAMPLE_RATE_NOT_ALLOWED, SHADOW_ROUTE_FAILOVER) before asking anything else. A destination
    // without a purpose (an API from before shadow traffic) is left for the API to judge.
    const chosen = destinations.find((d) => d.id === destinationId);
    const shadow = !!chosen && isShadowDestination(chosen);
    if (sampleRate !== undefined && chosen?.purpose === 'live') {
      logger.error(`--sample-rate applies only to a route to a shadow destination, and "${chosen.name}" is live (a live route delivers every matching event). Create a shadow destination with "hookbase inbound destinations create --shadow".`);
      return;
    }
    if (shadow && options.failover !== undefined) {
      logger.error(`"${chosen!.name}" is a shadow destination, and a shadow route can't have failover destinations. Leave out --failover.`);
      return;
    }
    if (shadow) {
      await loadFeatures();
      if (!ensureFeature('shadow_routes', 'Shadow traffic')) return;
      const noEffect = [
        options.failoverAfter !== undefined && '--failover-after',
        options.circuitCooldown !== undefined && '--circuit-cooldown',
        options.circuitFailures !== undefined && '--circuit-failures',
        options.holdOnCircuitOpen !== undefined && '--[no-]hold-on-circuit-open',
        options.notifyEmails !== undefined && '--notify-emails',
        options.notifyChannel !== undefined && options.notifyChannel.length > 0 && '--notify-channel',
      ].filter(Boolean);
      if (noEffect.length > 0 && !(options.json || options.xml || options.yaml)) {
        logger.warn(`${noEffect.join(', ')} ${noEffect.length === 1 ? 'has' : 'have'} no effect on a shadow route: its copies never fail over, open a circuit or send failure notifications.`);
      }
      // The share to copy: asked in the interactive path, 100% (the API default) otherwise.
      if (sampleRate === undefined && !options.name) {
        const raw = await input({
          message: 'Sample rate (share of matching events to copy, e.g. 5% or 0.05):',
          default: '100%',
          validate: (value) => {
            const parsed = parseSampleRate(value);
            return parsed.ok || parsed.error;
          },
        });
        const parsed = parseSampleRate(raw);
        if (parsed.ok) {
          sampleRate = parsed.rate;
          if (parsed.rounded) logger.dim(roundedNote(parsed.rate));
        }
      }
    }

    // Basic-path priority prompt (interactive only, no --priority given).
    if (!options.name && options.priority === undefined) {
      const setPriority = await confirm({ message: 'Set a custom priority? (default is 0)', default: false });
      if (setPriority) {
        const priorityInput = await input({ message: 'Priority (higher = runs first):', default: '0', validate: (value) => !isNaN(parseInt(value, 10)) || 'Must be a number' });
        priority = parseInt(priorityInput, 10);
      }
    }

    // Advanced flags (scripting).
    if (anyAdvancedFlag) {
      await loadFeatures();
      if (!await applyRouteAdvancedFlags(options, routeData, channelLinks, destinationId!)) return;
    }

    // Advanced wizard (interactive) — skipped when -n, --yes, or advanced flags given.
    if (await askAdvanced('route', options.yes || anyAdvancedFlag || !!options.name)) {
      await loadFeatures();
      await runRouteAdvancedWizard(routeData, channelLinks, destinationId!, shadow);
    }

    if (!options.yes && !options.name) {
      const confirmed = await confirm({ message: `Create route "${name}"?`, default: true });
      if (!confirmed) { logger.info('Cancelled'); return; }
    }
  } catch (error) {
    if (isPromptCancelled(error)) {
      logger.log('');
      logger.info('Cancelled');
      return;
    }
    throw error;
  }

  routeData.name = name!;
  routeData.sourceId = sourceId!;
  routeData.destinationId = destinationId!;
  routeData.priority = priority;
  if (options.holdOnCircuitOpen !== undefined) routeData.holdOnCircuitOpen = options.holdOnCircuitOpen;
  if (sampleRate !== undefined) routeData.sampleRate = sampleRate;

  const spinner = logger.spinner('Creating route...');
  const result = await api.createRoute(routeData);

  if (result.error) {
    spinner.fail('Failed to create route');
    logger.error(shadowErrorMessage(result));
    return;
  }

  spinner.succeed('Route created');

  const route = result.data?.route;

  // Link any notification channels chosen during advanced setup.
  if (route && channelLinks.length > 0) {
    for (const channelId of channelLinks) {
      const linkRes = await api.linkNotificationChannel(channelId, { routeId: route.id, notifyOnFailure: true, notifyOnRecovery: true });
      if (linkRes.error) logger.warn(`Could not link channel ${channelId}: ${linkRes.error}`);
    }
  }

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(route, options.xml, options.yaml));
    return;
  }

  if (route) {
    const lines = [
      `ID:          ${route.id}`,
      `Name:        ${route.name}`,
      `Source:      ${route.source_name || (route as any).sourceName || route.source_id || (route as any).sourceId}`,
      `Destination: ${route.destination_name || (route as any).destinationName || route.destination_id || (route as any).destinationId}`,
      `Priority:    ${route.priority}`,
    ];
    if (route.mode !== undefined) lines.push(`Mode:        ${formatRouteMode(route)}`);
    logger.log('');
    logger.box('Route Created', lines.join('\n'));
    if (isShadowRoute(route)) {
      logger.dim(`Copies show in the shadow log: hookbase inbound routes shadow-log ${route.id}`);
    }
  }
}

export async function routesGetCommand(
  routeId: string,
  options: { json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Fetching route...');
  const result = await api.getRoute(routeId);

  if (result.error) {
    spinner.fail('Failed to fetch route');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  const route: any = result.data?.route;

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(route, options.xml, options.yaml));
    return;
  }

  if (!route) {
    logger.error('Route not found');
    return;
  }

  logger.log('');
  logger.log(logger.bold('Route Details'));
  logger.log('');
  logger.log(`ID:          ${route.id}`);
  logger.log(`Name:        ${route.name}`);
  logger.log(`Source:      ${route.source_name || route.sourceName || route.source_id || route.sourceId}`);
  logger.log(`Destination: ${route.destination_name || route.destinationName || route.destination_id || route.destinationId}`);
  logger.log(`Priority:    ${route.priority}`);
  const shadow = isShadowRoute(route);
  if (route.mode !== undefined) {
    logger.log(`Mode:        ${shadow ? logger.cyan('shadow') + logger.dimText(' (sampled, scrubbed copies; no deliveries)') : 'live'}`);
  }
  if (shadow) logger.log(`Sample Rate: ${formatSampleRate(route.sampleRate)} of matching events`);
  logger.log(`Status:      ${(route.is_active ?? route.isActive) ? logger.green('active') : logger.red('inactive')}`);
  if (route.filter_id || route.filterId) logger.log(`Filter:      ${route.filter_id || route.filterId}`);
  if (route.transform_id || route.transformId) logger.log(`Transform:   ${route.transform_id || route.transformId}`);
  if (shadow) {
    // Copies never open a circuit, hold or create deliveries; their outcomes are in the shadow log.
    logger.log(`Shadow Log:  ${logger.dimText(`hookbase inbound routes shadow-log ${route.id}`)}`);
    logger.log('');
    return;
  }
  if (route.circuitState) logger.log(`Circuit:     ${formatCircuit(route.circuitState)}`);
  // The API stores true by default, so only an explicit false dead-letters. Routes have no FIFO or
  // polling mode; inbound holds need a plan with the circuit breaker (Pro, Business).
  logger.log(`On Open:     ${route.holdOnCircuitOpen === false ? 'dead-letter deliveries' : `hold deliveries until the circuit recovers ${logger.dimText('(circuit breaker plans)')}`}`);
  if (route.heldCount !== undefined) {
    const held = api.formatHeldCount(route);
    logger.log(`Held:        ${route.heldCount > 0 ? logger.cyan(held) : held}`);
  }
  // GET /routes/:id has no delivery count; only show one when a server sends it.
  const deliveryCount = route.delivery_count ?? route.deliveryCount;
  if (deliveryCount !== undefined) logger.log(`Deliveries:  ${deliveryCount}`);
  logger.log('');
}

export async function routesUpdateCommand(
  routeId: string,
  options: {
    name?: string;
    source?: string;
    destination?: string;
    priority?: string;
    active?: boolean;
    inactive?: boolean;
    holdOnCircuitOpen?: boolean;
    /** Shadow routes only; the API refuses it on a live route (SAMPLE_RATE_NOT_ALLOWED). */
    sampleRate?: string;
    json?: boolean;
    xml?: boolean;
    yaml?: boolean;
  }
): Promise<void> {
  requireAuth();

  const updateData: Parameters<typeof api.updateRoute>[1] = {};

  if (options.sampleRate !== undefined) {
    const parsed = parseSampleRate(options.sampleRate);
    if (!parsed.ok) { logger.error(parsed.error); return; }
    updateData.sampleRate = parsed.rate;
    if (parsed.rounded && !(options.json || options.xml || options.yaml)) logger.dim(roundedNote(parsed.rate));
  }

  if (options.name) updateData.name = options.name;
  if (options.source) updateData.sourceId = options.source;
  if (options.destination) updateData.destinationId = options.destination;
  if (options.priority) updateData.priority = parseInt(options.priority, 10);
  if (options.active) updateData.isActive = true;
  if (options.inactive) updateData.isActive = false;
  if (options.holdOnCircuitOpen !== undefined) updateData.holdOnCircuitOpen = options.holdOnCircuitOpen;

  if (Object.keys(updateData).length === 0) {
    logger.error('No updates specified. Use --name, --source, --destination, --priority, --active, --inactive, --sample-rate, or --[no-]hold-on-circuit-open');
    return;
  }

  const spinner = logger.spinner('Updating route...');
  const result = await api.updateRoute(routeId, updateData);

  if (result.error) {
    spinner.fail('Failed to update route');
    logger.error(shadowErrorMessage(result));
    return;
  }

  spinner.succeed('Route updated');

  if (options.json || options.xml || options.yaml) {
    // PATCH answers { success: true }; print the updated route, as `sources update` does.
    const updated = await api.getRoute(routeId);
    console.log(formatOutput(updated.data?.route ?? result.data, options.xml, options.yaml));
  }
}

export async function routesDeleteCommand(
  routeId: string,
  options: { yes?: boolean; json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  try {
    if (!options.yes) {
      const confirmed = await confirm({
        message: `Are you sure you want to delete route ${routeId}? This cannot be undone.`,
        default: false,
      });
      if (!confirmed) {
        logger.info('Cancelled');
        return;
      }
    }
  } catch (error) {
    if (isPromptCancelled(error)) {
      logger.log('');
      logger.info('Cancelled');
      return;
    }
    throw error;
  }

  const spinner = logger.spinner('Deleting route...');
  const result = await api.deleteRoute(routeId);

  if (result.error) {
    spinner.fail('Failed to delete route');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Route deleted');

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput({ success: true, routeId }, options.xml, options.yaml));
  }
}

export async function routesCircuitStatusCommand(
  routeId: string,
  options: { json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();
  await loadFeatures();
  if (!ensureFeature('circuit_breaker', 'Circuit breaker')) return;

  const spinner = logger.spinner('Fetching circuit breaker status...');
  const result = await api.getRouteCircuitStatus(routeId);

  if (result.error) {
    spinner.fail('Failed to fetch circuit breaker status');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(result.data, options.xml, options.yaml));
    return;
  }

  const s = result.data;
  if (!s) { logger.error('Route not found'); return; }

  const stateColor = s.circuitState === 'open' ? logger.red : s.circuitState === 'half_open' ? logger.yellow : logger.green;
  logger.log('');
  logger.log(logger.bold('Circuit Breaker Status'));
  logger.log('');
  logger.log(`State:                 ${stateColor(s.circuitState)}`);
  logger.log(`Consecutive Failures:  ${s.consecutiveFailures}`);
  logger.log(`Failure Threshold:     ${s.failureThreshold}`);
  logger.log(`Cooldown:              ${s.cooldownSeconds}s`);
  logger.log(`Probe Success Needed:  ${s.probeSuccessThreshold}`);
  logger.log(`Probe Attempts:        ${s.probeAttempts}`);
  if (s.circuitOpenedAt) {
    logger.log(`Opened At:             ${s.circuitOpenedAt}`);
  }
  if (s.timeUntilProbeSeconds !== null) {
    logger.log(`Time Until Probe:      ${s.timeUntilProbeSeconds}s`);
  }
  logger.log('');
}

export async function routesResetCircuitCommand(
  routeId: string,
  options: { json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();
  await loadFeatures();
  if (!ensureFeature('circuit_breaker', 'Circuit breaker')) return;

  const spinner = logger.spinner('Resetting circuit breaker...');
  const result = await api.resetRouteCircuit(routeId);

  if (result.error) {
    spinner.fail('Failed to reset circuit breaker');
    logger.error(result.error);
    return;
  }

  spinner.succeed(`Circuit breaker reset (was: ${result.data?.previousState ?? 'closed'})`);

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(result.data, options.xml, options.yaml));
  }
}

export async function routesCircuitConfigCommand(
  routeId: string,
  options: { cooldown?: string; failureThreshold?: string; probeSuccessThreshold?: string; json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();
  await loadFeatures();
  if (!ensureFeature('circuit_breaker', 'Circuit breaker')) return;

  const updateData: { circuitCooldownSeconds?: number; circuitFailureThreshold?: number; circuitProbeSuccessThreshold?: number } = {};
  if (options.cooldown !== undefined) updateData.circuitCooldownSeconds = parseInt(options.cooldown, 10);
  if (options.failureThreshold !== undefined) updateData.circuitFailureThreshold = parseInt(options.failureThreshold, 10);
  if (options.probeSuccessThreshold !== undefined) updateData.circuitProbeSuccessThreshold = parseInt(options.probeSuccessThreshold, 10);

  if (Object.keys(updateData).length === 0) {
    logger.error('No updates specified. Use --cooldown, --failure-threshold, or --probe-success-threshold');
    return;
  }

  const spinner = logger.spinner('Updating circuit breaker config...');
  const result = await api.updateRouteCircuitConfig(routeId, updateData);

  if (result.error) {
    spinner.fail('Failed to update circuit breaker config');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Circuit breaker config updated');

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(result.data, options.xml, options.yaml));
  }
}

/** Most entries `shadow-log --all` fetches; past it, the next cursor is printed to carry on. */
export const SHADOW_LOG_ALL_CAP = 1000;
/** The table's Detail column (response excerpt or error) is cut to this many characters. */
const SHADOW_DETAIL_WIDTH = 40;

function shadowLogTime(createdAt: string | null | undefined): string {
  if (!createdAt) return '-';
  const t = new Date(createdAt);
  return Number.isNaN(t.getTime()) ? sanitizeTerminalText(createdAt) : t.toLocaleString();
}

/**
 * A shadow route's log (GET /routes/:id/shadow-deliveries): one entry per sampled event, newest
 * first. Shadow copies never create deliveries, so this is the only place their outcomes show.
 * Receiver output (responseExcerpt) and error text are untrusted, so the table prints them
 * terminal-safe; --json passes them through as JSON strings.
 */
export async function routesShadowLogCommand(
  routeId: string,
  options: { limit?: string; cursor?: string; all?: boolean; json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  if (options.all && options.limit !== undefined) {
    logger.error(`--all fetches pages of ${api.SHADOW_DELIVERIES_MAX_LIMIT} until the log ends (at most ${SHADOW_LOG_ALL_CAP.toLocaleString('en-US')} entries); use it without --limit`);
    process.exitCode = 1;
    return;
  }
  let limit: number | undefined;
  if (options.limit !== undefined) {
    const n = /^\d+$/.test(options.limit) ? Number(options.limit) : NaN;
    if (!(n >= 1 && n <= api.SHADOW_DELIVERIES_MAX_LIMIT)) {
      logger.error(`--limit must be a whole number from 1 to ${api.SHADOW_DELIVERIES_MAX_LIMIT}`);
      process.exitCode = 1;
      return;
    }
    limit = n;
  }

  const spinner = logger.spinner('Fetching shadow log...');
  const entries: api.ShadowDelivery[] = [];
  let cursor = options.cursor || undefined;
  let nextCursor: string | null = null;
  let capped = false;
  for (;;) {
    const result = await api.getRouteShadowDeliveries(routeId, {
      limit: options.all ? api.SHADOW_DELIVERIES_MAX_LIMIT : limit,
      cursor,
    });
    if (result.error) {
      spinner.fail('Failed to fetch the shadow log');
      logger.error(shadowErrorMessage(result));
      process.exitCode = 1;
      return;
    }
    const page = result.data?.shadowDeliveries ?? [];
    entries.push(...page);
    nextCursor = result.data?.nextCursor ?? null;
    // A page that adds nothing, or hands back the cursor it was given, would loop forever.
    if (!options.all || !nextCursor || page.length === 0 || nextCursor === cursor) break;
    if (entries.length >= SHADOW_LOG_ALL_CAP) { capped = true; break; }
    cursor = nextCursor;
  }
  spinner.stop();

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput({ shadowDeliveries: entries, nextCursor }, options.xml, options.yaml));
    return;
  }

  if (entries.length === 0) {
    if (options.cursor) {
      logger.info('No more shadow log entries');
      return;
    }
    // Only a shadow route has a log, so an empty one on a live route says nothing about its traffic.
    const route = await api.getRoute(routeId);
    if (route.data?.route?.mode === 'live') {
      logger.info('No shadow log: this is a live route');
      logger.dim(`Only a route to a shadow destination has a shadow log. This route's deliveries: hookbase inbound deliveries list --route ${route.data.route.id}`);
    } else {
      logger.info('No shadow log entries yet');
      logger.dim('An entry appears for each matching event the route samples.');
    }
    return;
  }

  let truncated = false;
  logger.table(
    ['Time', 'Event', 'Status', 'Reason', 'HTTP', 'Latency', 'Scrubbed', 'Detail'],
    entries.map((e) => {
      const detail = sanitizeTerminalText(e.responseExcerpt || e.error);
      const shown = truncateText(detail, SHADOW_DETAIL_WIDTH);
      if (shown !== detail) truncated = true;
      return [
        shadowLogTime(e.createdAt),
        sanitizeTerminalText(e.eventId) || '-',
        formatShadowStatus(e.status),
        shadowReasonText(e.reason, e.status),
        e.statusCode === null || e.statusCode === undefined ? '-' : String(e.statusCode),
        e.latencyMs === null || e.latencyMs === undefined ? '-' : `${e.latencyMs}ms`,
        e.scrubbedValues === null || e.scrubbedValues === undefined ? '-' : String(e.scrubbedValues),
        shown || '-',
      ];
    })
  );

  logger.dim(`${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}, newest first.${truncated ? ' Full responses and errors: --json' : ''}`);
  if (nextCursor) {
    const safeCursor = sanitizeTerminalText(nextCursor);
    logger.dim(capped
      ? `Stopped at ${SHADOW_LOG_ALL_CAP.toLocaleString('en-US')} entries. More available: add --cursor ${safeCursor}`
      : `More available: add --cursor ${safeCursor}`);
  }
}
