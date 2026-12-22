/**
 * Online-dev runtime-env document projection (`APP_ONLINE_DEV_SPEC.md` §4).
 *
 * The browser apps fetch `/runtime-env.json` from the Vite dev server. In an
 * online-dev session the served document must pin every SDK base URL to the
 * selected deployed edge (cloud style) or to the local renderer origin
 * (explicit same-origin fan-out). The committed profile files stay untouched:
 * this is a serve-time projection only.
 */

/** SDK base URL keys mirrored from `sdkwork-specs/tools/browser-cloud-api-base.mjs`. */
export const SDK_BASE_URL_KEYS = Object.freeze([
  'appApiBaseUrl',
  'backendApiBaseUrl',
  'driveAppApiBaseUrl',
  'appbaseAppApiBaseUrl',
  'deployAppApiBaseUrl',
  'openApiBaseUrl',
  'sdkBaseUrl',
]);

/** Runtime-env key consumed by the mall browser SDK base resolver during online dev. */
export const ONLINE_DEV_API_BASE_URL_ENV = 'SDKWORK_ONLINE_DEV_API_BASE_URL';

/**
 * Project one runtime-env document for an online-dev session.
 *
 * @param {Record<string, unknown>} document committed profile document.
 * @param {object} options projection options.
 * @param {string} [options.edgeOrigin] selected deployed edge; absent keeps the document as-is.
 * @param {boolean} [options.sameOriginFanout] true keeps the renderer origin as the browser base.
 * @param {string} [options.rendererOrigin] local renderer origin, for example `http://127.0.0.1:5175`.
 * @param {Record<string, string>} [options.identity] OEM identity fields to expose to the renderer.
 * @returns {Record<string, unknown>} a new document; the input is never mutated.
 */
export function projectOnlineDevRuntimeEnvDocument(document, {
  edgeOrigin = '',
  sameOriginFanout = false,
  rendererOrigin = '',
  identity = {},
} = {}) {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('runtime-env document must be a JSON object.');
  }
  const edge = String(edgeOrigin ?? '').trim();
  if (!edge) {
    return { ...document };
  }
  let parsedEdge;
  try {
    parsedEdge = new URL(edge);
  } catch {
    throw new Error(`online-dev edge must be an absolute HTTPS origin, got ${JSON.stringify(edge)}.`);
  }
  if (parsedEdge.protocol !== 'https:' || parsedEdge.pathname !== '/' || parsedEdge.search || parsedEdge.hash) {
    throw new Error(`online-dev edge must be a domain-only HTTPS origin, got ${JSON.stringify(edge)}.`);
  }
  let base = parsedEdge.origin;
  if (sameOriginFanout) {
    const renderer = String(rendererOrigin ?? '').trim().replace(/\/+$/u, '');
    let parsedRenderer;
    try {
      parsedRenderer = new URL(renderer);
    } catch {
      throw new Error(`same-origin fan-out needs an absolute renderer origin, got ${JSON.stringify(rendererOrigin)}.`);
    }
    if (
      parsedRenderer.protocol !== 'http:'
      || !['127.0.0.1', 'localhost'].includes(parsedRenderer.hostname)
    ) {
      throw new Error(`same-origin fan-out renderer origin must be loopback HTTP, got ${JSON.stringify(rendererOrigin)}.`);
    }
    base = parsedRenderer.origin;
  }
  const next = {
    ...document,
    browserOriginMode: sameOriginFanout ? 'same-origin' : 'cross-origin',
    cloudApiBaseUrls: [base],
    [ONLINE_DEV_API_BASE_URL_ENV]: base,
  };
  for (const key of SDK_BASE_URL_KEYS) {
    next[key] = base;
  }
  for (const [key, value] of Object.entries(identity ?? {})) {
    const normalized = String(value ?? '').trim();
    if (normalized) {
      next[key] = normalized;
    }
  }
  return next;
}
