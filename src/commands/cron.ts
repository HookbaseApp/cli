import { input, confirm, select } from '@inquirer/prompts';
import { ExitPromptError } from '@inquirer/core';
import * as api from '../lib/api.js';
import * as logger from '../lib/logger.js';

import { requireAuth } from '../lib/requireAuth.js';
import { formatOutput } from '../lib/output.js';
import { cronExecutionTone, skippedRunReason, skippedRunReasons, summarizeCronExecutions } from '../lib/cronStatus.js';
import { sanitizeTerminalText, truncateText } from '../lib/shadow.js';

/** Helper to check if an error is a prompt cancellation (Ctrl+C) */
function isPromptCancelled(error: unknown): boolean {
  return error instanceof ExitPromptError ||
    (error instanceof Error && error.name === 'ExitPromptError');
}

const COMMON_TIMEZONES = [
  { name: 'UTC', value: 'UTC' },
  { name: 'America/New_York (Eastern)', value: 'America/New_York' },
  { name: 'America/Chicago (Central)', value: 'America/Chicago' },
  { name: 'America/Denver (Mountain)', value: 'America/Denver' },
  { name: 'America/Los_Angeles (Pacific)', value: 'America/Los_Angeles' },
  { name: 'Europe/London', value: 'Europe/London' },
  { name: 'Europe/Paris', value: 'Europe/Paris' },
  { name: 'Europe/Berlin', value: 'Europe/Berlin' },
  { name: 'Asia/Tokyo', value: 'Asia/Tokyo' },
  { name: 'Asia/Shanghai', value: 'Asia/Shanghai' },
  { name: 'Asia/Singapore', value: 'Asia/Singapore' },
  { name: 'Australia/Sydney', value: 'Australia/Sydney' },
];

const HTTP_METHODS = [
  { name: 'POST', value: 'POST' },
  { name: 'GET', value: 'GET' },
  { name: 'PUT', value: 'PUT' },
  { name: 'PATCH', value: 'PATCH' },
  { name: 'DELETE', value: 'DELETE' },
];

const COMMON_CRON_PRESETS = [
  { name: 'Every minute', value: '* * * * *' },
  { name: 'Every 5 minutes', value: '*/5 * * * *' },
  { name: 'Every 15 minutes', value: '*/15 * * * *' },
  { name: 'Every 30 minutes', value: '*/30 * * * *' },
  { name: 'Every hour', value: '0 * * * *' },
  { name: 'Every 6 hours', value: '0 */6 * * *' },
  { name: 'Every 12 hours', value: '0 */12 * * *' },
  { name: 'Daily at midnight', value: '0 0 * * *' },
  { name: 'Daily at noon', value: '0 12 * * *' },
  { name: 'Weekly (Sunday midnight)', value: '0 0 * * 0' },
  { name: 'Monthly (1st at midnight)', value: '0 0 1 * *' },
  { name: 'Custom...', value: 'custom' },
];

// Parse date string from API (stored as UTC without Z suffix) to Date object
function parseUTCDate(dateStr: string | null | undefined): Date | null {
  if (!dateStr) return null;
  // API stores dates as "YYYY-MM-DD HH:MM:SS" in UTC
  // Add Z suffix to parse as UTC, or handle ISO format
  const normalized = dateStr.includes('T') ? dateStr : dateStr.replace(' ', 'T') + 'Z';
  return new Date(normalized);
}

function formatDate(dateStr: string | null | undefined): string {
  const date = parseUTCDate(dateStr);
  if (!date) return '-';
  return date.toLocaleString();
}

function formatRelativeTime(dateStr: string | null | undefined): string {
  const date = parseUTCDate(dateStr);
  if (!date) return '-';
  const now = new Date();
  const diffMs = date.getTime() - now.getTime();
  const diffMinutes = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMs < 0) {
    // Past
    const absDiffMinutes = Math.abs(diffMinutes);
    const absDiffHours = Math.abs(diffHours);
    const absDiffDays = Math.abs(diffDays);
    if (absDiffMinutes < 1) return 'just now';
    if (absDiffMinutes < 60) return `${absDiffMinutes}m ago`;
    if (absDiffHours < 24) return `${absDiffHours}h ago`;
    return `${absDiffDays}d ago`;
  } else {
    // Future
    if (diffMinutes < 1) return 'in <1m';
    if (diffMinutes < 60) return `in ${diffMinutes}m`;
    if (diffHours < 24) return `in ${diffHours}h`;
    return `in ${diffDays}d`;
  }
}

function describeCronExpression(expr: string): string {
  const parts = expr.split(' ');
  if (parts.length !== 5) return expr;
  const [minute, hour] = parts;

  // Simple descriptions for common patterns
  if (expr === '* * * * *') return 'Every minute';
  if (expr === '0 * * * *') return 'Every hour';
  if (expr === '0 0 * * *') return 'Daily at midnight';
  if (expr === '0 12 * * *') return 'Daily at noon';
  if (expr === '0 0 * * 0') return 'Weekly on Sunday';
  if (expr === '0 0 1 * *') return 'Monthly on the 1st';
  if (minute.startsWith('*/')) return `Every ${minute.slice(2)} minutes`;
  if (hour.startsWith('*/') && minute === '0') return `Every ${hour.slice(2)} hours`;

  return expr;
}

