import type { Command } from 'commander';
import { collect, fixturesPullCommand } from '../fixtures.js';
import { testInitCommand, testRunCommand } from '../test.js';

export function registerFixturesCommands(parent: Command): Command {
  const fixtures = parent
    .command('fixtures')
    .description('Webhook fixtures for "hookbase test run"');

  fixtures
    .command('pull')
    .description("Write a destination's recent deliveries (or its providers' sample payloads) as scrubbed fixture files")
    .option('-d, --destination <idOrSlug>', 'Destination ID or slug (repeatable; default: pull.destinations in hookbase.tests.yaml)', collect)
    .option('--mode <mode>', 'events: requests the destination received (Pro and Business). catalog: provider sample payloads')
    .option('-e, --event-type <glob>', 'Only these event types; * matches anything (repeatable)', collect)
    .option('--event-id <id>', 'These events only (repeatable, events mode)', collect)
    .option('--route <id>', 'Only deliveries through these routes (repeatable)', collect)
    .option('--provider <id>', 'Catalog mode: the provider whose samples to use when the source has none set, e.g. stripe')
    .option('--per-type <n>', 'Fixtures per route and event type, 1-5 (default 1)')
    .option('--limit <n>', 'Most fixtures per request, 1-50 (default 20)')
    .option('--include-failed', 'Include deliveries that failed, not only delivered ones')
    .option('--keep <path>', 'Leave this value as it is, e.g. $.customer.country (repeatable)', collect)
    .option('--scrub <path[=kind]>', 'Also scrub this value; kind is one of secret, email, phone, name, handle, street, city, postal, ip, dob, gov_id, card (repeatable)', collect)
    .option('-o, --out <dir>', 'Fixtures directory (default: fixtures in hookbase.tests.yaml, else .hookbase/fixtures)')
    .option('--update <mode>', "missing: fill gaps (default). refresh: re-render the fixtures on disk. replace: delete this destination's fixtures first (needs --force)")
    .option('--force', 'Confirm --update replace')
    .option('--dry-run', 'Show what would be written without writing')
    .option('-c, --config <file>', 'Config file (default: hookbase.tests.yaml)')
    .option('--json', 'Output as JSON')
    .action(fixturesPullCommand);

  return fixtures;
}

export function registerTestCommands(parent: Command): Command {
  const test = parent
    .command('test')
    .description('Run webhook fixtures against your app (for CI)');

  test
    .command('run [globs...]')
    .description('Send fixtures to the app under test, signed with a test secret, and check its responses')
    .option('-t, --target <url>', 'Base URL of the app (overrides target in the config)')
    .option('--concurrency <n>', 'Requests in flight (default 1, in the order the events arrived)')
    .option('--timeout <ms>', 'Per-request timeout in ms (default 30000)')
    .option('--ids <mode>', 'fresh: new delivery ids each run (default). stable: the same ids every run')
    .option('--wait-for <url>', 'Wait until this URL answers before sending')
    .option('--bail', 'Stop after the first failure')
    .option('--no-sign', 'Send unsigned')
    .option('-e, --event-type <glob>', 'Only fixtures of these event types (repeatable)', collect)
    .option('-c, --config <file>', 'Config file (default: hookbase.tests.yaml)')
    .option('--junit <file>', 'Write a JUnit XML report')
    .option('--fresh', 'Pull fixtures into a temporary directory first (needs HOOKBASE_API_KEY)')
    .option('--allow-empty', 'Succeed when no fixtures match')
    .option('--json', 'Output the report as JSON')
    .action(testRunCommand);

  test
    .command('init')
    .description('Write hookbase.tests.yaml and generate a test signing secret')
    .option('-t, --target <url>', 'Base URL of the app under test', 'http://localhost:3000')
    .option('-d, --destination <idOrSlug>', 'Destination to pull fixtures from (repeatable)', collect)
    .option('--force', 'Overwrite an existing config')
    .action(testInitCommand);

  return test;
}
