import { readFileSync } from 'fs';
import { input, confirm, select } from '@inquirer/prompts';
import { ExitPromptError } from '@inquirer/core';
import * as api from '../lib/api.js';
import * as logger from '../lib/logger.js';
import { loadFeatures, ensureFeature } from '../lib/advanced.js';

import { loadTransformEngines, transformEngineChoices, inferTransformTypeFromFile, engineUnavailableMessage } from '../lib/transformEngines.js';
import { requireAuth } from '../lib/requireAuth.js';
import { formatOutput } from '../lib/output.js';
import { readJsonArg, readTextArg } from '../lib/parseJson.js';
import { TRANSFORM_HEADERS, TRANSFORM_TEST_MAX_HEADERS, HEADER_AWARE_TRANSFORM_TYPES } from '../lib/transformHeaders.js';

function isPromptCancelled(error: unknown): boolean {
  return error instanceof ExitPromptError ||
    (error instanceof Error && error.name === 'ExitPromptError');
}

export async function transformsListCommand(options: { json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();
  const spinner = logger.spinner('Fetching transforms...');
  const result = await api.getTransforms();
  if (result.error) { spinner.fail('Failed to fetch transforms'); logger.error(result.error); return; }
  spinner.stop();
  const transforms = (result.data?.transforms || []) as any[];
  if (options.json || options.xml || options.yaml) { console.log(formatOutput(transforms, options.xml, options.yaml)); return; }
  if (transforms.length === 0) { logger.info('No transforms found'); logger.dim('Create one with "hookbase transforms create"'); return; }
  logger.table(
    ['ID', 'Name', 'Type', 'Routes'],
    transforms.map((t) => [
      t.id,
      t.name,
      t.type || t.transformType || '-',
      String(t.route_count ?? t.routeCount ?? 0),
    ]),
  );
}

export async function transformsCreateCommand(options: {
  name?: string;
  type?: string;
  code?: string;
  file?: string;
  description?: string;
  yes?: boolean;
  json?: boolean;
  xml?: boolean;
  yaml?: boolean;
}): Promise<void> {
  requireAuth();
  await loadFeatures();
  if (!ensureFeature('transforms', 'Transforms')) return;

  let name = options.name;
  let transformType = options.type;
  let code = options.code;
  if (options.file) {
    try { code = readFileSync(options.file, 'utf8'); }
    catch (e) { logger.error(`Could not read --file: ${(e as Error).message}`); return; }
    if (!transformType) transformType = inferTransformTypeFromFile(options.file);
  }
  const engines = await loadTransformEngines();

  try {
    if (!name) {
      name = await input({ message: 'Transform name:', validate: (v) => v.length > 0 || 'Name is required' });
    }
    if (!transformType) {
      transformType = await select({
        message: 'Transform type:',
        choices: transformEngineChoices(engines),
        default: 'jsonata',
      });
    }
    if (!code) {
      code = await input({ message: 'Transform code:', validate: (v) => v.length > 0 || 'Code is required' });
    }
  } catch (error) {
    if (isPromptCancelled(error)) { logger.log(''); logger.info('Cancelled'); return; }
    throw error;
  }

  if (!engines.some((e) => e.type === transformType)) {
    logger.error(`Invalid transform type "${transformType}" (valid: ${engines.map((e) => e.type).join(', ')})`);
    return;
  }

  const spinner = logger.spinner('Creating transform...');
  const result = await api.createTransform({
    name: name!,
    code: code!,
    transformType: transformType as api.TransformType,
    description: options.description,
  });
  if (result.error) { spinner.fail('Failed to create transform'); logger.error(engineUnavailableMessage(result) ?? result.error); return; }
  spinner.succeed('Transform created');
  if (options.json || options.xml || options.yaml) { console.log(formatOutput(result.data?.transform, options.xml, options.yaml)); return; }
  const t = result.data?.transform;
  if (t) {
    logger.log('');
    logger.box('Transform Created', [`ID:   ${t.id}`, `Name: ${t.name}`].join('\n'));
  }
}

export async function transformsGetCommand(transformId: string, options: { json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();
  const spinner = logger.spinner('Fetching transform...');
  const result = await api.getTransform(transformId);
  if (result.error) { spinner.fail('Failed to fetch transform'); logger.error(result.error); return; }
  spinner.stop();
  const t = result.data?.transform as any;
  if (options.json || options.xml || options.yaml) { console.log(formatOutput(t, options.xml, options.yaml)); return; }
  if (!t) { logger.error('Transform not found'); return; }
  logger.log('');
  logger.log(logger.bold('Transform Details'));
  logger.log('');
  logger.log(`ID:   ${t.id}`);
  logger.log(`Name: ${t.name}`);
  logger.log(`Type: ${t.type || t.transformType || '-'}`);
  logger.log('');
  logger.log('Code:');
  logger.log(t.code ?? t.expression ?? '(none)');
  logger.log('');
}

/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Parse repeatable `-H "Name: Value"` flags into the test's `headers` object. Names are lowercased,
 * as the API does, so a later flag for the same header replaces an earlier one.
 */
export function parseTransformHeaderFlags(values: string[] | undefined): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const headers: Record<string, string> = {};
  for (const raw of values ?? []) {
    const colon = raw.indexOf(':');
    const name = colon > 0 ? raw.slice(0, colon).trim() : '';
    if (!name || !HEADER_NAME.test(name)) {
      // Only what looks like the name is echoed: the value can be a signature (stripe-signature).
      const shown = raw.split(/[:=]/)[0].trim().slice(0, 40);
      return { ok: false, error: `--header ${shown ? `"${shown}" ` : ''}must be "Name: Value", e.g. "X-GitHub-Event: push"` };
    }
    headers[name.toLowerCase()] = raw.slice(colon + 1).trim();
  }
  if (Object.keys(headers).length > TRANSFORM_TEST_MAX_HEADERS) {
    return { ok: false, error: `At most ${TRANSFORM_TEST_MAX_HEADERS} --header flags` };
  }
  return { ok: true, headers };
}

const TRANSFORM_HEADER_LIST = TRANSFORM_HEADERS.join(', ');

/** Why a test could not run (HTTP errors) or what the transform reported (success false). */
function transformTestErrorMessage(res: { error?: string; code?: string; retryAfter?: number }): string {
  const unavailable = engineUnavailableMessage(res);
  if (unavailable) return unavailable;
  switch (res.code) {
    case 'INVALID_HEADERS':
      return `${res.error ?? 'Invalid headers'} (at most ${TRANSFORM_TEST_MAX_HEADERS}).`;
    case 'RATE_LIMITED':
      return res.retryAfter !== undefined
        ? `Too many transform tests (60 a minute per organization). Try again in ${res.retryAfter}s.`
        : (res.error ?? 'Too many transform tests.');
    case 'TEST_PAYLOAD_TOO_LARGE':
      return `${res.error ?? 'The payload is too large.'} The limit is 1 MiB.`;
    default:
      return res.error ?? 'Transform failed';
  }
}

export async function transformsTestCommand(
  transformId: string | undefined,
  options: {
    code?: string;
    file?: string;
    type?: string;
    payload?: string;
    header?: string[];
    json?: boolean;
    xml?: boolean;
    yaml?: boolean;
  },
): Promise<void> {
  requireAuth();
  const structured = !!(options.json || options.xml || options.yaml);
  const fail = (message: string) => { logger.error(message); process.exitCode = 1; };

  const inline = options.code !== undefined || options.file !== undefined;
  if (transformId && inline) { fail('Give a saved transform or --code/--file, not both.'); return; }
  if (!transformId && !inline) { fail('Give a saved transform (id or slug), or the code with --code or --file.'); return; }
  if (options.code !== undefined && options.file !== undefined) { fail('Use either --code or --file, not both.'); return; }
  if (transformId && options.type !== undefined) { fail('--type applies to --code/--file; a saved transform runs as its own type.'); return; }
  if (options.payload === undefined) { fail('--payload is required: inline JSON or @file (raw text for an xml or text transform).'); return; }

  const headers = parseTransformHeaderFlags(options.header);
  if (!headers.ok) { fail(headers.error); return; }

  let code: string;
  let transformType: string;
  let inputFormat: string | undefined;
  let outputFormat: string | undefined;
  if (transformId) {
    const saved = await api.getTransform(transformId);
    if (saved.error || !saved.data?.transform) { fail(saved.error || 'Transform not found'); return; }
    const t = saved.data.transform as unknown as { code?: string; expression?: string; transformType?: string; type?: string; inputFormat?: string; outputFormat?: string };
    code = t.code ?? t.expression ?? '';
    transformType = t.transformType ?? t.type ?? 'jsonata';
    inputFormat = t.inputFormat;
    outputFormat = t.outputFormat;
  } else {
    if (options.file !== undefined) {
      try { code = readFileSync(options.file, 'utf8'); }
      catch (e) { fail(`Could not read --file: ${(e as Error).message}`); return; }
    } else {
      code = options.code!;
    }
    transformType = options.type ?? (options.file !== undefined ? inferTransformTypeFromFile(options.file) : undefined) ?? 'jsonata';
  }
  if (!code) { fail('The transform has no code.'); return; }

  // An xml or text transform reads the raw body: the API passes a string payload through as is.
  let payload: unknown;
  if (inputFormat === 'xml' || inputFormat === 'text') {
    const read = readTextArg(options.payload, '--payload');
    if (!read.ok) { fail(read.error); return; }
    payload = read.value;
  } else {
    const read = readJsonArg(options.payload, '--payload');
    if (!read.ok) { fail(read.error); return; }
    payload = read.value;
  }

  const headerCount = Object.keys(headers.headers).length;
  const spinner = logger.spinner('Running transform...');
  const result = await api.testTransform({
    code,
    payload,
    transformType: transformType as api.TransformType,
    inputFormat: inputFormat as 'json' | 'xml' | 'text' | undefined,
    outputFormat: outputFormat as 'json' | 'xml' | 'text' | undefined,
    ...(headerCount > 0 ? { headers: headers.headers } : {}),
  });
  if (result.error) { spinner.fail('Transform test failed'); fail(transformTestErrorMessage(result)); return; }

  const data = result.data!;
  if (data.success) spinner.succeed('Transform ran');
  else { spinner.fail('Transform failed'); process.exitCode = 1; }

  if (structured) { console.log(formatOutput(data, options.xml, options.yaml)); return; }

  if (!data.success) logger.error(transformTestErrorMessage(data));
  if (data.droppedHeaders && data.droppedHeaders.length > 0) {
    logger.warn(`Not passed to the transform: ${data.droppedHeaders.join(', ')}. A delivery's transform sees only ${TRANSFORM_HEADER_LIST}.`);
  }
  if (headerCount > 0 && !HEADER_AWARE_TRANSFORM_TYPES.includes(transformType)) {
    logger.dim(`A ${transformType} transform reads the payload only, so the headers make no difference to it.`);
  }
  if (!data.success) return;

  logger.log('');
  logger.log(logger.bold(`Output${data.contentType ? ` (${data.contentType})` : ''}:`));
  if (data.result === undefined) logger.dim('(no output)');
  else logger.log(typeof data.result === 'string' ? data.result : JSON.stringify(data.result, null, 2));
  logger.log('');
}

export async function transformsDeleteCommand(transformId: string, options: { yes?: boolean; json?: boolean; xml?: boolean; yaml?: boolean }): Promise<void> {
  requireAuth();
  try {
    if (!options.yes) {
      const confirmed = await confirm({ message: `Delete transform ${transformId}? This cannot be undone.`, default: false });
      if (!confirmed) { logger.info('Cancelled'); return; }
    }
  } catch (error) {
    if (isPromptCancelled(error)) { logger.log(''); logger.info('Cancelled'); return; }
    throw error;
  }
  const spinner = logger.spinner('Deleting transform...');
  const result = await api.deleteTransform(transformId);
  if (result.error) { spinner.fail('Failed to delete transform'); logger.error(result.error); return; }
  spinner.succeed('Transform deleted');
  if (options.json || options.xml || options.yaml) console.log(formatOutput({ success: true, transformId }, options.xml, options.yaml));
}