function validateCronExpression(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  const patterns = [
    /^(\*|([0-5]?\d)(,([0-5]?\d))*|(\*|([0-5]?\d))\/\d+|([0-5]?\d)-([0-5]?\d))$/, // minute
    /^(\*|([01]?\d|2[0-3])(,([01]?\d|2[0-3]))*|(\*|([01]?\d|2[0-3]))\/\d+|([01]?\d|2[0-3])-([01]?\d|2[0-3]))$/, // hour
    /^(\*|([1-9]|[12]\d|3[01])(,([1-9]|[12]\d|3[01]))*|(\*|([1-9]|[12]\d|3[01]))\/\d+|([1-9]|[12]\d|3[01])-([1-9]|[12]\d|3[01]))$/, // day of month
    /^(\*|([1-9]|1[0-2])(,([1-9]|1[0-2]))*|(\*|([1-9]|1[0-2]))\/\d+|([1-9]|1[0-2])-([1-9]|1[0-2]))$/, // month
    /^(\*|[0-6](,[0-6])*|(\*|[0-6])\/\d+|[0-6]-[0-6])$/, // day of week
  ];

  return parts.every((part, i) => patterns[i].test(part));
}

export async function cronListCommand(options: { json?: boolean; xml?: boolean; yaml?: boolean; all?: boolean }): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Fetching cron jobs...');
  const result = await api.getCronJobs();

  if (result.error) {
    spinner.fail('Failed to fetch cron jobs');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  const raw = result.data as any;
  let jobs: any[] = raw?.cronJobs || raw?.cron_jobs || raw?.data || [];

  // Filter to active only by default
  if (!options.all) {
    jobs = jobs.filter((j: any) => j.is_active ?? j.isActive);
  }

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(jobs, options.xml, options.yaml));
    return;
  }

  if (jobs.length === 0) {
    logger.info(options.all ? 'No cron jobs found' : 'No active cron jobs found');
    logger.dim('Create cron jobs with "hookbase cron create"');
    if (!options.all) {
      logger.dim('Use --all to show inactive jobs');
    }
    return;
  }

  logger.table(
    ['ID', 'Name', 'Schedule', 'URL', 'Status', 'Next Run', 'Last Run'],
    jobs.map((j: any) => [
      j.id,
      j.name.slice(0, 20) + (j.name.length > 20 ? '...' : ''),
      describeCronExpression(j.cron_expression || j.cronExpression),
      j.url.slice(0, 30) + (j.url.length > 30 ? '...' : ''),
      (j.is_active ?? j.isActive) ? logger.green('active') : logger.dimText('inactive'),
      formatRelativeTime(j.next_run_at || j.nextRunAt),
      formatRelativeTime(j.last_run_at || j.lastRunAt),
    ])
  );

  logger.log('');
  logger.dim(`Showing ${jobs.length} job(s)${!options.all ? ' (active only, use --all for all)' : ''}`);
}

