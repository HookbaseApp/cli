import { select } from '@inquirer/prompts';
import { ExitPromptError } from '@inquirer/core';
import * as fs from 'fs';
import * as api from '../lib/api.js';
import * as logger from '../lib/logger.js';

import { requireAuth } from '../lib/requireAuth.js';
import { formatOutput } from '../lib/output.js';
import { lookupProviderSecretInfo, afterRegistrationNote } from '../lib/providerCatalog.js';
import { isHeaderAuthMethod, headerTemplate } from '../lib/headerAuth.js';

function isPromptCancelled(error: unknown): boolean {
  return error instanceof ExitPromptError ||
    (error instanceof Error && error.name === 'ExitPromptError');
}

/** Reports a failure and makes the process exit non-zero, so a CI step running `trigger` fails. */
function fail(message: string): void {
  logger.error(message);
  process.exitCode = 1;
}

/**
 * Why a test send to a source with a provider went out unsigned, in terms of what the user can do
 * about it. The API reports `signingError` when it tried and couldn't (asymmetric and bespoke
 * schemes are refused on purpose: Hookbase never holds the vendor's private key).
 */
async function unsignedReason(
  provider: string | null,
  source: {
    slug?: string;
    hasSigningSecret?: boolean;
    awaitingSigningSecret?: boolean;
    verifiesWithoutSecret?: boolean;
    verificationMethod?: string;
    verificationHeader?: string | null;
  } | undefined,
  signingError: string | null | undefined,
): Promise<string> {
  const ref = source?.slug ?? '<source>';
  // Header auth (0154): the test send carries the source's credential instead of a signature, so
  // the provider's reasons don't apply.
  if (isHeaderAuthMethod(source?.verificationMethod)) {
    const shape = headerTemplate(source.verificationMethod, source.verificationHeader);
    if (signingError) return `Sent without ${shape}: ${signingError}`;
    return `Sent without ${shape}: this source has no credential. Generate one with "hookbase inbound sources rotate-secret ${ref}".`;
  }
  if (!provider) return 'Sent unsigned: this source has no provider, so nothing is verified.';
  const info = await lookupProviderSecretInfo(provider);
  const name = info?.providerName ?? provider;
  if (info?.secretSource === 'public_key' || info?.secretSource === 'built_in' || source?.verifiesWithoutSecret) {
    return `Sent unsigned: ${name} signs with its private key, which Hookbase doesn't have. Send a real event from ${name} to test verification.`;
  }
  if (signingError) {
    return `Sent unsigned: ${signingError}`;
  }
  if (source?.awaitingSigningSecret || info?.secretAfterRegistration) {
    return `Sent unsigned: this source has no secret yet. ${afterRegistrationNote(provider, name, !!info?.secretAfterRegistration).replace(/<source>/g, ref)}`;
  }
  if (info?.secretSource === 'provider') {
    return `Sent unsigned: this source has no signing secret. Paste the one ${name} issued with "hookbase inbound sources update ${ref} --signing-secret <secret>".`;
  }
  if (info?.secretSource === 'none') {
    return `Sent unsigned: ${name} doesn't sign its webhooks.`;
  }
  if (info?.secretSource === 'either') {
    // Like operator, Hookbase can generate one; unlike operator, the vendor may have issued one.
    return `Sent unsigned: this source has no signing secret. Paste the one ${name} issued with ` +
      `"hookbase inbound sources update ${ref} --signing-secret <secret>", or generate one with ` +
      `"hookbase inbound sources rotate-secret ${ref}" and enter it in ${name}.`;
  }
  return `Sent unsigned: this source has no signing secret. Set one with "hookbase inbound sources update ${ref} --signing-secret <secret>".`;
}

/**
 * The catalog provider for a source's sample payloads: its catalog provider if set, else the one
 * catalog entry for its provider. Undefined when there is none or more than one, or the catalog
 * can't be loaded.
 */
