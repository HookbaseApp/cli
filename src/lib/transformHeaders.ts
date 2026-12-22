/**
 * The request headers a transform can read. No imports, so command registration (groups/inbound.ts)
 * can use these in help text while tests mock lib/api.js.
 */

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
