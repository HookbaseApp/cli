import { input, confirm, select } from '@inquirer/prompts';
import { ExitPromptError } from '@inquirer/core';
import * as api from '../lib/api.js';
import * as logger from '../lib/logger.js';
import { promptFilterConditions } from './routes.js';

import { requireAuth } from '../lib/requireAuth.js';
import { formatOutput } from '../lib/output.js';

function isPromptCancelled(error: unknown): boolean {
  return error instanceof ExitPromptError ||
    (error instanceof Error && error.name === 'ExitPromptError');
}

const FILTER_OPERATORS = [
  'equals', 'not_equals', 'contains', 'starts_with', 'ends_with',
  'exists', 'not_exists', 'greater_than', 'less_than', 'regex',
] as const;

/** What turning a filter off does (api/src/routes/filters.ts PATCH, migration 0164). */
export const FILTER_OFF_EFFECT =
  'Routes that use it by filter id now forward every event that passes their schema. Routes with inline conditions are unaffected.';

/**
 * Parse a "field:operator:value" flag into a FilterCondition, or an error. A bad condition is an
 * error, never skipped: a filter saved without one of its conditions lets through events it was
 * meant to stop.
 */
export function parseConditionFlag(raw: string): { ok: true; condition: api.FilterCondition } | { ok: false; error: string } {
  const i1 = raw.indexOf(':');
  if (i1 === -1) return { ok: false, error: `--condition "${raw}" must be field:operator:value` };
  const i2 = raw.indexOf(':', i1 + 1);
  const field = raw.slice(0, i1).trim();
  const operator = (i2 === -1 ? raw.slice(i1 + 1) : raw.slice(i1 + 1, i2)).trim();
  const value = i2 === -1 ? undefined : raw.slice(i2 + 1);
  if (!field) return { ok: false, error: `--condition "${raw}" has no field (expected field:operator:value)` };
  if (!(FILTER_OPERATORS as readonly string[]).includes(operator)) {
    return { ok: false, error: `--condition "${raw}": operator must be one of ${FILTER_OPERATORS.join(', ')}` };
  }
  return { ok: true, condition: { field, operator: operator as api.FilterCondition['operator'], value } };
}

/** Every --condition flag, or the first error. */
function parseConditionFlags(values: string[]): { ok: true; conditions: api.FilterCondition[] } | { ok: false; error: string } {
  const conditions: api.FilterCondition[] = [];
  for (const raw of values) {
    const parsed = parseConditionFlag(raw);
    if (!parsed.ok) return parsed;
    conditions.push(parsed.condition);
  }
  return { ok: true, conditions };
}

function statusLabel(f: api.Filter): string {
  return api.isFilterActive(f) ? logger.green('active') : logger.dimText('inactive');
}