export async function cronCreateCommand(options: {
  name?: string;
  schedule?: string;
  url?: string;
  method?: string;
  timezone?: string;
  payload?: string;
  headers?: string;
  timeout?: number;
  group?: string;
  staticIp?: boolean;
  yes?: boolean;
  json?: boolean;
  xml?: boolean;
  yaml?: boolean;
}): Promise<void> {
  requireAuth();

  let name = options.name;
  let cronExpression = options.schedule;
  let url = options.url;
  let method = options.method || 'POST';
  let timezone = options.timezone || 'UTC';
  let payload = options.payload;
  let headers: Record<string, string> | undefined;
  let groupId = options.group;

  // Parse headers if provided
  if (options.headers) {
    try {
      headers = JSON.parse(options.headers);
    } catch {
      logger.error('Invalid headers JSON. Use format: \'{"Header-Name": "value"}\'');
      return;
    }
  }

  // Interactive mode - wrapped in try-catch to handle Ctrl+C gracefully
  try {
    if (!name || !cronExpression || !url) {
      name = name || await input({
        message: 'Job name:',
        validate: (value) => value.length > 0 || 'Name is required',
      });

      // Schedule selection
      if (!cronExpression) {
        const preset = await select({
          message: 'Select schedule:',
          choices: COMMON_CRON_PRESETS,
        });

        if (preset === 'custom') {
          cronExpression = await input({
            message: 'Enter cron expression (minute hour day month weekday):',
            validate: (value) => validateCronExpression(value) || 'Invalid cron expression. Use 5-field format: * * * * *',
          });
        } else {
          cronExpression = preset;
        }
      }

      url = url || await input({
        message: 'URL to call:',
        validate: (value) => {
          try {
            new URL(value);
            return true;
          } catch {
            return 'Invalid URL';
          }
        },
      });

      method = await select({
        message: 'HTTP method:',
        choices: HTTP_METHODS,
        default: 'POST',
      });

      timezone = await select({
        message: 'Timezone:',
        choices: [...COMMON_TIMEZONES, { name: 'Other (enter manually)', value: 'other' }],
        default: 'UTC',
      });

      if (timezone === 'other') {
        timezone = await input({
          message: 'Enter timezone (e.g., America/New_York):',
          default: 'UTC',
        });
      }

      // Optional payload
      const addPayload = await confirm({
        message: 'Add request payload?',
        default: false,
      });

      if (addPayload) {
        payload = await input({
          message: 'Enter JSON payload:',
          validate: (value) => {
            if (!value) return true;
            try {
              JSON.parse(value);
              return true;
            } catch {
              return 'Invalid JSON';
            }
          },
        });
      }

      // Optional headers
      const addHeaders = await confirm({
        message: 'Add custom headers?',
        default: false,
      });

      if (addHeaders) {
        const headerInput = await input({
          message: 'Enter headers as JSON (e.g., {"X-Api-Key": "secret"}):',
          validate: (value) => {
            if (!value) return true;
            try {
              JSON.parse(value);
              return true;
            } catch {
              return 'Invalid JSON';
            }
          },
        });
        if (headerInput) {
          headers = JSON.parse(headerInput);
        }
      }

      // Optional group selection
      const groupsResult = await api.getCronGroups();
      const grpRaw = groupsResult.data as any;
      const availGroups: any[] = grpRaw?.groups || grpRaw?.data || [];
      if (availGroups.length > 0) {
        const groupChoice = await select({
          message: 'Add to a group? (optional):',
          choices: [
            { name: 'No group', value: '' },
            ...availGroups.map((g: any) => ({ name: g.name, value: g.id })),
          ],
        });
        if (groupChoice) {
          groupId = groupChoice;
        }
      }
    }

    if (!options.yes && !options.name) {
      logger.log('');
      logger.log(logger.bold('Summary:'));
      logger.log(`  Name:     ${name}`);
      logger.log(`  Schedule: ${cronExpression} (${describeCronExpression(cronExpression!)})`);
      logger.log(`  URL:      ${method} ${url}`);
      logger.log(`  Timezone: ${timezone}`);
      if (payload) logger.log(`  Payload:  ${payload.slice(0, 50)}${payload.length > 50 ? '...' : ''}`);
      if (headers) logger.log(`  Headers:  ${JSON.stringify(headers)}`);
      logger.log('');

      const confirmed = await confirm({
        message: 'Create this cron job?',
        default: true,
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

  const spinner = logger.spinner('Creating cron job...');
  const result = await api.createCronJob({
    name: name!,
    cronExpression: cronExpression!,
    url: url!,
    method,
    timezone,
    payload,
    headers,
    // commander delivers --timeout as a string; parse so we send a real number.
    timeoutMs: options.timeout !== undefined ? parseInt(String(options.timeout), 10) : undefined,
    groupId,
    useStaticIp: options.staticIp,
  });

  if (result.error) {
    spinner.fail('Failed to create cron job');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Cron job created');

  const createRaw = result.data as any;
  const job = createRaw?.cronJob || createRaw?.cron_job || createRaw?.data;

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(job, options.xml, options.yaml));
    return;
  }

  if (job) {
    logger.log('');
    logger.box('Cron Job Created', [
      `ID:       ${job.id}`,
      `Name:     ${job.name}`,
      `Schedule: ${describeCronExpression(job.cron_expression || job.cronExpression)}`,
      `URL:      ${job.method} ${job.url}`,
      `Timezone: ${job.timezone}`,
      ``,
      `Next run: ${formatDate(job.next_run_at || job.nextRunAt)}`,
    ].join('\n'));
  }
}

export async function cronGetCommand(
  jobId: string,
  options: { json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Fetching cron job...');
  const result = await api.getCronJob(jobId);

  if (result.error) {
    spinner.fail('Failed to fetch cron job');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  const getRaw = result.data as any;
  const job: any = getRaw?.cronJob || getRaw?.cron_job || getRaw?.data;

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(job, options.xml, options.yaml));
    return;
  }

  if (!job) {
    logger.error('Cron job not found');
    return;
  }

  const cronExpr = job.cron_expression || job.cronExpression;
  const nextRun = job.next_run_at || job.nextRunAt;
  const lastRun = job.last_run_at || job.lastRunAt;
  const createdAt = job.created_at || job.createdAt;
  const updatedAt = job.updated_at || job.updatedAt;
  const timeoutMs = job.timeout_ms ?? job.timeoutMs ?? 30000;
  const notifyFailure = job.notify_on_failure ?? job.notifyOnFailure;
  const notifySuccess = job.notify_on_success ?? job.notifyOnSuccess;
  const notifyEmails = job.notify_emails || job.notifyEmails;
  const consecutiveFailures = job.consecutive_failures ?? job.consecutiveFailures;

  logger.log('');
  logger.log(logger.bold('Cron Job Details'));
  logger.log('');
  logger.log(`ID:           ${job.id}`);
  logger.log(`Name:         ${job.name}`);
  if (job.description) {
    logger.log(`Description:  ${job.description}`);
  }
  logger.log(`Schedule:     ${cronExpr} (${describeCronExpression(cronExpr)})`);
  logger.log(`Timezone:     ${job.timezone}`);
  logger.log(`Status:       ${(job.is_active ?? job.isActive) ? logger.green('active') : logger.red('inactive')}`);
  logger.log('');
  logger.log(logger.bold('Request'));
  logger.log(`URL:          ${job.url}`);
  logger.log(`Method:       ${job.method}`);
  logger.log(`Timeout:      ${timeoutMs}ms`);
  const staticIp = job.use_static_ip ?? job.useStaticIp;
  logger.log(`Static IP:    ${staticIp === 1 || staticIp === true ? logger.green('enabled') : logger.dimText('disabled')}`);
  if (job.headers) {
    logger.log(`Headers:      ${job.headers}`);
  }
  if (job.payload) {
    logger.log(`Payload:      ${job.payload}`);
  }
  logger.log('');
  logger.log(logger.bold('Timing'));
  logger.log(`Next run:     ${formatDate(nextRun)} (${formatRelativeTime(nextRun)})`);
  logger.log(`Last run:     ${formatDate(lastRun)} (${formatRelativeTime(lastRun)})`);
  logger.log(`Created:      ${formatDate(createdAt)}`);
  logger.log(`Updated:      ${formatDate(updatedAt)}`);

  if (notifyFailure || notifySuccess) {
    logger.log('');
    logger.log(logger.bold('Notifications'));
    logger.log(`On failure:   ${notifyFailure ? 'Yes' : 'No'}`);
    logger.log(`On success:   ${notifySuccess ? 'Yes' : 'No'}`);
    if (notifyEmails) {
      logger.log(`Emails:       ${notifyEmails}`);
    }
    if (consecutiveFailures) {
      logger.log(`Consecutive failures: ${consecutiveFailures}`);
    }
  }
  logger.log('');
}

export async function cronUpdateCommand(
  jobId: string,
  options: {
    name?: string;
    schedule?: string;
    url?: string;
    method?: string;
    timezone?: string;
    payload?: string;
    headers?: string;
    timeout?: number;
    active?: boolean;
    inactive?: boolean;
    staticIp?: boolean;
    json?: boolean;
    xml?: boolean;
    yaml?: boolean;
  }
): Promise<void> {
  requireAuth();

  const updateData: Parameters<typeof api.updateCronJob>[1] = {};

  if (options.name) updateData.name = options.name;
  if (options.schedule) {
    if (!validateCronExpression(options.schedule)) {
      logger.error('Invalid cron expression. Use 5-field format: * * * * *');
      return;
    }
    updateData.cronExpression = options.schedule;
  }
  if (options.url) updateData.url = options.url;
  if (options.method) updateData.method = options.method;
  if (options.timezone) updateData.timezone = options.timezone;
  if (options.payload) updateData.payload = options.payload;
  if (options.headers) {
    try {
      updateData.headers = JSON.parse(options.headers);
    } catch {
      logger.error('Invalid headers JSON');
      return;
    }
  }
  if (options.timeout !== undefined) updateData.timeoutMs = parseInt(String(options.timeout), 10);
  if (options.active) updateData.isActive = true;
  if (options.inactive) updateData.isActive = false;
  if (options.staticIp !== undefined) updateData.useStaticIp = options.staticIp;

  if (Object.keys(updateData).length === 0) {
    logger.error('No updates specified. Use --name, --schedule, --url, --method, --timezone, --active, --inactive, --static-ip, or --no-static-ip');
    return;
  }

  const spinner = logger.spinner('Updating cron job...');
  const result = await api.updateCronJob(jobId, updateData);

  if (result.error) {
    spinner.fail('Failed to update cron job');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Cron job updated');

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput({ success: true, jobId }, options.xml, options.yaml));
  }
}

export async function cronDeleteCommand(
  jobId: string,
  options: { yes?: boolean; json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  if (!options.yes) {
    const confirmed = await confirm({
      message: `Are you sure you want to delete cron job ${jobId}? This will also delete all execution history. This cannot be undone.`,
      default: false,
    });
    if (!confirmed) {
      logger.info('Cancelled');
      return;
    }
  }

  const spinner = logger.spinner('Deleting cron job...');
  const result = await api.deleteCronJob(jobId);

  if (result.error) {
    spinner.fail('Failed to delete cron job');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Cron job deleted');

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput({ success: true, jobId }, options.xml, options.yaml));
  }
}

export async function cronTriggerCommand(
  jobId: string,
  options: { json?: boolean; xml?: boolean; yaml?: boolean; wait?: boolean }
): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Triggering cron job...');
  const result = await api.triggerCronJob(jobId);

  if (result.error) {
    spinner.fail('Failed to trigger cron job');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Cron job triggered');

  const trigRaw = result.data as any;
  const execution: any = trigRaw?.execution || trigRaw?.data;

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(execution, options.xml, options.yaml));
    return;
  }

  if (execution) {
    logger.log('');
    logger.log(`Execution ID: ${execution.id}`);
    logger.log(`Status:       ${getStatusDisplay(execution.status)}`);
    const respStatus = execution.responseStatus ?? execution.response_status;
    if (respStatus) {
      logger.log(`Response:     ${respStatus}`);
    }
    const latency = execution.latencyMs ?? execution.latency_ms;
    if (latency) {
      logger.log(`Latency:      ${latency}ms`);
    }
    const execError = execution.error || execution.error_message || execution.errorMessage;
    if (execError) {
      logger.log(`Error:        ${logger.red(execError)}`);
    }
    logger.log('');
  }
}

