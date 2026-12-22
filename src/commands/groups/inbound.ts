import { Option } from 'commander';
import type { Command } from 'commander';
import { DELIVERY_STATUSES, CONNECTION_PROVIDERS, RECOVERY_ITEM_STATUSES } from '../../lib/api.js';
import { TRANSFORM_HEADERS, TRANSFORM_TEST_MAX_HEADERS } from '../../lib/transformHeaders.js';
import { BATCHING_NOTE } from '../../lib/destinationConfig.js';
import {
  sourcesListCommand,
  sourcesCreateCommand,
  sourcesGetCommand,
  sourcesUpdateCommand,
  sourcesDeleteCommand,
  sourcesRotateSecretCommand,
  sourcesRevealSecretCommand,
  sourcesVerifyTokenCommand,
  sourcesRotateVerifyTokenCommand,
  sourcesPendingVerificationCommand,
  sourcesAdoptVerificationCommand,
} from '../sources.js';
import {
  connectionGetCommand,
  connectionConnectCommand,
  connectionUpdateCommand,
  connectionDisconnectCommand,
  connectionRunCommand,
  connectionItemsCommand,
} from '../source-connection.js';
import {
  destinationsListCommand,
  destinationsCreateCommand,
  destinationsGetCommand,
  destinationsUpdateCommand,
  destinationsDeleteCommand,
  destinationsTestCommand,
  destinationsRevealSecretCommand,
  destinationsRotateSecretCommand,
} from '../destinations.js';
import {
  routesListCommand,
  routesCreateCommand,
  routesGetCommand,
  routesUpdateCommand,
  routesDeleteCommand,
  routesCircuitStatusCommand,
  routesResetCircuitCommand,
  routesCircuitConfigCommand,
  routesShadowLogCommand,
} from '../routes.js';
import {
  eventsListCommand,
  eventsGetCommand,
  eventsFollowCommand,
} from '../events.js';
import {
  deliveriesListCommand,
  deliveriesGetCommand,
  deliveriesReplayCommand,
  deliveriesBulkReplayCommand,
} from '../deliveries.js';
import {
  transformsListCommand,
  transformsCreateCommand,
  transformsGetCommand,
  transformsTestCommand,
  transformsDeleteCommand,
} from '../transforms.js';
import {
  schemasListCommand,
  schemasCreateCommand,
  schemasGetCommand,
  schemasUpdateCommand,
  schemasValidateCommand,
  schemasDeleteCommand,
} from '../schemas.js';
import {
  filtersListCommand,
  filtersCreateCommand,
  filtersGetCommand,
  filtersUpdateCommand,
  filtersDeleteCommand,
} from '../filters.js';
import {
  channelsListCommand,
  channelsCreateCommand,
  channelsGetCommand,
  channelsUpdateCommand,
  channelsTestCommand,
  channelsLinkCommand,
  channelsRoutesListCommand,
  channelsRoutesUpdateCommand,
  channelsRoutesUnlinkCommand,
  channelsDeleteCommand,
} from '../notification-channels.js';

/** Filter conditions read the payload only (api ingest/route-evaluation.ts getNestedValue). */
const FILTER_CONDITION_HELP =
  'Condition "field:operator:value" on a payload field, e.g. data.object.status:equals:paid (repeatable). ' +
  'Conditions read the payload only, not request headers: headers.x reads a payload field named headers';