export async function filtersListCommand(options: { json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();
  const spinner = logger.spinner('Fetching filters...');
  const result = await api.getFilters();
  if (result.error) { spinner.fail('Failed to fetch filters'); logger.error(result.error); return; }
  spinner.stop();
  const filters = result.data?.filters || [];
  if (options.json || options.xml || options.yaml) { console.log(formatOutput(filters, options.xml, options.yaml)); return; }
  if (filters.length === 0) { logger.info('No filters found'); logger.dim('Create one with "hookbase filters create"'); return; }
  // No Routes column: GET /filters does not return a route count, so it always read 0.
  logger.table(
    ['ID', 'Name', 'Status', 'Logic', 'Conditions'],
    filters.map((f) => [
      f.id,
      f.name,
      statusLabel(f),
      f.logic || 'AND',
      String(api.filterConditionsOf(f).length),
    ]),
  );
}

export async function filtersCreateCommand(options: {
  name?: string;
  logic?: string;
  condition?: string[];
  description?: string;
  yes?: boolean;
  json?: boolean;
  xml?: boolean;
  yaml?: boolean;
}): Promise<void> {
  requireAuth();

  let name = options.name;
  let logic = (options.logic || 'AND').toUpperCase() as 'AND' | 'OR';
  if (logic !== 'AND' && logic !== 'OR') { logger.error('--logic must be AND or OR'); return; }

  let conditions: api.FilterCondition[] = [];
  if (options.condition && options.condition.length > 0) {
    const parsed = parseConditionFlags(options.condition);
    if (!parsed.ok) { logger.error(parsed.error); return; }
    conditions = parsed.conditions;
  }

  try {
    if (!name) {
      name = await input({ message: 'Filter name:', validate: (v) => v.length > 0 || 'Name is required' });
    }
    if (conditions.length === 0) {
      conditions = await promptFilterConditions();
      if (conditions.length > 1 && options.logic === undefined) {
        logic = await select({ message: 'Combine conditions with:', choices: [{ name: 'AND', value: 'AND' }, { name: 'OR', value: 'OR' }], default: 'AND' }) as 'AND' | 'OR';
      }
    }
  } catch (error) {
    if (isPromptCancelled(error)) { logger.log(''); logger.info('Cancelled'); return; }
    throw error;
  }

  if (conditions.length === 0) { logger.error('At least one condition is required'); return; }

  const spinner = logger.spinner('Creating filter...');
  const result = await api.createFilter({ name: name!, description: options.description, logic, conditions });
  if (result.error) { spinner.fail('Failed to create filter'); logger.error(result.error); return; }
  spinner.succeed('Filter created');
  if (options.json || options.xml || options.yaml) { console.log(formatOutput(result.data?.filter, options.xml, options.yaml)); return; }
  const f = result.data?.filter;
  if (f) { logger.log(''); logger.box('Filter Created', [`ID:   ${f.id}`, `Name: ${f.name}`, `Logic: ${logic}`, `Conditions: ${conditions.length}`].join('\n')); }
}

export async function filtersGetCommand(filterId: string, options: { json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();
  const spinner = logger.spinner('Fetching filter...');
  const result = await api.getFilter(filterId);
  if (result.error) { spinner.fail('Failed to fetch filter'); logger.error(result.error); return; }
  spinner.stop();
  const f = result.data?.filter;
  if (options.json || options.xml || options.yaml) { console.log(formatOutput(f, options.xml, options.yaml)); return; }
  if (!f) { logger.error('Filter not found'); return; }
  logger.log('');
  logger.log(logger.bold('Filter Details'));
  logger.log('');
  logger.log(`ID:          ${f.id}`);
  logger.log(`Name:        ${f.name}`);
  if (f.description) logger.log(`Description: ${f.description}`);
  logger.log(`Status:      ${statusLabel(f)}`);
  logger.log(`Logic:       ${f.logic || 'AND'}`);
  if (!api.isFilterActive(f)) logger.dim(`Off: ${FILTER_OFF_EFFECT} Turn it on with "hookbase filters update ${f.id} --active".`);
  logger.log('');
  logger.log('Conditions (on the payload):');
  for (const c of api.filterConditionsOf(f)) {
    logger.log(`  ${c.field} ${c.operator}${c.value !== undefined ? ` ${c.value}` : ''}`);
  }
  logger.log('');
}

/** The API's answer to turning a filter on whose saved conditions fail today's checks, with what to do. */
function updateErrorMessage(result: { error?: string; code?: string }, activating: boolean, sentConditions: boolean): string {
  const message = result.error ?? 'Update failed';
  if (activating && !sentConditions && (result.code === 'REGEX_UNSAFE' || /saved conditions/.test(message))) {
    return `${message}. Pass new conditions with --condition along with --active.`;
  }
  return message;
}

export async function filtersUpdateCommand(
  filterId: string,
  options: {
    name?: string;
    description?: string;
    logic?: string;
    condition?: string[];
    active?: boolean;
    inactive?: boolean;
    json?: boolean;
    xml?: boolean;
    yaml?: boolean;
  },
): Promise<void> {
  requireAuth();

  if (options.active && options.inactive) { logger.error('Use either --active or --inactive, not both.'); return; }

  const update: api.UpdateFilterInput = {};
  if (options.name !== undefined) {
    if (!options.name.trim()) { logger.error('--name can\'t be empty'); return; }
    update.name = options.name;
  }
  if (options.description !== undefined) update.description = options.description;
  if (options.logic !== undefined) {
    const logic = options.logic.toUpperCase();
    if (logic !== 'AND' && logic !== 'OR') { logger.error('--logic must be AND or OR'); return; }
    update.logic = logic;
  }
  if (options.condition && options.condition.length > 0) {
    const parsed = parseConditionFlags(options.condition);
    if (!parsed.ok) { logger.error(parsed.error); return; }
    update.conditions = parsed.conditions;
  }
  if (options.active) update.isActive = true;
  if (options.inactive) update.isActive = false;

  if (Object.keys(update).length === 0) {
    logger.error('No updates specified. Use --name, --description, --logic, --condition, --active or --inactive');
    return;
  }

  const spinner = logger.spinner('Updating filter...');
  const result = await api.updateFilter(filterId, update);
  if (result.error) {
    spinner.fail('Failed to update filter');
    logger.error(updateErrorMessage(result, update.isActive === true, update.conditions !== undefined));
    return;
  }
  spinner.succeed(update.isActive === true ? 'Filter turned on' : update.isActive === false ? 'Filter turned off' : 'Filter updated');

  if (options.json || options.xml || options.yaml) {
    // PATCH answers { success: true }; print the updated filter, as `destinations update` does.
    const updated = await api.getFilter(filterId);
    console.log(formatOutput(updated.data?.filter ?? result.data, options.xml, options.yaml));
    return;
  }
  if (update.conditions) logger.dim(`Conditions replaced (${update.conditions.length}).`);
  if (update.isActive === false) logger.warn(FILTER_OFF_EFFECT);
  if (update.isActive === true) logger.dim('Routes that use it by filter id apply its conditions again.');
}

export async function filtersDeleteCommand(filterId: string, options: { yes?: boolean; json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();
  try {
    if (!options.yes) {
      const confirmed = await confirm({ message: `Delete filter ${filterId}? This cannot be undone.`, default: false });
      if (!confirmed) { logger.info('Cancelled'); return; }
    }
  } catch (error) {
    if (isPromptCancelled(error)) { logger.log(''); logger.info('Cancelled'); return; }
    throw error;
  }
  const spinner = logger.spinner('Deleting filter...');
  const result = await api.deleteFilter(filterId);
  if (result.error) { spinner.fail('Failed to delete filter'); logger.error(result.error); return; }
  spinner.succeed('Filter deleted');
  if (options.json || options.xml || options.yaml) console.log(formatOutput({ success: true, filterId }, options.xml, options.yaml));
}