function getStatusDisplay(status: string): string {
  switch (status) {
    case 'success':
      return logger.green('success');
    case 'failed':
      return logger.red('failed');
    case 'pending':
      return logger.yellow('pending');
    // Refused at the monthly event quota and not sent: neither a success nor a failure.
    case 'skipped':
      return logger.dimText('skipped');
    default:
      return status;
  }
}

export async function cronHistoryCommand(
  jobId: string,
  options: { limit?: number; json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  const limit = options.limit || 20;

  const spinner = logger.spinner('Fetching execution history...');
  const result = await api.getCronExecutions(jobId, limit);

  if (result.error) {
    spinner.fail('Failed to fetch execution history');
    logger.error(result.error);
    return;
  }

  spinner.stop();

  const histRaw = result.data as any;
  const executions: any[] = histRaw?.executions || histRaw?.data || [];

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput(executions, options.xml, options.yaml));
    return;
  }

  if (executions.length === 0) {
    logger.info('No execution history found');
    logger.dim('Trigger the job with "hookbase cron trigger <jobId>"');
    return;
  }

  logger.table(
    ['ID', 'Status', 'HTTP Status', 'Latency', 'Started', 'Completed'],
    executions.map((e: any) => {
      const respStatus = e.response_status ?? e.responseStatus;
      const latency = e.latency_ms ?? e.latencyMs;
      const startedAt = e.started_at || e.startedAt;
      const completedAt = e.completed_at || e.completedAt;
      return [
        e.id,
        getStatusDisplay(e.status),
        respStatus ? String(respStatus) : '-',
        latency ? `${latency}ms` : '-',
        formatRelativeTime(startedAt),
        completedAt ? formatRelativeTime(completedAt) : '-',
      ];
    })
  );

  // Why the skipped runs were not sent: one line per reason, since a page usually holds one.
  const skippedReasons = skippedRunReasons(executions);
  if (skippedReasons.length > 0) {
    logger.log('');
    for (const { reason, count } of skippedReasons) {
      logger.log(`${count} skipped ${count === 1 ? 'run was' : 'runs were'} not sent: ${reason}`);
    }
  }

  // Show summary stats. A skipped run is neither a success nor a failure, and has no latency.
  const summary = summarizeCronExecutions(executions);
  const skippedPart = summary.skipped > 0 ? `, Skipped: ${summary.skipped}` : '';

  logger.log('');
  logger.dim(`Showing ${executions.length} execution(s)`);
  logger.dim(`Success: ${summary.success}, Failed: ${summary.failed}${skippedPart}, Avg Latency: ${summary.avgLatencyMs}ms`);
}