export function registerSourcesCommands(parent: Command): Command {
  const sources = parent
    .command('sources')
    .description('Manage webhook sources');

  sources
    .command('list')
    .alias('ls')
    .description('List all sources')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesListCommand);

  sources
    .command('create')
    .description('Create a new source (add --* advanced flags or answer the "Advanced setup?" prompt)')
    .option('-n, --name <name>', 'Source name')
    .option('-s, --slug <slug>', 'Custom slug')
    .option('-p, --provider <provider>', 'Provider id, e.g. github, stripe, standard-webhooks, custom (any id the API accepts; omit to pick from the catalog)')
    .option('-d, --description <text>', 'Description')
    .option('--signing-secret <secret>', 'Signing secret or public key the provider issued (@path reads a file, e.g. a PEM). Omit for providers where Hookbase generates it. With a header --verification-method: the credential, 16-1024 visible ASCII characters with no spaces and at least 8 different ones (basic: "username:password", where the password follows that rule); omit and Hookbase generates one')
    .option('--verify-token <token>', 'Verify token for Meta providers (WhatsApp); generated when omitted')
    .option('--verification-method <method>', 'How requests are checked: signature (the provider\'s, default) | bearer (Authorization: Bearer <token>) | basic (HTTP Basic) | header (<--verification-header>: <token>). Header methods turn on rejecting requests without the credential, and are not available for providers verified with a key they publish (Wise, AWS SNS)')
    .option('--verification-header <name>', 'Header the sender puts the token in, e.g. X-Webhook-Token (--verification-method header only)')
    .option('--catalog-provider <id>', 'Provider-catalog entry this source is for (e.g. salesforce), when it differs from --provider. Pass it for vendors Hookbase has no verifier for (Salesforce, Plaid, Microsoft Teams, Mollie, Docker Hub, DigitalOcean) so a bridge does not trust their shared IP ranges. Create-only')
    .option('-y, --yes', 'Skip confirmation')
    .option('--transient', 'Enable transient mode (payloads not stored)')
    .option('--methods <list>', 'Comma-separated HTTP verbs the ingest endpoint accepts (e.g. GET,POST). Omit for any method')
    .option('--reject-invalid-signatures', 'Reject requests whose signature fails verification (on by default with a header --verification-method)')
    .option('--dedup', 'Enable event deduplication')
    .option('--dedup-window <hours>', 'Dedup window in hours (1-168)')
    .option('--rate-limit <n>', 'Rate limit in requests/min (paid plans)')
    .option('--ip-filter-mode <mode>', 'IP filter mode: none|allowlist|denylist|both (paid plans)')
    .option('--ip-allowlist <csv>', 'Comma-separated allowlist IPs/CIDRs (paid plans)')
    .option('--ip-denylist <csv>', 'Comma-separated denylist IPs/CIDRs (paid plans)')
    .option('--encrypt-fields <csv>', 'Comma-separated field paths to encrypt (Pro+)')
    .option('--mask-fields <csv>', 'Comma-separated field paths to mask (Pro+)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesCreateCommand);

  sources
    .command('get <source>')
    .alias('show')
    .description('Get source details (accepts ID or slug)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesGetCommand);

  sources
    .command('update <source>')
    .description('Update a source (accepts ID or slug)')
    .option('-n, --name <name>', 'New name')
    .option('-p, --provider <provider>', 'New provider id (switching to a vendor-issued-secret provider needs --signing-secret too)')
    .option('--signing-secret <secret>', 'New signing secret or public key (@path reads a file; "" clears it), or the new credential for a header --verification-method (16-1024 visible ASCII characters, no spaces, at least 8 different; basic: "username:password")')
    .option('--verify-token <token>', 'New verify token for Meta providers (WhatsApp); "" generates one')
    .option('--verification-method <method>', 'signature | bearer | basic | header. Into a header method from signature, or into or out of basic, needs --signing-secret with the new credential (bearer <-> header keeps the token); from signature it also turns on rejecting requests without it. Back to signature needs the provider\'s signing secret, except for Asana and Notion (issued at registration) and Wise/AWS SNS (published key)')
    .option('--verification-header <name>', 'Header the sender puts the token in, e.g. X-Webhook-Token (--verification-method header only)')
    .option('-d, --description <description>', 'New description')
    .option('--active', 'Set source as active')
    .option('--inactive', 'Set source as inactive')
    .option('--transient', 'Enable transient mode (payloads not stored)')
    .option('--no-transient', 'Disable transient mode')
    .option('--methods <list>', 'Comma-separated HTTP verbs to accept (e.g. GET,POST). Pass "any" or "" to accept any method')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesUpdateCommand);

  sources
    .command('delete <source>')
    .alias('rm')
    .description('Delete a source (accepts ID or slug)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesDeleteCommand);

  sources
    .command('rotate-secret <source>')
    .description('Generate a new signing secret or header-auth credential (signing secrets only where Hookbase can generate them; vendor-issued ones are rotated at the vendor)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesRotateSecretCommand);

  sources
    .command('reveal-secret <source>')
    .description('Print the full signing secret (accepts ID or slug; needs a write-scope key)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesRevealSecretCommand);

  sources
    .command('verify-token <source>')
    .description('Print the Meta (WhatsApp) verify token (accepts ID or slug)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesVerifyTokenCommand);

  sources
    .command('rotate-verify-token <source>')
    .description('Generate a new Meta (WhatsApp) verify token (accepts ID or slug)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesRotateVerifyTokenCommand);

  sources
    .command('pending-verification <source>')
    .description('Show a verification token the vendor sent to the ingest URL (Notion) (accepts ID or slug)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesPendingVerificationCommand);

  sources
    .command('adopt-verification <source>')
    .description('Make the pending verification token the source\'s signing secret (accepts ID or slug)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(sourcesAdoptVerificationCommand);

  registerSourceConnectionCommands(sources);

  return sources;
}

/**
 * `sources connection ...`: Connected Sources (Stripe, GitHub, Paddle). The provider key is read
 * from a masked prompt or --credential-stdin, never from a flag value; `--credential` exists only
 * (hidden) so a key passed that way is refused without commander echoing it in an unknown-option error.
 */
function registerSourceConnectionCommands(sources: Command): Command {
  const connection = sources
    .command('connection')
    .description('Connect a source to Stripe, GitHub or Paddle: Hookbase registers the webhook with an API key and recovers events the provider failed to deliver');

  const hiddenCredentialFlag = () => new Option('--credential <key>', 'Refused: the key is never taken as a flag value').hideHelp();

  /**
   * Commander's "unknown option" error quotes the argument as typed, so a key pasted as
   * `--credential-stdin=<key>` (or `-k<key>`) would be printed back. Keep only the flag name.
   * unknownOption(flag) is internal to commander 12; if it changes, the test in
   * source-connection.test.ts fails.
   */
  const withoutValuesInUnknownOptionErrors = (cmd: Command): Command => {
    const target = cmd as unknown as { unknownOption?: (flag: string) => void };
    const original = target.unknownOption;
    if (typeof original === 'function') {
      target.unknownOption = function (this: Command, flag: string) {
        const shown = flag.startsWith('--') ? flag.replace(/=[\s\S]*$/, '=…') : flag.length > 2 ? `${flag.slice(0, 2)}…` : flag;
        original.call(this, shown);
      };
    }
    return cmd;
  };

  connection
    .command('get <source>')
    .alias('show')
    .description('Show the source\'s connection and recovery state (accepts ID or slug)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(connectionGetCommand);

  withoutValuesInUnknownOptionErrors(connection
    .command('connect <source>')
    .description('Connect the source to its provider (admin/owner; 10 attempts an hour per organization). The key is asked for at a masked prompt, or read from stdin with --credential-stdin')
    .option('-p, --provider <provider>', `Provider: ${CONNECTION_PROVIDERS.join('|')}`)
    .option('--events <list>', 'Comma-separated provider event names to subscribe the webhook to, e.g. invoice.paid,customer.created (default: every event)')
    .option('--github-repo <owner/repo>', 'GitHub: the repository to add the webhook to')
    .option('--github-org <org>', 'GitHub: the organization to add the webhook to (all its repositories)')
    .option('--credential-stdin', 'Read the provider API key from stdin (for scripts), e.g. --credential-stdin < key.txt')
    .addOption(hiddenCredentialFlag())
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(connectionConnectCommand));

  withoutValuesInUnknownOptionErrors(connection
    .command('update <source>')
    .description('Replace the connection\'s API key and/or turn recovery on or off (accepts ID or slug)')
    .option('--reconcile <on|off>', 'Turn recovery on (Pro and Business plans) or off')
    .option('--replace-credential', 'Replace the API key: asked for at a masked prompt')
    .option('--credential-stdin', 'Replace the API key with one read from stdin (for scripts)')
    .addOption(hiddenCredentialFlag())
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(connectionUpdateCommand));

  connection
    .command('disconnect <source>')
    .description('Disconnect the source: delete the provider webhook and the stored key, and stop recovery (accepts ID or slug)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(connectionDisconnectCommand);

  connection
    .command('run <source>')
    .description('Run recovery now instead of at the next scheduled run (Pro+)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(connectionRunCommand);

  connection
    .command('items <source>')
    .description('List the events recovery found missing and what became of each (newest first)')
    .option('--status <status>', `Only items with this status (${RECOVERY_ITEM_STATUSES.join(', ')})`)
    .option('-l, --limit <number>', 'Number of items, 1-100 (default 50)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(connectionItemsCommand);

  return connection;
}

export function registerDestinationsCommands(parent: Command): Command {
  const destinations = parent
    .command('destinations')
    .description('Manage webhook destinations');

  destinations
    .command('list')
    .alias('ls')
    .description('List all destinations')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsListCommand);

  destinations
    .command('create')
    .description('Create a new destination (add --* advanced flags or answer the "Advanced setup?" prompt)')
    .option('-n, --name <name>', 'Destination name')
    .option('-u, --url <url>', 'Destination URL')
    .option('-m, --method <method>', 'HTTP method (POST, PUT, PATCH)')
    .option('--header <kv>', 'Custom request header "Key: Value" (repeatable)', (v: string, prev: string[] = []) => prev.concat(v), [])
    .option('--auth-type <type>', 'Auth: none|bearer|basic (for custom auth headers use --header)')
    .option('--auth-token <token>', 'Bearer token (with --auth-type bearer)')
    .option('--auth-user <user>', 'Username (with --auth-type basic)')
    .option('--auth-pass <pass>', 'Password (with --auth-type basic)')
    .option('--timeout <ms>', 'Request timeout in ms, a whole number from 1000 to 60000')
    .option('--throttle-mode <mode>', 'Throttle mode: off|rate|concurrency (paid plans)')
    .option('--throttle-rate <n>', 'Rate limit (requests), a whole number from 1 to 100000 — with --throttle-mode rate')
    .option('--throttle-unit <unit>', 'Rate unit: second|minute|hour, default minute — with --throttle-mode rate')
    .option('--throttle-concurrency <n>', 'Max in-flight requests, a whole number from 1 to 1000 — with --throttle-mode concurrency')
    .option('--throttle-queue-limit <n>', 'Queue depth backpressure threshold, a whole number from 1 to 100000 (optional, non-off modes)')
    .option('--type <type>', 'Destination type: http|s3|r2|gcs|azure_blob|sqs|eventbridge|servicebus|pubsub|oci_queue|bridge (warehouse/queue types are Pro+; bridge publishes inbound events as outbound events)')
    .option('--config <json|@file>', 'JSON config object for warehouse/queue/bridge types')
    .option('--event-type-source <source>', 'Bridge: fixed|field (implied by --event-type or --event-type-field)')
    .option('--event-type <name>', 'Bridge: publish every event as this outbound event type (must exist and be enabled)')
    .option('--event-type-field <path>', 'Bridge: read the event type from this payload field (dot path, e.g. data.type)')
    .option('--event-type-prefix <prefix>', 'Bridge: prefix for a field-derived event type (e.g. stripe.)')
    .option('--application <id>', 'Bridge: publish only to this outbound application\'s endpoints')
    .option('--allow-unverified-sources', 'Bridge: also publish events whose sender the source did not verify')
    .option('--batch-size <n>', `Batch size, a whole number from 1 to 1000: ${BATCHING_NOTE}`)
    .option('--batch-window <s>', `Batch window in seconds, a whole number from 0 to 300: ${BATCHING_NOTE}`)
    .option('--field-mapping <json>', 'JSON array of field mappings for warehouse/queue types')
    .option('--static-ip', 'Enable static IP delivery (Pro+)')
    .option('--no-static-ip', 'Disable static IP delivery')
    .option('--shadow', 'Make a shadow destination: its routes send it sampled, scrubbed copies instead of deliveries (HTTP only, no static IP; Pro+; can\'t be changed later)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsCreateCommand);

  destinations
    .command('get <destination>')
    .alias('show')
    .description('Get destination details (accepts ID or slug)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsGetCommand);

  destinations
    .command('update <destination>')
    .description('Update a destination (accepts ID or slug)')
    .option('-n, --name <name>', 'New name')
    .option('-u, --url <url>', 'New URL')
    .option('-m, --method <method>', 'New HTTP method')
    .option('--active', 'Set destination as active')
    .option('--inactive', 'Set destination as inactive')
    .option('--static-ip', 'Enable static IP delivery')
    .option('--no-static-ip', 'Disable static IP delivery')
    .option('--config <json|@file>', 'Replace the config (warehouse/queue/bridge types)')
    .option('--event-type-source <source>', 'Bridge: fixed|field')
    .option('--event-type <name>', 'Bridge: fixed outbound event type')
    .option('--event-type-field <path>', 'Bridge: payload field to read the event type from')
    .option('--event-type-prefix <prefix>', 'Bridge: prefix for a field-derived event type')
    .option('--application <id>', 'Bridge: publish only to this outbound application\'s endpoints')
    .option('--no-application', 'Bridge: publish to every subscribed endpoint again')
    .option('--allow-unverified-sources', 'Bridge: also publish events from unverified senders')
    .option('--no-allow-unverified-sources', 'Bridge: publish only events from verified senders')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsUpdateCommand);

  destinations
    .command('delete <destination>')
    .alias('rm')
    .description('Delete a destination (accepts ID or slug)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsDeleteCommand);

  destinations
    .command('test <destination>')
    .description('Test a destination with a sample webhook; a bridge gets a dry run (accepts ID or slug)')
    .option('--payload <json|@file>', 'Bridge: sample payload (a JSON object) to resolve the event type from')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsTestCommand);

  destinations
    .command('reveal-secret <destination>')
    .description('Show the signing secret of an HTTP destination (accepts ID or slug)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsRevealSecretCommand);

  destinations
    .command('rotate-secret <destination>')
    .description('Issue a new signing secret for an HTTP destination (accepts ID or slug)')
    .option('-g, --grace-period <seconds>', 'Keep signing with the old secret too for this long (0-86400, default 3600)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(destinationsRotateSecretCommand);

  return destinations;
}

export function registerRoutesCommands(parent: Command): Command {
  const routes = parent
    .command('routes')
    .description('Manage webhook routes');

  routes
    .command('list')
    .alias('ls')
    .description('List all routes')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesListCommand);

  routes
    .command('create')
    .description('Create a new route (add --* advanced flags or answer the "Advanced setup?" prompt)')
    .option('-n, --name <name>', 'Route name')
    .option('-s, --source <source>', 'Source ID or slug')
    .option('-d, --destination <destination>', 'Destination ID or slug')
    .option('-p, --priority <priority>', 'Priority (higher = runs first)')
    .option('--filter <idOrSlug>', 'Attach an existing filter (id/slug/name)')
    .option('--transform <idOrSlug>', 'Attach an existing transform (id/slug/name) (Transforms plan)')
    .option('--schema <idOrSlug>', 'Attach an existing validation schema (id/slug/name) (Schemas plan)')
    .option('--failover <csv>', 'Comma-separated failover destinations (id/slug, max 3) (paid plans)')
    .option('--failover-after <n>', 'Fail over after N attempts (1-5)')
    .option('--circuit-cooldown <s>', 'Circuit breaker cooldown seconds (Pro+)')
    .option('--circuit-failures <n>', 'Open circuit after N consecutive failures (Pro+)')
    .option('--notify-emails <csv>', 'Comma-separated emails to notify on failure')
    .option('--notify-channel <idOrSlug>', 'Notification channel to link on failure (repeatable) (paid plans)', (v: string, prev: string[] = []) => prev.concat(v), [])
    .option('--hold-on-circuit-open', 'While the circuit is open, hold deliveries until it recovers (the default)')
    .option('--no-hold-on-circuit-open', 'While the circuit is open, dead-letter deliveries instead of holding them')
    .option('--sample-rate <rate>', 'Shadow routes: share of matching events to copy, as a fraction (0.05) or a percentage (5%); 0.0001-1, default 1 (100%)')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesCreateCommand);

  routes
    .command('get <routeId>')
    .alias('show')
    .description('Get route details')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesGetCommand);

  routes
    .command('update <routeId>')
    .description('Update a route')
    .option('-n, --name <name>', 'New name')
    .option('-s, --source <sourceId>', 'New source ID')
    .option('-d, --destination <destId>', 'New destination ID')
    .option('-p, --priority <priority>', 'New priority')
    .option('--active', 'Set route as active')
    .option('--inactive', 'Set route as inactive')
    .option('--hold-on-circuit-open', 'While the circuit is open, hold deliveries until it recovers')
    .option('--no-hold-on-circuit-open', 'While the circuit is open, dead-letter deliveries (deliveries already held are released, then dead-lettered if the circuit is still open)')
    .option('--sample-rate <rate>', 'Shadow routes: share of matching events to copy, as a fraction (0.05) or a percentage (5%)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesUpdateCommand);

  routes
    .command('delete <routeId>')
    .alias('rm')
    .description('Delete a route')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesDeleteCommand);

  routes
    .command('circuit-status <routeId>')
    .description('Get circuit breaker status for a route (Pro+)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesCircuitStatusCommand);

  routes
    .command('reset-circuit <routeId>')
    .description('Reset a route\'s circuit breaker back to closed (Pro+)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesResetCircuitCommand);

  routes
    .command('circuit-config <routeId>')
    .description('Update circuit breaker config for a route (Pro+)')
    .option('--cooldown <seconds>', 'Cooldown period in seconds before probing')
    .option('--failure-threshold <n>', 'Consecutive failures before opening the circuit')
    .option('--probe-success-threshold <n>', 'Successful probes needed to close the circuit')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesCircuitConfigCommand);

  routes
    .command('shadow-log <routeId>')
    .alias('shadow-deliveries')
    .description('Show a shadow route\'s log: one entry per sampled event, newest first (shadow copies create no deliveries)')
    .option('-l, --limit <number>', 'Entries per page, 1-100 (default 50)')
    .option('--cursor <cursor>', 'Start after this point (the cursor a previous page printed)')
    .option('--all', 'Follow the cursor through the whole log, up to 1,000 entries')
    .option('--json', 'Output as JSON (includes nextCursor)')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(routesShadowLogCommand);

  return routes;
}

export function registerEventsCommands(parent: Command): Command {
  const events = parent
    .command('events')
    .description('View webhook events');

  events
    .command('list')
    .alias('ls')
    .description('List recent events')
    .option('-l, --limit <number>', 'Number of events to show', '50')
    .option('-o, --offset <number>', 'Number of events to skip (for pagination)', '0')
    .option('-s, --source <source>', 'Filter by source ID or slug')
    .option('--status <status>', 'Filter by status (delivered, failed, pending, partial, duplicate, no_routes)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(eventsListCommand);

  events
    .command('get <eventId>')
    .alias('show')
    .description('Get event details with payload')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(eventsGetCommand);

  events
    .command('follow')
    .alias('stream')
    .description('Stream live events')
    .option('-s, --source <source>', 'Filter by source ID or slug')
    .action(eventsFollowCommand);

  return events;
}

export function registerDeliveriesCommands(parent: Command): Command {
  const deliveries = parent
    .command('deliveries')
    .description('View and manage webhook deliveries');

  deliveries
    .command('list')
    .alias('ls')
    .description('List deliveries')
    .option('-l, --limit <number>', 'Number of deliveries to show', '50')
    .option('-e, --event <eventId>', 'Filter by event')
    .option('-r, --route <routeId>', 'Filter by route')
    .option('-d, --destination <destId>', 'Filter by destination')
    .option('--status <status>', `Filter by status (${DELIVERY_STATUSES.join(', ')}; pending also matches awaiting_retry and held)`)
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(deliveriesListCommand);

  deliveries
    .command('get <deliveryId>')
    .alias('show')
    .description('Get delivery details')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(deliveriesGetCommand);

  deliveries
    .command('replay <deliveryId>')
    .description('Replay a delivery, optionally with an edited payload, another destination or extra headers')
    .option('--patch <json|@file>', 'RFC 7386 merge patch applied to the stored payload (works with masked or encrypted sources; encrypted fields cannot be changed)')
    .option('--payload <json|@file>', 'Replace the payload for this replay (exclusive with --patch)')
    .option('--destination <idOrSlug>', 'Send this replay to another destination in the organization')
    .option('--header <name=value>', 'Add or replace an outbound header for this replay (repeatable, max 50)', (v: string, prev: string[] = []) => prev.concat(v), [])
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(deliveriesReplayCommand);

  deliveries
    .command('bulk-replay')
    .description('Replay multiple failed deliveries')
    .option('--status <status>', 'Filter by status', 'failed')
    .option('-l, --limit <number>', 'Max deliveries to replay', '50')
    .option('-y, --yes', 'Skip confirmation (replay all)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(deliveriesBulkReplayCommand);

  return deliveries;
}

export function registerTransformsCommands(parent: Command): Command {
  const transforms = parent
    .command('transforms')
    .description('Manage payload transforms (JSONata, JavaScript, TypeScript, Liquid, XSLT, JMESPath, JSON Logic, jq)');

  transforms
    .command('list')
    .alias('ls')
    .description('List all transforms')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(transformsListCommand);

  transforms
    .command('create')
    .description('Create a transform (Transforms plan)')
    .option('-n, --name <name>', 'Transform name')
    .option('-t, --type <type>', 'Type: jsonata|javascript|typescript|liquid|xslt|jmespath|jsonlogic|jq (inferred from --file extension when omitted)')
    .option('-c, --code <code>', 'Transform code (inline)')
    .option('-f, --file <path>', 'Read transform code from a file')
    .option('-d, --description <text>', 'Description')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(transformsCreateCommand);

  transforms
    .command('get <transformId>')
    .alias('show')
    .description('Get transform details')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(transformsGetCommand);

  transforms
    .command('test [transform]')
    .description('Run a saved transform (ID or slug), or code from --code/--file, against a sample payload. Nothing is saved; 60 tests a minute per organization')
    .option('-c, --code <code>', 'Transform code to test (inline), instead of a saved transform')
    .option('-f, --file <path>', 'Read the code to test from a file, instead of a saved transform')
    .option('-t, --type <type>', 'Type of --code/--file: jsonata|javascript|typescript|liquid|xslt|jmespath|jsonlogic|jq (inferred from the --file extension, else jsonata)')
    .option('-p, --payload <json|@file>', 'Sample payload: JSON, or @file. For a saved xml or text transform, the raw body as is')
    .option('-H, --header <name:value>', `Request header the transform reads, "Name: Value" (repeatable, max ${TRANSFORM_TEST_MAX_HEADERS}). Only ${TRANSFORM_HEADERS.join(', ')} reach it, as at delivery; any other is dropped and listed. JavaScript, TypeScript and Liquid read them as headers, jq and JSONata as $headers; JMESPath, JSON Logic and XSLT see the payload only`, (v: string, prev: string[] = []) => prev.concat(v), [])
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(transformsTestCommand);

  transforms
    .command('delete <transformId>')
    .alias('rm')
    .description('Delete a transform')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(transformsDeleteCommand);

  return transforms;
}

export function registerSchemasCommands(parent: Command): Command {
  const schemas = parent
    .command('schemas')
    .description('Manage JSON Schema payload validation');

  schemas
    .command('list')
    .alias('ls')
    .description('List all schemas')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(schemasListCommand);

  schemas
    .command('create')
    .description('Create a validation schema (Schemas plan)')
    .option('-n, --name <name>', 'Schema name')
    .option('-f, --file <path>', 'Read the JSON Schema from a file')
    .option('-d, --description <text>', 'Description')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(schemasCreateCommand);

  schemas
    .command('get <schemaId>')
    .alias('show')
    .description('Get schema details')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(schemasGetCommand);

  schemas
    .command('update <schemaId>')
    .description('Update a schema')
    .option('-n, --name <name>', 'New name')
    .option('-d, --description <text>', 'New description')
    .option('-f, --file <path>', 'Read the new JSON Schema from a file')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(schemasUpdateCommand);

  schemas
    .command('validate <schemaId>')
    .description('Validate a payload against a schema')
    .option('-p, --payload <json>', 'Payload as a JSON string')
    .option('-f, --file <path>', 'Read the payload from a file')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(schemasValidateCommand);

  schemas
    .command('delete <schemaId>')
    .alias('rm')
    .description('Delete a schema')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(schemasDeleteCommand);

  return schemas;
}

export function registerFiltersCommands(parent: Command): Command {
  const filters = parent
    .command('filters')
    .description('Manage reusable event filters');

  filters
    .command('list')
    .alias('ls')
    .description('List all filters')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(filtersListCommand);

  filters
    .command('create')
    .description('Create a filter')
    .option('-n, --name <name>', 'Filter name')
    .option('--logic <logic>', 'Combine conditions with AND or OR', 'AND')
    .option('--condition <spec>', FILTER_CONDITION_HELP, (v: string, prev: string[] = []) => prev.concat(v), [])
    .option('-d, --description <text>', 'Description')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(filtersCreateCommand);

  filters
    .command('get <filterId>')
    .alias('show')
    .description('Get filter details')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(filtersGetCommand);

  filters
    .command('update <filterId>')
    .description('Update a filter, or turn it on or off (accepts ID or slug)')
    .option('-n, --name <name>', 'New name')
    .option('-d, --description <text>', 'New description ("" clears it)')
    .option('--logic <logic>', 'Combine conditions with AND or OR')
    .option('--condition <spec>', `${FILTER_CONDITION_HELP}. Replaces all of the filter's conditions`, (v: string, prev: string[] = []) => prev.concat(v), [])
    .option('--active', 'Turn the filter on: routes that use it apply its conditions again (the saved conditions are checked first, unless --condition is given)')
    .option('--inactive', 'Turn the filter off: routes that use it by filter id forward every event that passes their schema (routes with inline conditions are unaffected)')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(filtersUpdateCommand);

  filters
    .command('delete <filterId>')
    .alias('rm')
    .description('Delete a filter')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(filtersDeleteCommand);

  return filters;
}

export function registerNotificationChannelsCommands(parent: Command): Command {
  const channels = parent
    .command('notification-channels')
    .alias('channels')
    .description('Manage notification channels (Slack, email, webhook, …)');

  channels
    .command('list')
    .alias('ls')
    .description('List all notification channels')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsListCommand);

  channels
    .command('create')
    .description('Create a notification channel (paid plans)')
    .option('-n, --name <name>', 'Channel name')
    .option('-t, --type <type>', 'Type: email|slack|webhook|teams|pagerduty|discord')
    .option('-c, --config <json>', 'Type-specific config as a JSON object')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsCreateCommand);

  channels
    .command('get <channelId>')
    .alias('show')
    .description('Get notification channel details')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsGetCommand);

  channels
    .command('update <channelId>')
    .description('Update a notification channel')
    .option('-n, --name <name>', 'New name')
    .option('-c, --config <json>', 'New type-specific config as a JSON object')
    .option('--active', 'Mark active')
    .option('--inactive', 'Mark inactive')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsUpdateCommand);

  channels
    .command('test <channelId>')
    .description('Send a test notification through this channel')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsTestCommand);

  channels
    .command('link <channelId>')
    .description('Link a channel to a route')
    .option('-r, --route <routeId>', 'Route ID to link')
    .option('--no-on-failure', 'Do not notify on failure')
    .option('--on-success', 'Notify on success')
    .option('--no-on-recovery', 'Do not notify on recovery')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsLinkCommand);

  const channelRoutes = channels
    .command('routes')
    .description('Manage routes linked to a notification channel');

  channelRoutes
    .command('list <channelId>')
    .alias('ls')
    .description('List routes linked to a channel')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsRoutesListCommand);

  channelRoutes
    .command('update <channelId> <routeId>')
    .description('Update notification settings for a linked route')
    .option('--on-failure', 'Notify on failure')
    .option('--off-failure', 'Do not notify on failure')
    .option('--on-success', 'Notify on success')
    .option('--off-success', 'Do not notify on success')
    .option('--on-recovery', 'Notify on recovery')
    .option('--off-recovery', 'Do not notify on recovery')
    .option('--on-circuit-open', 'Notify on circuit open')
    .option('--off-circuit-open', 'Do not notify on circuit open')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsRoutesUpdateCommand);

  channelRoutes
    .command('unlink <channelId> <routeId>')
    .alias('rm')
    .description('Unlink a route from a channel')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsRoutesUnlinkCommand);

  channels
    .command('delete <channelId>')
    .alias('rm')
    .description('Delete a notification channel')
    .option('-y, --yes', 'Skip confirmation')
    .option('--json', 'Output as JSON')
    .option('--xml', 'Output as XML')
    .option('--yaml', 'Output as YAML')
    .action(channelsDeleteCommand);

  return channels;
}

export function registerInboundGroup(parent: Command): Command {
  const inbound = parent
    .command('inbound')
    .description('Inbound webhook management (sources, destinations, routes, transforms, schemas, filters, channels, events, deliveries)');

  registerSourcesCommands(inbound);
  registerDestinationsCommands(inbound);
  registerRoutesCommands(inbound);
  registerTransformsCommands(inbound);
  registerSchemasCommands(inbound);
  registerFiltersCommands(inbound);
  registerNotificationChannelsCommands(inbound);
  registerEventsCommands(inbound);
  registerDeliveriesCommands(inbound);

  return inbound;
}
