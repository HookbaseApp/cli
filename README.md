# @hookbase/cli

The official CLI for [Hookbase](https://hookbase.app) - manage webhooks, create localhost tunnels, and monitor deliveries from your terminal.

## Installation

```bash
npm install -g @hookbase/cli
```

## Updating

The CLI checks for a newer version once a day (in the background, non-blocking) and
prints a short notice when one is available. To update:

```bash
hookbase upgrade            # update to the latest published version
hookbase upgrade --check    # only report whether an update is available
hookbase upgrade --dry-run  # if an update exists, print the install command instead of running it
```

`upgrade` auto-detects how the CLI was installed (npm, pnpm, yarn, bun, or volta)
and runs the matching global-install command.

To silence the update notice, set `NO_UPDATE_NOTIFIER=1`. Notices are also
automatically suppressed in CI, when output is piped (non-TTY), and for
`--json` output.

## Quick Start

```bash
# Login to your account
hookbase login

# Start a tunnel to receive webhooks locally
hookbase tunnels start 3000

# Or launch the interactive dashboard
hookbase dashboard
```

## Features

- **Full API Access** - Create and manage sources, destinations, routes, transforms, schemas, filters, and notification channels
- **Localhost Tunnels** - Expose local servers to receive webhooks during development
- **Interactive Dashboard** - Visual TUI with keyboard navigation
- **Live Event Streaming** - Watch webhook events and deliveries in real-time (SSE)
- **Delivery Management** - View, debug, and replay failed deliveries
- **Shadow Traffic** - Send a sampled, scrubbed share of real events to a staging or new endpoint, without touching live deliveries
- **Connected Sources** - Connect a source to Stripe, GitHub or Paddle: Hookbase registers the webhook and recovers events the provider failed to deliver
- **Outbound Webhooks** - Manage applications, endpoints, messages, and the Dead Letter Queue
- **Cron Jobs** - Schedule and monitor recurring webhook triggers
- **Webhook Tests in CI** - Pull scrubbed copies of the webhooks a destination received, replay them signed against your app, and fail the build when its handler breaks
- **Org & Team Management** - Members, invites, 2FA, and audit logs (via browser-authenticated session)
- **Platform Status** - Check Hookbase's own uptime from the terminal
- **Agent Skills** - Install Hookbase's SKILL.md agent skills into your project for Claude Code and other coding agents
- **CI/CD Ready** - JSON/XML/YAML output and environment variable support

## Commands

Commands are organized into three groups — `inbound`, `outbound`, and `tools` — plus
top-level account/org commands. Most resource commands also work as flat,
backward-compatible shorthand (e.g. `hookbase sources list` instead of
`hookbase inbound sources list`).

Run `hookbase --help` or `hookbase <command> --help` at any level for the full,
up-to-date list of subcommands and flags.

### Authentication & Account
```bash
hookbase login                # Authenticate (browser session or API key)
hookbase logout               # Clear credentials
hookbase whoami                # Show current auth status (API key and/or session)
hookbase status                # Show Hookbase platform status (API, ingestion, delivery)

hookbase session login         # Start a browser-authenticated session (device flow)
hookbase session status        # Show session status
hookbase session logout        # Clear the stored session

hookbase 2fa setup             # Start 2FA setup (QR/otpauth URL)
hookbase 2fa verify <code>     # Finish enabling 2FA (prints recovery codes once)
hookbase 2fa disable           # Disable 2FA
```
> `session login`, `2fa`, org member management, and API key rotation require a
> browser-authenticated session (not just an API key) — they act on your user
> account, not a single organization.

### Organizations
```bash
hookbase org list                       # List your organizations
hookbase org switch <idOrSlug>          # Switch the active organization

hookbase org members list               # List organization members
hookbase org members invite --email ... --role member
hookbase org members set-role <userId> <role>
hookbase org invites list               # List pending invites
```

### Inbound: Sources, Destinations, Routes
```bash
hookbase inbound sources list                 # List webhook sources
hookbase inbound sources create               # Create a new source
hookbase inbound sources get <slug>           # Get source details (ID or slug)
hookbase inbound sources rotate-secret <slug> # Rotate a source's signing secret
hookbase inbound sources create -n sf -p custom --catalog-provider salesforce

# Header auth: check a static credential instead of a signature. Omit --signing-secret and
# Hookbase generates one, printed once with the exact header the sender must send. A typed one
# needs 16-1024 visible ASCII characters, no spaces, at least 8 different (for basic, the
# password). Requests without it are refused by default. Not for Wise or AWS SNS sources.
hookbase inbound sources create -n zap --verification-method bearer        # Authorization: Bearer <token>
hookbase inbound sources create -n erp --verification-method basic         # HTTP Basic (username + password)
hookbase inbound sources create -n acme --verification-method header --verification-header X-Webhook-Token
hookbase inbound sources update acme --verification-method bearer         # bearer <-> header keeps the token
hookbase inbound sources update zap --verification-method basic --signing-secret 'ci:<password>'   # other switches need the new credential
hookbase inbound sources update gh --verification-method signature --signing-secret <github-secret>   # back to the provider's signature

hookbase inbound destinations list            # List destinations
hookbase inbound destinations create          # Create a destination (prints its signing secret once)
hookbase inbound destinations test <slug>     # Send a sample webhook to test it
hookbase inbound destinations reveal-secret <slug>
hookbase inbound destinations rotate-secret <slug> --grace-period 3600

# Bridge: publish a route's deliveries as outbound events
hookbase inbound destinations create -n stripe-bridge --type bridge \
  --event-type-field type --event-type-prefix stripe.
hookbase inbound destinations test stripe-bridge --payload '{"type":"invoice.paid"}'   # dry run

hookbase inbound routes list                  # List routes
hookbase inbound routes create                # Create a route
hookbase inbound routes update <id> --no-hold-on-circuit-open   # dead-letter instead of holding
hookbase inbound routes circuit-status <id>   # Circuit breaker status (Pro+)
```

### Inbound: Shadow Traffic (Pro+)

A shadow destination receives sampled, scrubbed copies of the events its routes match, alongside
your live deliveries and without affecting them. Its routes are shadow routes: their outcomes go to
the route's shadow log, not to deliveries, and they have no failover, circuit breaker or failure
notifications. A destination's purpose is set when it's created and can't change.

```bash
# A shadow destination: HTTP only, no static IP. The URL can be your own receiver or one of your tunnels.
hookbase inbound destinations create -n staging -u https://staging.example.com/webhooks --shadow -y

# Copy 5% of the source's matching events to it (a fraction works too: --sample-rate 0.05).
# 0.0001 to 1, or 0.01% to 100%; the default is 100%. A bare 5 is refused: write 5%.
hookbase inbound routes create -n stripe-shadow -s stripe -d staging --sample-rate 5%
hookbase inbound routes update <id> --sample-rate 25%    # change the share
hookbase inbound routes update <id> --inactive           # pause copies

hookbase inbound routes list                             # Mode column: Live, or Shadow · 5%
hookbase inbound routes shadow-log <id>                  # one entry per sampled event, newest first
hookbase inbound routes shadow-log <id> --limit 100 --cursor <nextCursor>
hookbase inbound routes shadow-log <id> --all --json     # follow the cursor (up to 1,000 entries)
```

The shadow log shows each copy's status (delivered, failed, skipped, sending, unknown), the reason in
plain words, the HTTP status, latency, how many values were scrubbed, and the start of the
receiver's response (control characters removed). `--json` keeps the full entries and `nextCursor`.
Alias: `shadow-deliveries`.

### Inbound: Connected Sources (Stripe, GitHub, Paddle)
```bash
# Connect: Hookbase registers the provider's webhook with your API key and takes over the
# source's signing secret. The key is asked for at a masked prompt (input hidden).
hookbase inbound sources connection connect pay --provider stripe
hookbase inbound sources connection connect gh --provider github --github-repo acme/api --events push,pull_request
hookbase inbound sources connection connect gh-org --provider github --github-org acme

# Scripts: pipe the key in on stdin instead
hookbase inbound sources connection connect pay --provider stripe --credential-stdin < stripe-key.txt

hookbase inbound sources connection get pay          # Status, key hint, last recovery run (--json for scripts)
hookbase inbound sources connection update pay --reconcile off            # Turn recovery off (on: Pro and Business)
hookbase inbound sources connection update pay --replace-credential       # Replace the key (masked prompt)
hookbase inbound sources connection update pay --credential-stdin < new-key.txt
hookbase inbound sources connection run pay          # Recover missed events now (Pro+)
hookbase inbound sources connection items pay --status gave_up --limit 20  # The recovery ledger
hookbase inbound sources connection disconnect pay   # Remove the webhook and the stored key (-y to skip the prompt)
```
- **The key is never a flag value**, so it stays out of shell history and `ps`. Without a terminal,
  `connect` and a key update fail unless you pass `--credential-stdin`. Output only ever shows the
  key's hint (e.g. `rk_live_…a1b2`); errors never include the key.
- Keys: Stripe: a restricted key (`rk_live_`/`rk_test_`) with *Webhook Endpoints: Write* and *Events: Read*.
  GitHub: a fine-grained token (`github_pat_`) with *Webhooks: Read and write*, limited to the repository
  or organization. Paddle: an API key (`pdl_live_apikey_`/`pdl_sdbx_apikey_`) with
  `notification_setting.write` and `notification.write`.
- Connect and key updates share a limit of **10 attempts an hour** per organization; a refused attempt
  counts too, so the CLI checks its flags (and that the source isn't already connected) before asking
  for the key. A 429 shows how long to wait.
- `connect` is sent once and never retried. If it fails without a clear answer (a network error, or
  "outcome unknown"), check with `connection get` before trying again.
- `sources list` has a Connection column and `sources get` a Connection line; `events get` shows when
  recovery delivered an event (`Recovered:`).

### Inbound: Transforms, Schemas, Filters, Notification Channels
```bash
hookbase inbound transforms list              # List payload transforms (JSONata, JS/TS, Liquid, XSLT, JMESPath, JSON Logic, jq)
hookbase inbound transforms create            # Create a transform (Transforms plan)
hookbase inbound transforms test <id> --payload @event.json -H "X-GitHub-Event: push"
                                              # Run a saved transform (or --code/--file) on a sample; nothing is saved

hookbase inbound schemas list                 # List JSON Schema validators
hookbase inbound schemas validate <id> --payload '{"a":1}'

hookbase inbound filters list                 # List reusable event filters, with their status
hookbase inbound filters create -n "Paid" --condition data.object.status:equals:paid
hookbase inbound filters update <id> --inactive  # Turn a filter off (--active turns it back on)

hookbase inbound channels list                # List notification channels (Slack, email, webhook)
hookbase inbound channels test <id>           # Send a test notification
hookbase inbound channels link <id>           # Link a channel to a route
```

- Filter conditions read the payload only. A `headers.x` field reads a payload field named
  `headers`, not a request header.
- While a filter is off, routes that use it by filter id forward every event that passes their
  schema. Routes with inline conditions are unaffected. `filters update --active` checks the saved
  conditions again before turning the filter on.
- `transforms test -H "Name: Value"` (repeatable, up to 100) passes request headers to the
  transform. Only `content-type`, `user-agent`, `x-github-event`, `x-gitlab-event`,
  `stripe-signature` and `x-hookbase-hop` reach it, as at delivery, and the output lists any others
  it dropped. JavaScript, TypeScript and Liquid read them as `headers`, and jq and JSONata as
  `$headers`. JMESPath, JSON Logic and XSLT see the payload only.

### Events & Deliveries
```bash
hookbase events list              # List recent events (alias: hookbase logs)
hookbase events follow            # Stream live events
hookbase deliveries list          # List deliveries
hookbase deliveries replay <id>   # Replay a failed delivery
hookbase deliveries replay <id> --patch '{"order":{"total":100}}' --header X-Debug=1
hookbase deliveries replay <id> --payload @fixed.json --destination backup
hookbase deliveries bulk-replay --status failed
hookbase stream                   # Stream live events/deliveries in real time (SSE)
```

### Outbound: Applications, Endpoints, Messages, DLQ
```bash
hookbase outbound applications list           # List webhook applications
hookbase outbound endpoints create            # Create a webhook endpoint
hookbase outbound endpoints test <id>         # Test an endpoint
hookbase outbound endpoints reset-circuit <id>
hookbase outbound send --app <id> --event-type user.created --payload '{}'
hookbase outbound messages list               # List outbound messages
hookbase outbound messages attempts <id>      # List delivery attempts for a message
hookbase outbound dlq list                    # List Dead Letter Queue messages
hookbase outbound dlq bulk-retry              # Retry multiple DLQ messages
hookbase outbound stats                       # Delivery stats summary + DLQ breakdown
```

### Tunnels
```bash
hookbase tunnels start 3000            # Create and connect a tunnel
hookbase tunnels list                  # List all tunnels
hookbase tunnels connect <id> <port>   # Connect to existing tunnel
hookbase listen 3000                   # Shorthand alias for tunnels start
hookbase tunnel 3000                   # Same, also as "tunnel --port 3000" (tunnels works too)
```

`listen`, `tunnels start` and the `tunnel <port>` shorthand take the same flags (`--name`, `--subdomain`,
`--filter-source`, `--filter-event`, `--filter-expr`, `--filter-skip-status`, `--json`). A subcommand name
(`tunnel list`, `tunnel s 3000`) always runs that subcommand.

### Cron Jobs
```bash
hookbase tools cron list                 # List cron jobs
hookbase tools cron create               # Create a cron job
hookbase tools cron trigger <jobId>      # Manually trigger a run
hookbase tools cron follow               # Monitor executions in real time
hookbase tools cron groups list          # List cron job groups
```

### API Keys
```bash
hookbase api-keys list                # List API keys
hookbase api-keys create              # Create a new API key
hookbase api-keys revoke <id>         # Revoke an API key
hookbase api-keys rotate-secret <id>  # Rotate a key's secret (requires a session login)
```

### Audit Logs
```bash
hookbase audit-logs list              # List audit log entries
hookbase audit-logs export            # Export audit logs as CSV
```

### Other
```bash
hookbase forward <url>       # Quick forward webhooks to a URL
hookbase trigger             # Send a test webhook event to a source (signed by default)
hookbase init                # Scaffold a webhook handler project (express, fastify, hono, nextjs, cloudflare-worker)
hookbase config              # Show configuration
```

### Webhook Tests in CI
```bash
hookbase test init -d <destination>        # Write hookbase.tests.yaml and print a test signing secret
hookbase fixtures pull                     # Write scrubbed fixtures to .hookbase/fixtures (review, then commit)
hookbase fixtures pull --mode catalog --provider stripe   # Provider sample payloads instead (every plan)
hookbase fixtures pull --update refresh    # Re-render the fixtures on disk after a transform change
hookbase test run --junit webhook-tests.xml   # Send them to your app and check its responses
```

`fixtures pull` asks Hookbase for the requests a destination received (`--mode events`, Pro and
Business) or would receive for its providers' sample payloads (`--mode catalog`, every plan). Hookbase
scrubs them before they leave: your delivery redaction policies apply, then emails, phones, names,
addresses, IPs, card numbers and secrets get realistic fakes that stay the same on every pull. Custom and
auth header values never leave Hookbase; fixtures list those headers by name only. Each file prints a
scrub report. Review the files before committing them, since free text can still hold personal data.

`test run` needs no API key. It sends each fixture straight from the CI runner to `target` (your app on
localhost or a preview URL), signed like a Hookbase delivery (Standard Webhooks `webhook-*` and
`x-hookbase-*` headers) with a **test** secret your app accepts in that environment, never the
destination's real one. Responses are checked against `expect` rules in the config: status (default
`2xx`), latency, headers, JSON body paths, a JSONata `expr` or a JSON Schema. In GitHub Actions it also
writes the job summary and an error annotation for each failed fixture.

Exit codes: `0` passed, `1` a fixture failed or couldn't be sent, `2` bad config, fixtures or flags
(including a missing signing secret), `3` a Hookbase API error (`fixtures pull`, `test run --fresh`).

Treat `hookbase.tests.yaml` as code: it picks the URL the fixtures are sent to and the headers they carry, and its `expr` checks run inside the CLI. Don't run `test run` in a job that has secrets and checks out an untrusted pull request (for example `pull_request_target`). The config can't read `HOOKBASE_API_KEY`, the signing secret, `GITHUB_TOKEN` or the runner's `ACTIONS_*` variables.

```yaml
# Steps in a GitHub Actions job
- run: npm start &          # your app, configured with the same test secret
  env:
    HOOKBASE_TEST_SIGNING_SECRET: ${{ secrets.HOOKBASE_TEST_SIGNING_SECRET }}
- run: npx --yes @hookbase/cli@2 test run --wait-for http://localhost:3000/health --junit webhook-tests.xml
  env:
    HOOKBASE_TEST_SIGNING_SECRET: ${{ secrets.HOOKBASE_TEST_SIGNING_SECRET }}
```

### Agent Skills
```bash
hookbase skills list                              # Skills published at www.hookbase.app
hookbase skills show triage-failed-delivery       # Print a skill's SKILL.md
hookbase skills install --all                     # Write .claude/skills/<name>/SKILL.md for every skill
hookbase skills install webhook-relay-setup --agents   # .agents/skills instead (Cursor, OpenHands, Warp, ...)
hookbase skills install --all --dir path/to/skills     # Any other skills directory
hookbase skills install --all --force             # Replace SKILL.md files that differ from the published ones
```

Skills come from the site's [Agent Skills Discovery](https://github.com/cloudflare/agent-skills-discovery-rfc)
index, `https://www.hookbase.app/.well-known/agent-skills/index.json`. Each SKILL.md is checked against the
SHA-256 digest in the index before it is shown or written. Everything is fetched from the site's own origin,
redirects included (at most three), four downloads at a time, with a 15-second timeout. `install` downloads and
checks every skill and every target before writing any: a SKILL.md that differs from the published one (your edits,
or an older version) is left alone unless you pass `--force`. Files are written to a temporary file and moved into
place, and if a write fails the error names the skills already written.

The default directory is `.claude/skills` under the current directory (`.agents/skills` with `--agents`). No part of
that path below the current directory may be a symlink, so a symlinked `.claude` in a cloned repo is refused. A
`--dir` path is used as it resolves, symlinks included, but nothing below it is written through a symlink. Set
`HOOKBASE_SITE_URL` to install from another site, such as a local build.

Exit codes: `0` done, `2` bad names or flags, a file or symlink in the way, or a file-system error (for example
permission denied or a full disk), `3` the index or a skill couldn't be fetched or didn't match its digest.

### Interactive Dashboard
```bash
hookbase dashboard    # Launch TUI dashboard
```

Navigate with `Tab` or number keys `1-6`, use arrow keys to browse lists, `Enter` to select, and `Esc` to go back.

## Environment Variables

```bash
HOOKBASE_API_KEY    # API key for authentication
HOOKBASE_API_URL    # Custom API URL
HOOKBASE_SITE_URL   # Custom site URL for `hookbase skills` (default https://www.hookbase.app)
HOOKBASE_ORG_ID     # Default organization ID (overrides the configured current org)
HOOKBASE_ORG_SLUG   # Org slug to pair with HOOKBASE_ORG_ID
HOOKBASE_DEBUG      # Set to 1/true for verbose debug output
HOOKBASE_TEST_SIGNING_SECRET  # Test secret `hookbase test run` signs with (another name can be set in hookbase.tests.yaml)
```

## CI/CD Usage

```bash
export HOOKBASE_API_KEY="whr_live_xxx"
hookbase sources list --json
hookbase deliveries bulk-replay --status failed --yes
```

## Documentation

- [CLI Commands Reference](https://www.hookbase.app/docs/receive/cli/commands)
- [API Documentation](https://www.hookbase.app/docs/receive/api)
- [Tunnels Guide](https://www.hookbase.app/docs/receive/guide/tunnels)

## License

MIT