export async function cronEnableCommand(
  jobId: string,
  options: { json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Enabling cron job...');
  const result = await api.updateCronJob(jobId, { isActive: true });

  if (result.error) {
    spinner.fail('Failed to enable cron job');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Cron job enabled');

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput({ success: true, jobId }, options.xml, options.yaml));
  }
}

export async function cronDisableCommand(
  jobId: string,
  options: { json?: boolean; xml?: boolean; yaml?: boolean }
): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Disabling cron job...');
  const result = await api.updateCronJob(jobId, { isActive: false });

  if (result.error) {
    spinner.fail('Failed to disable cron job');
    logger.error(result.error);
    return;
  }

  spinner.succeed('Cron job disabled');

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput({ success: true, jobId }, options.xml, options.yaml));
  }
}

// Interactive cron expression builder
export async function cronBuilderCommand(): Promise<void> {
  logger.log('');
  logger.log(logger.bold('Interactive Cron Expression Builder'));
  logger.dim('Build a cron expression step by step');
  logger.log('');

  // Minute
  const minuteChoice = await select({
    message: 'Minute:',
    choices: [
      { name: 'Every minute (*)', value: '*' },
      { name: 'Every 5 minutes (*/5)', value: '*/5' },
      { name: 'Every 10 minutes (*/10)', value: '*/10' },
      { name: 'Every 15 minutes (*/15)', value: '*/15' },
      { name: 'Every 30 minutes (*/30)', value: '*/30' },
      { name: 'At minute 0', value: '0' },
      { name: 'Custom...', value: 'custom' },
    ],
  });

  let minute = minuteChoice;
  if (minuteChoice === 'custom') {
    minute = await input({
      message: 'Enter minute value (0-59, *, */n, or n-m):',
      validate: (v) => /^(\*|([0-5]?\d)(,([0-5]?\d))*|(\*|([0-5]?\d))\/\d+|([0-5]?\d)-([0-5]?\d))$/.test(v) || 'Invalid minute',
    });
  }

  // Hour
  const hourChoice = await select({
    message: 'Hour:',
    choices: [
      { name: 'Every hour (*)', value: '*' },
      { name: 'Every 2 hours (*/2)', value: '*/2' },
      { name: 'Every 6 hours (*/6)', value: '*/6' },
      { name: 'Every 12 hours (*/12)', value: '*/12' },
      { name: 'At midnight (0)', value: '0' },
      { name: 'At noon (12)', value: '12' },
      { name: 'Business hours (9-17)', value: '9-17' },
      { name: 'Custom...', value: 'custom' },
    ],
  });

  let hour = hourChoice;
  if (hourChoice === 'custom') {
    hour = await input({
      message: 'Enter hour value (0-23, *, */n, or n-m):',
      validate: (v) => /^(\*|([01]?\d|2[0-3])(,([01]?\d|2[0-3]))*|(\*|([01]?\d|2[0-3]))\/\d+|([01]?\d|2[0-3])-([01]?\d|2[0-3]))$/.test(v) || 'Invalid hour',
    });
  }

  // Day of month
  const dayChoice = await select({
    message: 'Day of month:',
    choices: [
      { name: 'Every day (*)', value: '*' },
      { name: '1st of month', value: '1' },
      { name: '15th of month', value: '15' },
      { name: 'Last week (25-31)', value: '25-31' },
      { name: 'Custom...', value: 'custom' },
    ],
  });

  let dayOfMonth = dayChoice;
  if (dayChoice === 'custom') {
    dayOfMonth = await input({
      message: 'Enter day of month (1-31, *, */n, or n-m):',
      validate: (v) => /^(\*|([1-9]|[12]\d|3[01])(,([1-9]|[12]\d|3[01]))*|(\*|([1-9]|[12]\d|3[01]))\/\d+|([1-9]|[12]\d|3[01])-([1-9]|[12]\d|3[01]))$/.test(v) || 'Invalid day',
    });
  }

  // Month
  const monthChoice = await select({
    message: 'Month:',
    choices: [
      { name: 'Every month (*)', value: '*' },
      { name: 'Q1 (Jan-Mar)', value: '1-3' },
      { name: 'Q2 (Apr-Jun)', value: '4-6' },
      { name: 'Q3 (Jul-Sep)', value: '7-9' },
      { name: 'Q4 (Oct-Dec)', value: '10-12' },
      { name: 'Custom...', value: 'custom' },
    ],
  });

  let month = monthChoice;
  if (monthChoice === 'custom') {
    month = await input({
      message: 'Enter month (1-12, *, */n, or n-m):',
      validate: (v) => /^(\*|([1-9]|1[0-2])(,([1-9]|1[0-2]))*|(\*|([1-9]|1[0-2]))\/\d+|([1-9]|1[0-2])-([1-9]|1[0-2]))$/.test(v) || 'Invalid month',
    });
  }

  // Day of week
  const dowChoice = await select({
    message: 'Day of week:',
    choices: [
      { name: 'Every day (*)', value: '*' },
      { name: 'Weekdays (Mon-Fri)', value: '1-5' },
      { name: 'Weekends (Sat-Sun)', value: '0,6' },
      { name: 'Monday', value: '1' },
      { name: 'Friday', value: '5' },
      { name: 'Sunday', value: '0' },
      { name: 'Custom...', value: 'custom' },
    ],
  });

  let dayOfWeek = dowChoice;
  if (dowChoice === 'custom') {
    dayOfWeek = await input({
      message: 'Enter day of week (0-6 where 0=Sunday, *, or n-m):',
      validate: (v) => /^(\*|[0-6](,[0-6])*|(\*|[0-6])\/\d+|[0-6]-[0-6])$/.test(v) || 'Invalid day of week',
    });
  }

  const expression = `${minute} ${hour} ${dayOfMonth} ${month} ${dayOfWeek}`;

  logger.log('');
  logger.box('Generated Cron Expression', [
    expression,
    '',
    `Description: ${describeCronExpression(expression)}`,
    '',
    'Field reference:',
    '  minute hour day-of-month month day-of-week',
    '  (0-59) (0-23) (1-31) (1-12) (0-6, Sun=0)',
  ].join('\n'));

  const copyAction = await select({
    message: 'What would you like to do?',
    choices: [
      { name: 'Use this to create a new cron job', value: 'create' },
      { name: 'Just show the expression', value: 'show' },
    ],
  });

  if (copyAction === 'create') {
    await cronCreateCommand({ schedule: expression });
  }
}