async function sourceCatalogProvider(source: { catalogProvider?: string | null } | undefined, sourceProvider: string | null): Promise<string | undefined> {
  if (typeof source?.catalogProvider === 'string' && source.catalogProvider) return source.catalogProvider;
  if (!sourceProvider) return undefined;
  const catalog = await api.getProviderCatalog();
  const matches = catalog.data?.providers.filter((p) => p.hookbaseProvider === sourceProvider) ?? [];
  return matches.length === 1 ? matches[0].id : undefined;
}

interface TriggerOptions {
  source?: string;
  provider?: string;
  event?: string;
  payload?: string;
  file?: string;
  sign?: boolean;
  print?: boolean;
  json?: boolean;
  xml?: boolean;
  yaml?: boolean;
}

export async function triggerCommand(options: TriggerOptions): Promise<void> {
  try {
    // --print only needs a provider + event sample from the public catalog. Short-circuit before
    // auth and any source resolution/prompting, so it works non-interactively and logged out.
    if (options.print) {
      if (!options.provider || !options.event) {
        fail('--print requires --provider and --event');
        return;
      }
      const printEvents = await api.getProviderEvents(options.provider);
      const printPayload = printEvents.data?.samplePayloads?.[options.event];
      if (!printPayload) {
        fail(`No sample for ${options.provider} → ${options.event}`);
        return;
      }
      console.log(JSON.stringify(printPayload, null, 2));
      return;
    }

    requireAuth();

    // 1. Resolve source
    let sourceId = options.source;
    let sourceName: string | undefined = options.source;
    let sourceProvider: string | null = null;

    const sourcesResult = await api.getSources();
    if (sourcesResult.error) {
      fail(`Failed to load sources: ${sourcesResult.error}`);
      return;
    }
    const sources = (sourcesResult.data as any)?.sources || [];
    if (sources.length === 0) {
      fail('No sources found. Create one first.');
      return;
    }

    if (!sourceId) {
      const selected = await select({
        message: 'Select a source to trigger:',
        choices: sources.map((s: any) => ({
          name: `${s.name} (${s.slug})${s.provider && s.provider !== 'none' ? ` [${s.provider}]` : ''}`,
          value: s.id,
          description: s.description || undefined,
        })),
      });
      sourceId = selected as string;
    }

    // --source takes an id or a slug. A source not in the list is still sent as given: the API
    // looks it up by id or slug and answers 404 if the org has none.
    const sourceRecord = sources.find((s: any) => s.id === sourceId || s.slug === sourceId);
    if (sourceRecord) {
      sourceId = sourceRecord.id;
      sourceName = sourceRecord.name;
      sourceProvider = sourceRecord.provider && sourceRecord.provider !== 'none' ? sourceRecord.provider : null;
    }

    // 2. Resolve payload — three paths
    let customPayload: unknown = undefined;
    let providerId: string | undefined = options.provider;
    let eventType: string | undefined = options.event;

    if (options.file) {
      if (!fs.existsSync(options.file)) {
        fail(`File not found: ${options.file}`);
        return;
      }
      try {
        customPayload = JSON.parse(fs.readFileSync(options.file, 'utf-8'));
      } catch {
        fail('Invalid JSON in file');
        return;
      }
      logger.dim(`Loaded payload from ${options.file}`);
    } else if (options.payload) {
      try {
        customPayload = JSON.parse(options.payload);
      } catch {
        fail('Invalid JSON payload. Use --payload \'{"key": "value"}\'');
        return;
      }
    } else if (!providerId && !eventType) {
      // Interactive: pick provider (default to source's provider) → event
      const catalogResult = await api.getProviderCatalog();
      if (catalogResult.error || !catalogResult.data) {
        logger.warn('Could not load provider catalog — falling back to generic payload');
      } else {
        const providers = catalogResult.data.providers;
        const defaultProviderId = sourceProvider && providers.some((p) => p.hookbaseProvider === sourceProvider)
          ? providers.find((p) => p.hookbaseProvider === sourceProvider)!.id
          : undefined;

        providerId = await select({
          message: 'Select a provider:',
          default: defaultProviderId,
          choices: providers
            .filter((p) => p.eventTypeCount > 0)
            .slice(0, 60)
            .map((p) => ({
              name: `${p.icon ? p.icon + ' ' : ''}${p.name} (${p.id})`,
              value: p.id,
              description: p.description.slice(0, 80),
            })),
        });

        const eventsResult = await api.getProviderEvents(providerId!);
        if (eventsResult.data?.eventTypes?.length) {
          const haveSamples = eventsResult.data.eventTypes.filter(
            (e) => eventsResult.data!.samplePayloads[e.type]
          );
          if (haveSamples.length === 0) {
            logger.warn(`Provider "${providerId}" has no sample payloads — using generic`);
            providerId = undefined;
          } else {
            eventType = await select({
              message: 'Select an event type:',
              choices: haveSamples.map((e) => ({
                name: e.type,
                value: e.type,
                description: e.description,
              })),
            });
          }
        }
      }
    } else if (!providerId && eventType) {
      // The API ignores an event type sent without a provider and falls back to its generic
      // payload, so find the source's catalog provider the way the fixtures endpoint does.
      providerId = await sourceCatalogProvider(sourceRecord, sourceProvider);
      if (!providerId) {
        fail(`--event ${eventType} needs --provider: ${sourceName ?? 'the source'} has no catalog provider`);
        return;
      }
    } else if (providerId && !eventType) {
      const eventsResult = await api.getProviderEvents(providerId);
      if (eventsResult.error || !eventsResult.data) {
        fail(`Unknown provider: ${providerId}`);
        return;
      }
      const haveSamples = eventsResult.data.eventTypes.filter(
        (e) => eventsResult.data!.samplePayloads[e.type]
      );
      if (haveSamples.length === 0) {
        fail(`Provider "${providerId}" has no sample payloads`);
        return;
      }
      eventType = await select({
        message: 'Select an event type:',
        choices: haveSamples.map((e) => ({ name: e.type, value: e.type, description: e.description })),
      });
    }

    // 4. Send
    logger.info(`Triggering webhook to ${sourceName}...`);

    const sign = options.sign !== false; // default true; users opt out via --no-sign
    const result = await api.triggerSource(sourceId!, {
      providerId,
      eventType,
      customPayload,
      sign,
    });

    if (result.error) {
      fail(`Failed: ${result.error}`);
      return;
    }

    const data = result.data!;

    if (!data.success) {
      process.exitCode = 1;
    }

    if (options.json || options.xml || options.yaml) {
      console.log(formatOutput(data, options.xml, options.yaml));
      return;
    }

    if (data.success) {
      logger.success(`Webhook delivered (${data.statusCode})`);
    } else {
      logger.error(`Webhook delivery failed (${data.statusCode})`);
    }

    if (data.signed && data.signatureHeader) {
      logger.dim(`Signed with ${data.signatureHeader} header`);
    } else if (sign && (sourceProvider || isHeaderAuthMethod(sourceRecord?.verificationMethod))) {
      logger.warn(await unsignedReason(sourceProvider, sourceRecord, data.signingError));
    }

    const result2 = data.result as any;
    if (result2?.eventId) {
      logger.info(`Event ID: ${result2.eventId}`);
    }
    if (data.request?.url) {
      logger.dim(`URL: ${data.request.url}`);
    }
    const deliveryCount = result2?.deliveries?.length ?? result2?.routesMatched ?? result2?.deliveriesQueued;
    if (deliveryCount !== undefined && deliveryCount !== null) {
      logger.info(`${deliveryCount} delivery(ies) queued`);
    }
  } catch (error) {
    if (isPromptCancelled(error)) {
      return;
    }
    fail(error instanceof Error ? error.message : 'Trigger failed');
  }
}