// Monitor cron executions in real-time
export async function cronFollowCommand(options: {
  job?: string;
  interval?: number;
}): Promise<void> {
  requireAuth();

  const pollInterval = (options.interval || 5) * 1000; // Default 5 seconds
  let lastSeenExecutions: Set<string> = new Set();
  let isFirstPoll = true;

  logger.log('');
  logger.log(logger.bold('Monitoring Cron Executions'));
  logger.dim('Press Ctrl+C to stop');
  logger.log('');

  // Get job info if specific job is requested
  let jobName: string | undefined;
  if (options.job) {
    const jobResult = await api.getCronJob(options.job);
    const followJobRaw = jobResult.data as any;
    const followJob = followJobRaw?.cronJob || followJobRaw?.cron_job || followJobRaw?.data;
    if (followJob) {
      jobName = followJob.name;
      logger.log(`Monitoring job: ${logger.cyan(jobName!)}`);
      logger.log('');
    }
  } else {
    logger.log('Monitoring all cron jobs');
    logger.log('');
  }

  const poll = async () => {
    try {
      if (options.job) {
        // Monitor specific job
        const result = await api.getCronExecutions(options.job, 10);
        const pollRaw = result.data as any;
        const pollExecs = pollRaw?.executions || pollRaw?.data || [];
        if (pollExecs.length > 0) {
          const executions = pollExecs;

          for (const exec of executions.reverse()) {
            if (!lastSeenExecutions.has(exec.id)) {
              if (!isFirstPoll) {
                printExecution(exec, jobName);
              }
              lastSeenExecutions.add(exec.id);
            }
          }
        }
      } else {
        // Monitor all jobs - need to fetch all jobs first
        const jobsResult = await api.getCronJobs();
        const allJobsRaw = jobsResult.data as any;
        const allJobs: any[] = allJobsRaw?.cronJobs || allJobsRaw?.cron_jobs || allJobsRaw?.data || [];
        if (allJobs.length > 0) {
          for (const job of allJobs) {
            const execResult = await api.getCronExecutions(job.id, 5);
            const execRaw = execResult.data as any;
            const jobExecs: any[] = execRaw?.executions || execRaw?.data || [];
            if (jobExecs.length > 0) {
              for (const exec of jobExecs.reverse()) {
                if (!lastSeenExecutions.has(exec.id)) {
                  if (!isFirstPoll) {
                    printExecution(exec, job.name);
                  }
                  lastSeenExecutions.add(exec.id);
                }
              }
            }
          }
        }
      }

      isFirstPoll = false;
    } catch {
      // Silently continue on errors
    }
  };

  // Initial poll to get baseline
  await poll();
  isFirstPoll = false;

  // Set up polling interval
  const intervalId = setInterval(poll, pollInterval);

  // Handle Ctrl+C gracefully
  process.on('SIGINT', () => {
    clearInterval(intervalId);
    logger.log('');
    logger.info('Stopped monitoring');
    process.exit(0);
  });

  // Keep the process running
  await new Promise(() => {});
}

/**
 * Visible widths of the `cron follow` job name, status and HTTP columns: the name as it always
 * was, SUCCESS, and a 3-digit code.
 */
const FOLLOW_JOB_NAME_WIDTH = 20;
const FOLLOW_STATUS_WIDTH = 7;
const FOLLOW_HTTP_WIDTH = 3;

/** One line per execution for `cron follow` (alias `watch`), plus its error or skip reason. */
export function printExecution(exec: any, jobName?: string): void {
  const startedAt = exec.started_at || exec.startedAt;
  // A 2-digit hour, so the time is as wide at 9:59 as at 10:00 (a 12-hour locale drops the zero).
  const timestamp = new Date(startedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  // Following every job prints each run under its job's name: cut to the column like the status,
  // and terminal-safe, since it is the job owner's text.
  const name = jobName
    ? truncateText(sanitizeTerminalText(jobName), FOLLOW_JOB_NAME_WIDTH).padEnd(FOLLOW_JOB_NAME_WIDTH)
    : '';
  // Each column is padded before it is coloured, so it takes the same width whatever the colour's
  // escape codes add, and with or without a colour at all.
  const tone = cronExecutionTone(exec.status);
  const status = tone === 'success'
    ? logger.green('SUCCESS'.padEnd(FOLLOW_STATUS_WIDTH))
    : tone === 'failure'
    ? logger.red('FAILED'.padEnd(FOLLOW_STATUS_WIDTH))
    : tone === 'in_progress'
    ? logger.yellow('PENDING'.padEnd(FOLLOW_STATUS_WIDTH))
    // 'skipped' (refused at the monthly event quota, not sent), or a status added later, cut to
    // the column so the columns after it stay in place.
    : logger.dimText(
        truncateText((sanitizeTerminalText(exec.status) || 'unknown').toUpperCase(), FOLLOW_STATUS_WIDTH)
          .padEnd(FOLLOW_STATUS_WIDTH),
      );

  const respStatus = exec.response_status ?? exec.responseStatus;
  const httpStatus = respStatus
    ? (respStatus >= 200 && respStatus < 300
        ? logger.green(String(respStatus).padEnd(FOLLOW_HTTP_WIDTH))
        : logger.red(String(respStatus).padEnd(FOLLOW_HTTP_WIDTH)))
    // No response: a run in flight, one that got no answer, or one skipped and never sent.
    : '-'.padEnd(FOLLOW_HTTP_WIDTH);

  const latency = (exec.latency_ms ?? exec.latencyMs) ? `${exec.latency_ms ?? exec.latencyMs}ms` : '-';

  logger.log(
    `${logger.dimText(timestamp)} ` +
    `${name ? logger.cyan(name) + ' ' : ''}` +
    `${status} ` +
    `HTTP ${httpStatus} ` +
    `${logger.dimText(latency)}`
  );

  if (exec.status === 'skipped') {
    logger.log(`  ${logger.dimText('Reason:')} ${skippedRunReason(exec)}`);
    return;
  }
  const errorMsg = exec.error_message || exec.errorMessage;
  if (errorMsg) {
    logger.log(`  ${logger.red('Error:')} ${errorMsg}`);
  }
}

// Quick status overview of all cron jobs
export async function cronStatusCommand(options: { json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();

  const spinner = logger.spinner('Fetching cron status...');

  const [jobsResult, groupsResult] = await Promise.all([
    api.getCronJobs(),
    api.getCronGroups(),
  ]);

  if (jobsResult.error) {
    spinner.fail('Failed to fetch cron jobs');
    logger.error(jobsResult.error);
    return;
  }

  spinner.stop();

  const statusJobsRaw = jobsResult.data as any;
  const jobs: any[] = statusJobsRaw?.cronJobs || statusJobsRaw?.cron_jobs || statusJobsRaw?.data || [];
  const statusGroupsRaw = groupsResult.data as any;
  const groups: any[] = statusGroupsRaw?.groups || statusGroupsRaw?.data || [];

  if (options.json || options.xml || options.yaml) {
    console.log(formatOutput({ jobs, groups }, options.xml, options.yaml));
    return;
  }

  const activeJobs = jobs.filter((j: any) => j.is_active ?? j.isActive);
  const inactiveJobs = jobs.filter((j: any) => !(j.is_active ?? j.isActive));

  // Jobs with upcoming executions (next 1 hour)
  const now = new Date();
  const oneHourLater = new Date(now.getTime() + 60 * 60 * 1000);
  const upcomingJobs = activeJobs.filter((j: any) => {
    // API timestamps are UTC without a Z suffix — parseUTCDate handles that;
    // a raw `new Date()` would misread them as local time for non-UTC users.
    const nextRun = parseUTCDate(j.next_run_at || j.nextRunAt);
    if (!nextRun) return false;
    return nextRun >= now && nextRun <= oneHourLater;
  });

  logger.log('');
  logger.log(logger.bold('Cron Jobs Status'));
  logger.log('');
  logger.log(`Total jobs:    ${jobs.length}`);
  logger.log(`Active:        ${logger.green(String(activeJobs.length))}`);
  logger.log(`Inactive:      ${logger.dimText(String(inactiveJobs.length))}`);
  logger.log(`Groups:        ${groups.length}`);
  logger.log('');

  if (upcomingJobs.length > 0) {
    logger.log(logger.bold('Upcoming Executions (next hour):'));
    logger.log('');

    upcomingJobs
      .sort((a: any, b: any) => (parseUTCDate(a.next_run_at || a.nextRunAt)?.getTime() ?? 0) - (parseUTCDate(b.next_run_at || b.nextRunAt)?.getTime() ?? 0))
      .forEach((job: any) => {
        const nextRun = parseUTCDate(job.next_run_at || job.nextRunAt)!;
        const diffMinutes = Math.round((nextRun.getTime() - now.getTime()) / (1000 * 60));
        logger.log(`  ${logger.cyan(job.name.padEnd(25))} in ${diffMinutes}m (${nextRun.toLocaleTimeString()})`);
      });

    logger.log('');
  }

  // Show recently failed jobs if any
  const recentlyFailed = jobs.filter((j: any) => (j.consecutive_failures ?? j.consecutiveFailures ?? 0) > 0);
  if (recentlyFailed.length > 0) {
    logger.log(logger.bold(logger.red('Jobs with Recent Failures:')));
    logger.log('');

    recentlyFailed.forEach((job: any) => {
      const failures = job.consecutive_failures ?? job.consecutiveFailures ?? 0;
      logger.log(`  ${logger.red(job.name.padEnd(25))} ${failures} consecutive failure(s)`);
    });

    logger.log('');
  }

  logger.dim('Use "hookbase cron list" for full job listing');
  logger.dim('Use "hookbase cron follow" to monitor executions in real-time');
}
