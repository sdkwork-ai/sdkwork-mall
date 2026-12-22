#!/usr/bin/env node
/**
 * Standard lifecycle dispatcher plus the online development surface:
 * `pnpm prod` (`APP_ONLINE_DEV_SPEC.md`,
 * `PNPM_SCRIPT_SPEC.md` section 3.1).
 *
 * `prod` runs local, live-reloading mall clients against an already deployed
 * `cloud.production` environment selected by an explicit OEM domain. It starts
 * only client dev tooling: no local API gateway, worker, database, migration,
 * or seed process, and it never builds, packages, or deploys a release.
 *
 * The selected OEM binding owns the production edge. Browser surfaces use the
 * cloud-style direct base by default: the locally served document pins every
 * SDK base URL to the selected deployed edge, and the browser calls that domain
 * directly. `--same-origin-fanout` is the explicit fallback for deployments
 * that cannot allow the workstation origin in their local debug CORS policy.
 * Both transports keep one selected edge and the same lifecycle identity.
 *
 * Usage:
 *   pnpm prod -- --oem-domain birdcoder.com
 *   pnpm prod -- --oem-domain birdcoder.com --architecture all --dry-run
 *   pnpm prod -- --oem-domain birdcoder.com --architecture pc,h5
 *   pnpm prod -- --oem-domain birdcoder.com --same-origin-fanout
 *   pnpm stop
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  assertApplicationAccessToken,
  isApplicationAccessTokenPendingAppId,
} from '../../sdkwork-specs/tools/app-access-token.mjs';
import { resolveSelectedOem } from '../../sdkwork-specs/tools/oem-binding.mjs';
import { assertOemSurfaceConfigFile } from '../../sdkwork-specs/tools/oem-surface-config.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The one lifecycle profile `prod` may select. */
export const ONLINE_PROFILE_ID = 'cloud.production';
export const ONLINE_DEPLOYMENT_PROFILE = 'cloud';
export const ONLINE_ENVIRONMENT = 'production';

/** Declared edge carriers of the `cloud.production` topology profile. */
export const EDGE_ORIGIN_ENV = 'SDKWORK_MALL_WEB_DEV_API_PROXY_TARGET';
export const EDGE_ORIGIN_LIST_ENV = 'SDKWORK_MALL_WEB_DEV_API_PROXY_TARGETS';

/** Dev-server fan-out carrier consumed by the browser Vite configs. */
export const DEV_API_PROXY_TARGET_ENV = 'SDKWORK_DEV_API_PROXY_TARGET';

/** Online-dev markers consumed by the browser Vite configs. */
export const ONLINE_DEV_API_ORIGIN_ENV = 'SDKWORK_ONLINE_DEV_API_ORIGIN';
export const ONLINE_DEV_SAME_ORIGIN_FANOUT_ENV = 'SDKWORK_ONLINE_DEV_SAME_ORIGIN_FANOUT';
export const ONLINE_DEV_ACCESS_TOKEN_ENV = 'SDKWORK_ONLINE_DEV_ACCESS_TOKEN';
export const ONLINE_DEV_OEM_KEY_ENV = 'SDKWORK_ONLINE_DEV_OEM_KEY';
export const ONLINE_DEV_OEM_DOMAIN_ENV = 'SDKWORK_ONLINE_DEV_OEM_DOMAIN';
export const ONLINE_DEV_OEM_SHA_ENV = 'SDKWORK_ONLINE_DEV_OEM_BINDING_SHA256';
export const ONLINE_DEV_BRAND_NAME_ENV = 'SDKWORK_ONLINE_DEV_BRAND_NAME';

export const ONLINE_DEV_TRANSPORT_CLOUD_EDGE = 'cloud-edge-base';
export const ONLINE_DEV_TRANSPORT_SAME_ORIGIN = 'same-origin-dev-server-fan-out';

export const ONLINE_DEV_STATE_RELATIVE_DIR = '.sdkwork/tmp/online-dev';

/**
 * Runtime targets this repository ships. `--architecture` selects one id,
 * a comma-separated list, `browser` (pc + h5), or `all`.
 */
export const ONLINE_DEV_SURFACES = Object.freeze({
  pc: Object.freeze({
    id: 'pc',
    label: 'PC',
    kind: 'vite',
    appRoot: 'apps/sdkwork-mall-pc',
    surfaceId: 'sdkwork-mall-pc',
    portEnv: 'SDKWORK_MALL_PC_INTERNAL_DEV_PORT',
    ingressBindEnv: 'SDKWORK_MALL_WEB_DEV_INGRESS_BIND',
    defaultPort: 5175,
  }),
  h5: Object.freeze({
    id: 'h5',
    label: 'H5',
    kind: 'vite',
    appRoot: 'apps/sdkwork-mall-h5',
    surfaceId: 'sdkwork-mall-h5',
    portEnv: 'SDKWORK_MALL_H5_INTERNAL_DEV_PORT',
    ingressBindEnv: 'SDKWORK_MALL_H5_WEB_DEV_INGRESS_BIND',
    defaultPort: 5176,
  }),
  'mini-program': Object.freeze({
    id: 'mini-program',
    label: 'Mini program',
    kind: 'mini-program',
    appRoot: 'apps/sdkwork-mall-mini-program',
    surfaceId: 'sdkwork-mall-mini-program',
    format: 'mini-program',
  }),
  flutter: Object.freeze({
    id: 'flutter',
    label: 'Flutter',
    kind: 'flutter',
    appRoot: 'apps/sdkwork-mall-flutter-mobile',
  }),
});

export const ONLINE_DEV_SURFACE_IDS = Object.freeze(Object.keys(ONLINE_DEV_SURFACES));

const SESSION_HEARTBEAT_MS = 2_000;
const SESSION_STALE_MS = 15_000;
const HEALTH_TIMEOUT_MS = 10_000;
const WECHAT_DEVTOOLS_CLI_ENV = 'SDKWORK_WECHAT_DEVTOOLS_CLI';
const WECHAT_SKIP_DOMAIN_VERIFICATION =
  '不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书';
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const HOSTED_EDGE_PATTERN = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u;
const SENSITIVE_ENV_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY)/iu;

function fail(message) {
  throw new Error(message);
}

function trim(value) {
  return String(value ?? '').trim();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
}

export function parseEnvFile(filePath) {
  const values = {};
  const source = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const separator = line.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function readOnlineProfileEnv(repoRoot = REPO_ROOT) {
  const filePath = path.join(repoRoot, 'etc', 'topology', `${ONLINE_PROFILE_ID}.env`);
  if (!fs.existsSync(filePath)) {
    fail(`the ${ONLINE_PROFILE_ID} topology profile is missing: ${filePath}`);
  }
  return parseEnvFile(filePath);
}

/**
 * Normalize one declared edge origin (`APP_ONLINE_DEV_SPEC.md` section 3): a
 * domain-only HTTPS origin, never loopback, a port, credentials, path, query,
 * or fragment.
 */
export function normalizeEdgeOrigin(value, label = 'edge') {
  const raw = trim(value);
  if (!raw) {
    fail(`${label} is required.`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    fail(`${label} must be an absolute HTTPS origin, got ${JSON.stringify(value)}.`);
  }
  const authority = raw.slice(raw.indexOf('//') + 2).split(/[/?#]/u, 1)[0];
  if (parsed.protocol !== 'https:') {
    fail(`${label} must use HTTPS, got ${JSON.stringify(value)}.`);
  }
  if (LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase()) || isIP(parsed.hostname.replace(/^\[|\]$/gu, '')) !== 0) {
    fail(`${label} must name a deployed edge, not loopback or an IP literal, got ${JSON.stringify(value)}.`);
  }
  if (/:\d+$/u.test(authority) || parsed.username !== '' || parsed.password !== '') {
    fail(`${label} must not carry a port or credentials, got ${JSON.stringify(value)}.`);
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    fail(`${label} must be an origin without path, query, or fragment, got ${JSON.stringify(value)}.`);
  }
  if (!HOSTED_EDGE_PATTERN.test(parsed.origin)) {
    fail(`${label} must be a domain-only HTTPS origin, got ${JSON.stringify(value)}.`);
  }
  return parsed.origin;
}

export function resolveDeclaredDevEdges(profileEnv) {
  const primaryRaw = trim(profileEnv?.[EDGE_ORIGIN_ENV]);
  if (!primaryRaw) {
    fail(
      `the ${ONLINE_PROFILE_ID} profile must declare ${EDGE_ORIGIN_ENV}; `
      + 'author it in etc/topology/overrides/cloud.production.env.',
    );
  }
  const primary = normalizeEdgeOrigin(primaryRaw, EDGE_ORIGIN_ENV);
  const listRaw = trim(profileEnv?.[EDGE_ORIGIN_LIST_ENV]);
  if (!listRaw) {
    fail(`the ${ONLINE_PROFILE_ID} profile must declare ${EDGE_ORIGIN_LIST_ENV} as the edge allow-list.`);
  }
  const allowed = [...new Set(
    listRaw.split(',').map((entry) => entry.trim()).filter(Boolean)
      .map((entry) => normalizeEdgeOrigin(entry, EDGE_ORIGIN_LIST_ENV)),
  )];
  if (!allowed.includes(primary)) {
    fail(`${EDGE_ORIGIN_ENV} (${primary}) must be part of ${EDGE_ORIGIN_LIST_ENV}.`);
  }
  return { primary, allowed };
}

/**
 * Resolve the explicit OEM selection and its production edge. The catalog
 * default is never a selector; the binding edge must be declared by the
 * `cloud.production` allow-list.
 */
export function resolveOnlineDevOem({ oemDomain, declared, repoRoot = REPO_ROOT }) {
  const domain = trim(oemDomain).toLowerCase();
  if (!domain) {
    fail(
      'an OEM domain is required: pass --oem-domain <domain> or set SDKWORK_OEM_DOMAIN '
      + '(for example birdcoder.com). The catalog default is never a selector.',
    );
  }
  const selectedOem = resolveSelectedOem({ rootDir: repoRoot, domain });
  if (!selectedOem) {
    fail(`OEM domain ${domain} does not resolve to a declared binding.`);
  }
  if (selectedOem.binding?.release?.enabled === false) {
    fail(
      `OEM binding ${selectedOem.key} is staged (release.enabled=false); `
      + 'complete registration before starting an online dev session.',
    );
  }
  const bindingEnvironment = selectedOem.binding?.environments?.[ONLINE_ENVIRONMENT];
  if (!bindingEnvironment) {
    fail(`OEM binding ${selectedOem.key} declares no ${ONLINE_ENVIRONMENT} environment.`);
  }
  const edgeOrigin = normalizeEdgeOrigin(
    bindingEnvironment.apiBaseUrl,
    `OEM ${selectedOem.key} environments.${ONLINE_ENVIRONMENT}.apiBaseUrl`,
  );
  if (!declared.allowed.includes(edgeOrigin)) {
    fail(
      `the production edge of OEM ${selectedOem.key} (${edgeOrigin}) is not declared in `
      + `${EDGE_ORIGIN_LIST_ENV} (${declared.allowed.join(', ')}).`,
    );
  }
  const brandDomain = trim(selectedOem.binding?.brand?.primaryDomain).toLowerCase() || domain;
  return {
    key: selectedOem.key,
    domain: brandDomain,
    requestedDomain: domain,
    digest: selectedOem.digest,
    edgeOrigin,
    binding: selectedOem.binding,
    brandName: trim(selectedOem.binding?.brand?.displayName) || selectedOem.key,
    tenantId: trim(bindingEnvironment.tenantId),
    organizationId: trim(bindingEnvironment.organizationId ?? '0') || '0',
    ownershipScope: trim(selectedOem.binding?.tokens?.ownershipScope) || 'TENANT',
  };
}

/** Resolve the selected runtime targets in declaration order. */
export function resolveOnlineDevSurfaces(architecture) {
  const requested = trim(architecture) || 'pc';
  const tokens = requested
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    tokens.push('pc');
  }
  const selected = [];
  const add = (id) => {
    if (!selected.includes(id)) {
      selected.push(id);
    }
  };
  for (const token of tokens) {
    if (token === 'all') {
      for (const id of ONLINE_DEV_SURFACE_IDS) {
        add(id);
      }
      continue;
    }
    if (token === 'browser') {
      for (const id of ['pc', 'h5']) {
        add(id);
      }
      continue;
    }
    if (!Object.hasOwn(ONLINE_DEV_SURFACES, token)) {
      fail(
        `--architecture must be one of ${ONLINE_DEV_SURFACE_IDS.join(', ')}, `
        + `or all, browser, or a comma-separated list of those; received ${JSON.stringify(architecture)}.`,
      );
    }
    add(token);
  }
  return selected.map((id) => ONLINE_DEV_SURFACES[id]);
}

export function parseDevPort(raw, label = 'port') {
  const text = trim(raw);
  if (!/^[0-9]+$/u.test(text)) {
    fail(`${label} must be an integer TCP port between 1 and 65535, got ${JSON.stringify(raw)}.`);
  }
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    fail(`${label} must be an integer TCP port between 1 and 65535, got ${JSON.stringify(raw)}.`);
  }
  return port;
}

function resolveOnlineDevPorts({ surfaces, options, env, profileEnv }) {
  const browserSurfaces = surfaces.filter((surface) => surface.kind === 'vite');
  if (options.port !== undefined && browserSurfaces.length === 0) {
    fail('--port applies only to browser surfaces (pc, h5).');
  }
  if (options.port !== undefined && surfaces.length > 1) {
    fail(
      '--port applies to one browser surface; selecting it with more than one surface fails closed.',
    );
  }
  const ports = {};
  for (const surface of browserSurfaces) {
    const raw = options.port !== undefined
      ? options.port
      : trim(env[surface.portEnv]) || trim(profileEnv[surface.portEnv]) || String(surface.defaultPort);
    const port = parseDevPort(raw, `${surface.portEnv} or the app dev port`);
    const bind = trim(env[surface.ingressBindEnv]) || trim(profileEnv[surface.ingressBindEnv]);
    if (bind && bind !== `127.0.0.1:${port}`) {
      fail(
        `${ONLINE_PROFILE_ID} ${surface.ingressBindEnv} must be 127.0.0.1:${port} `
        + `to match the ${surface.id} loopback renderer port.`,
      );
    }
    ports[surface.id] = port;
  }
  return ports;
}

function resolveTransportMode(options) {
  if (options['same-origin-fanout'] && options['cloud-edge-base']) {
    fail('--same-origin-fanout and --cloud-edge-base are mutually exclusive.');
  }
  if (options['same-origin-fanout']) {
    return ONLINE_DEV_TRANSPORT_SAME_ORIGIN;
  }
  return ONLINE_DEV_TRANSPORT_CLOUD_EDGE;
}

function assertSurfaceValue(values, key, expected, label) {
  const actual = trim(values[key]);
  if (actual !== expected) {
    fail(`${label} declares ${key}=${actual || '<missing>'}, expected ${expected}.`);
  }
}

function applicationIdForSurface(oem, surfaceId) {
  const applicationId = trim(oem.binding?.surfaces?.[surfaceId]?.deployApplicationId);
  if (!applicationId || isApplicationAccessTokenPendingAppId(applicationId)) {
    fail(`OEM binding ${oem.key} has no provisioned deploy application anchor for ${surfaceId}.`);
  }
  return applicationId;
}

function expectedApplicationToken(oem, applicationId, runtimeTarget) {
  return {
    appId: applicationId,
    tenantId: oem.tenantId,
    organizationId: oem.organizationId,
    environment: ONLINE_ENVIRONMENT,
    deploymentProfile: ONLINE_DEPLOYMENT_PROFILE,
    runtimeTarget,
    loginScope: oem.organizationId === '0' ? 'TENANT' : 'ORGANIZATION',
    ownershipScope: oem.ownershipScope,
  };
}

/**
 * Resolve and verify the domain-named browser surface config for one OEM.
 * `verifyToken` is false for `--dry-run` so the plan never resolves
 * credentials; the file hash and binding digest are always verified.
 */
export function resolveOemBrowserSurfaceProfile({
  oem,
  surface,
  repoRoot = REPO_ROOT,
  verifyToken = true,
}) {
  const verified = assertOemSurfaceConfigFile({
    rootDir: repoRoot,
    domain: oem.requestedDomain,
    surfaceId: surface.surfaceId,
    profileId: ONLINE_PROFILE_ID,
    format: 'vite',
  });
  const values = parseEnvFile(verified.filePath);
  const label = `OEM profile ${oem.domain}/${surface.surfaceId}/${ONLINE_PROFILE_ID}`;
  assertSurfaceValue(values, 'VITE_SDKWORK_OEM', oem.key, label);
  assertSurfaceValue(values, 'VITE_SDKWORK_PRIMARY_DOMAIN', oem.domain, label);
  assertSurfaceValue(values, 'VITE_SDKWORK_MALL_PLATFORM_API_GATEWAY_HTTP_URL', oem.edgeOrigin, label);
  assertSurfaceValue(values, 'VITE_SDKWORK_PROFILE_ID', ONLINE_PROFILE_ID, label);
  assertSurfaceValue(values, 'VITE_SDKWORK_DEPLOYMENT_PROFILE', ONLINE_DEPLOYMENT_PROFILE, label);
  assertSurfaceValue(values, 'VITE_SDKWORK_ENVIRONMENT', ONLINE_ENVIRONMENT, label);
  assertSurfaceValue(values, 'VITE_SDKWORK_RUNTIME_TARGET', 'browser', label);
  assertSurfaceValue(values, 'VITE_SDKWORK_SURFACE', surface.id, label);
  const applicationId = applicationIdForSurface(oem, surface.surfaceId);
  const accessToken = trim(values.SDKWORK_ACCESS_TOKEN);
  if (!accessToken) {
    fail(`${label} is missing SDKWORK_ACCESS_TOKEN.`);
  }
  if (verifyToken) {
    assertApplicationAccessToken(
      accessToken,
      expectedApplicationToken(oem, applicationId, 'browser'),
    );
  }
  return {
    values,
    browserEnv: Object.fromEntries(
      Object.entries(values).filter(([key]) => key.startsWith('VITE_SDKWORK_')),
    ),
    accessToken,
    applicationId,
    filePath: verified.filePath,
  };
}

/** Resolve and verify the domain-named mini-program surface config for one OEM. */
export function resolveOemMiniProgramSurfaceProfile({
  oem,
  repoRoot = REPO_ROOT,
  verifyToken = true,
}) {
  const surface = ONLINE_DEV_SURFACES['mini-program'];
  const verified = assertOemSurfaceConfigFile({
    rootDir: repoRoot,
    domain: oem.requestedDomain,
    surfaceId: surface.surfaceId,
    profileId: ONLINE_PROFILE_ID,
    format: 'mini-program',
  });
  const values = readJson(verified.filePath);
  const label = `OEM profile ${oem.domain}/${surface.surfaceId}/${ONLINE_PROFILE_ID}`;
  assertSurfaceValue(values, 'SDKWORK_OEM', oem.key, label);
  assertSurfaceValue(values, 'SDKWORK_PRIMARY_DOMAIN', oem.domain, label);
  assertSurfaceValue(values, 'SDKWORK_MALL_MINI_PROGRAM_PLATFORM_API_GATEWAY_HTTP_URL', oem.edgeOrigin, label);
  assertSurfaceValue(values, 'SDKWORK_PROFILE_ID', ONLINE_PROFILE_ID, label);
  assertSurfaceValue(values, 'SDKWORK_DEPLOYMENT_PROFILE', ONLINE_DEPLOYMENT_PROFILE, label);
  assertSurfaceValue(values, 'SDKWORK_ENVIRONMENT', ONLINE_ENVIRONMENT, label);
  assertSurfaceValue(values, 'SDKWORK_RUNTIME_TARGET', 'mini-program', label);
  const applicationId = applicationIdForSurface(oem, surface.surfaceId);
  const accessToken = trim(values.SDKWORK_ACCESS_TOKEN);
  if (!accessToken) {
    fail(`${label} is missing SDKWORK_ACCESS_TOKEN.`);
  }
  if (verifyToken) {
    assertApplicationAccessToken(
      accessToken,
      expectedApplicationToken(oem, applicationId, 'mini-program'),
    );
  }
  return {
    values,
    accessToken,
    applicationId,
    filePath: verified.filePath,
  };
}

function stateFilePath(repoRoot, ...segments) {
  const resolved = path.resolve(repoRoot, ONLINE_DEV_STATE_RELATIVE_DIR, ...segments);
  const relative = path.relative(repoRoot, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    fail(`refusing to write online dev state outside the repository: ${resolved}`);
  }
  return resolved;
}

function displayPath(repoRoot, filePath) {
  return path.relative(repoRoot, filePath).replaceAll('\\', '/');
}

function browserSurfaceEnv({
  surface,
  port,
  oem,
  profile,
  transportMode,
  rendererOrigin,
}) {
  const effectiveBase = transportMode === ONLINE_DEV_TRANSPORT_CLOUD_EDGE
    ? oem.edgeOrigin
    : rendererOrigin;
  const env = {
    ...profile.browserEnv,
    SDKWORK_DEPLOYMENT_PROFILE: ONLINE_DEPLOYMENT_PROFILE,
    SDKWORK_ENVIRONMENT: ONLINE_ENVIRONMENT,
    SDKWORK_PROFILE_ID: ONLINE_PROFILE_ID,
    SDKWORK_MALL_DEPLOYMENT_PROFILE: ONLINE_DEPLOYMENT_PROFILE,
    SDKWORK_MALL_ENVIRONMENT: ONLINE_ENVIRONMENT,
    SDKWORK_MALL_PROFILE_ID: ONLINE_PROFILE_ID,
    VITE_SDKWORK_DEPLOYMENT_PROFILE: ONLINE_DEPLOYMENT_PROFILE,
    VITE_SDKWORK_ENVIRONMENT: ONLINE_ENVIRONMENT,
    VITE_SDKWORK_PROFILE_ID: ONLINE_PROFILE_ID,
    VITE_SDKWORK_RUNTIME_TARGET: 'browser',
    SDKWORK_OEM: oem.key,
    SDKWORK_OEM_DOMAIN: oem.domain,
    SDKWORK_OEM_BINDING_SHA256: oem.digest,
    SDKWORK_DEPLOY_APPLICATION_ID: profile.applicationId,
    VITE_SDKWORK_DEPLOY_APPLICATION_ID: profile.applicationId,
    SDKWORK_ONLINE_DEV_API_ORIGIN: oem.edgeOrigin,
    SDKWORK_ONLINE_DEV_SAME_ORIGIN_FANOUT: transportMode === ONLINE_DEV_TRANSPORT_SAME_ORIGIN ? 'true' : 'false',
    SDKWORK_ONLINE_DEV_OEM_KEY: oem.key,
    SDKWORK_ONLINE_DEV_OEM_DOMAIN: oem.domain,
    SDKWORK_ONLINE_DEV_OEM_BINDING_SHA256: oem.digest,
    SDKWORK_ONLINE_DEV_BRAND_NAME: oem.brandName,
    SDKWORK_DEV_PORT: String(port),
  };
  if (transportMode === ONLINE_DEV_TRANSPORT_SAME_ORIGIN) {
    env.SDKWORK_DEV_API_PROXY_TARGET = oem.edgeOrigin;
  }
  if (surface.id === 'pc') {
    env.VITE_SDKWORK_COMMERCE_PC_APP_API_BASE_URL = `${effectiveBase}/app/v3/api`;
    env.VITE_SDKWORK_COMMERCE_PC_BACKEND_API_BASE_URL = `${effectiveBase}/backend/v3/api`;
  } else if (surface.id === 'h5') {
    env.VITE_SDKWORK_COMMERCE_H5_APP_API_BASE_URL = `${effectiveBase}/app/v3/api`;
    env.VITE_SDKWORK_COMMERCE_H5_BACKEND_API_BASE_URL = `${effectiveBase}/backend/v3/api`;
  }
  return env;
}

function miniProgramOverlay(values) {
  return { ...values };
}

function flutterOverlay(oem) {
  return {
    SDKWORK_ENVIRONMENT: ONLINE_ENVIRONMENT,
    SDKWORK_DEPLOYMENT_PROFILE: ONLINE_DEPLOYMENT_PROFILE,
    SDKWORK_PROFILE_ID: ONLINE_PROFILE_ID,
    SDKWORK_RUNTIME_TARGET: 'flutter-android',
    SDKWORK_COMMERCE_APP_API_BASE_URL: `${oem.edgeOrigin}/app/v3/api`,
    SDKWORK_OEM: oem.key,
    SDKWORK_PRIMARY_DOMAIN: oem.domain,
    SDKWORK_BRAND_NAME: oem.brandName,
  };
}

function resolveViteBin(repoRoot, surface) {
  const candidates = [
    path.join(repoRoot, surface.appRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
    path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    fail(`Vite is not installed for ${surface.appRoot}; run \`pnpm install\` before \`pnpm prod\`.`);
  }
  return found;
}

/**
 * Build the resolved online-dev session. It never starts a process or probes
 * the network. `dryRun` skips credential resolution so the plan is a pure
 * verification artifact.
 */
export function resolveOnlineDevSession({
  options,
  env = process.env,
  profileEnv,
  repoRoot = REPO_ROOT,
  dryRun = false,
}) {
  const declared = resolveDeclaredDevEdges(profileEnv);
  const oemDomain = trim(options['oem-domain'] ?? env.SDKWORK_OEM_DOMAIN);
  const oem = resolveOnlineDevOem({ oemDomain, declared, repoRoot });
  for (const [flag, value] of [
    ['--api-origin', options['api-origin']],
    ['--browser-api-origin', options['browser-api-origin']],
  ]) {
    if (value === undefined || value === null || trim(value) === '') {
      continue;
    }
    const confirmed = normalizeEdgeOrigin(value, flag);
    if (confirmed !== oem.edgeOrigin) {
      fail(
        `${flag} ${confirmed} cannot repoint the session: the selected OEM binding `
        + `(${oem.key}) declares ${oem.edgeOrigin}.`,
      );
    }
  }
  const surfaces = resolveOnlineDevSurfaces(options.architecture);
  if (trim(options['browser-api-origin']) && !surfaces.some((surface) => surface.kind === 'vite')) {
    fail('--browser-api-origin applies only to browser surfaces (pc, h5).');
  }
  const ports = resolveOnlineDevPorts({ surfaces, options, env, profileEnv });
  const transportMode = resolveTransportMode(options);
  const sameOriginFanout = transportMode === ONLINE_DEV_TRANSPORT_SAME_ORIGIN;
  const warnings = [];
  if (options['same-origin-fanout'] && sameOriginFanout) {
    warnings.push(
      '--same-origin-fanout keeps the renderer origin as the API base and fans the API prefixes out '
      + 'through the local dev server. The selected edge and lifecycle identity stay unchanged.',
    );
  }

  const plan = [];
  for (const surface of surfaces) {
    if (surface.kind === 'vite') {
      const port = ports[surface.id];
      const rendererOrigin = `http://127.0.0.1:${port}`;
      const profile = resolveOemBrowserSurfaceProfile({
        oem,
        surface,
        repoRoot,
        verifyToken: !dryRun,
      });
      const envForSurface = browserSurfaceEnv({
        surface,
        port,
        oem,
        profile,
        transportMode,
        rendererOrigin,
      });
      const effectiveBase = sameOriginFanout ? rendererOrigin : oem.edgeOrigin;
      const viteBin = resolveViteBin(repoRoot, surface);
      plan.push({
        surface,
        kind: 'vite',
        appRoot: surface.appRoot,
        port,
        rendererOrigin,
        baseUrl: effectiveBase,
        mode: transportMode,
        surfaceConfigPath: displayPath(repoRoot, profile.filePath),
        applicationId: profile.applicationId,
        tokenSource: 'verified OEM surface config',
        env: envForSurface,
        envKeys: Object.keys(envForSurface).sort(),
        runner: {
          command: process.execPath,
          args: [
            viteBin,
            '--host', '127.0.0.1',
            '--port', String(port),
            '--strictPort',
            '--mode', ONLINE_PROFILE_ID,
          ],
        },
      });
      continue;
    }
    if (surface.kind === 'mini-program') {
      const profile = resolveOemMiniProgramSurfaceProfile({
        oem,
        repoRoot,
        verifyToken: !dryRun,
      });
      const overlayPath = stateFilePath(repoRoot, 'mini-program', `runtime-env.${ONLINE_PROFILE_ID}.json`);
      const generatedModulePath = stateFilePath(repoRoot, 'mini-program', 'runtime-env.generated.ts');
      const envForSurface = {
        SDKWORK_DEPLOYMENT_PROFILE: ONLINE_DEPLOYMENT_PROFILE,
        SDKWORK_ENVIRONMENT: ONLINE_ENVIRONMENT,
        SDKWORK_PROFILE_ID: ONLINE_PROFILE_ID,
        SDKWORK_OEM: oem.key,
        SDKWORK_OEM_DOMAIN: oem.domain,
        SDKWORK_DEPLOY_APPLICATION_ID: profile.applicationId,
        SDKWORK_MALL_MP_RUNTIME_ENV_MODULE: generatedModulePath,
        SDKWORK_ONLINE_DEV_API_ORIGIN: oem.edgeOrigin,
        SDKWORK_ONLINE_DEV_OEM_KEY: oem.key,
        SDKWORK_ONLINE_DEV_OEM_DOMAIN: oem.domain,
        SDKWORK_ONLINE_DEV_OEM_BINDING_SHA256: oem.digest,
        SDKWORK_ONLINE_DEV_BRAND_NAME: oem.brandName,
      };
      plan.push({
        surface,
        kind: 'mini-program',
        appRoot: surface.appRoot,
        surfaceConfigPath: displayPath(repoRoot, profile.filePath),
        applicationId: profile.applicationId,
        tokenSource: 'verified OEM surface config',
        overlayPath: displayPath(repoRoot, overlayPath),
        generatedModulePath: displayPath(repoRoot, generatedModulePath),
        env: envForSurface,
        envKeys: Object.keys(envForSurface).sort(),
        runner: {
          kind: 'wechat-devtools-project',
          description: 'project runtime overlay + build-miniprogram, then open WeChat DevTools',
        },
      });
      continue;
    }
    if (surface.kind === 'flutter') {
      const overlayPath = stateFilePath(repoRoot, 'flutter', `sdkwork.${ONLINE_PROFILE_ID}.json`);
      const envForSurface = {
        SDKWORK_DEPLOYMENT_PROFILE: ONLINE_DEPLOYMENT_PROFILE,
        SDKWORK_ENVIRONMENT: ONLINE_ENVIRONMENT,
        SDKWORK_PROFILE_ID: ONLINE_PROFILE_ID,
        SDKWORK_OEM: oem.key,
        SDKWORK_OEM_DOMAIN: oem.domain,
        SDKWORK_OEM_BINDING_SHA256: oem.digest,
        SDKWORK_ONLINE_DEV_API_ORIGIN: oem.edgeOrigin,
        SDKWORK_ONLINE_DEV_OEM_KEY: oem.key,
        SDKWORK_ONLINE_DEV_OEM_DOMAIN: oem.domain,
        SDKWORK_ONLINE_DEV_OEM_BINDING_SHA256: oem.digest,
        SDKWORK_ONLINE_DEV_BRAND_NAME: oem.brandName,
      };
      plan.push({
        surface,
        kind: 'flutter',
        appRoot: surface.appRoot,
        device: trim(options.device) || trim(env.SDKWORK_MALL_FLUTTER_DEVICE) || null,
        overlayPath: displayPath(repoRoot, overlayPath),
        env: envForSurface,
        envKeys: Object.keys(envForSurface).sort(),
        runner: {
          command: 'flutter',
          args: [
            'run',
            '-d', trim(options.device) || trim(env.SDKWORK_MALL_FLUTTER_DEVICE) || '<device>',
            '--dart-define-from-file', overlayPath,
          ],
        },
      });
    }
  }

  return {
    options,
    oem,
    declared,
    edgeOrigin: oem.edgeOrigin,
    surfaces,
    ports,
    transportMode,
    sameOriginFanout,
    plan,
    warnings,
  };
}

function redactEnvValue(key, value) {
  return SENSITIVE_ENV_PATTERN.test(key) ? '<redacted>' : String(value);
}

/** Format the resolved plan; this text is the verification artifact of the spec. */
export function formatOnlineDevPlan(session) {
  const lines = [];
  lines.push(
    `profile   ${ONLINE_PROFILE_ID} (deploymentProfile=${ONLINE_DEPLOYMENT_PROFILE}, `
    + `environment=${ONLINE_ENVIRONMENT})`,
  );
  lines.push(`oem       ${session.oem.domain} (${session.oem.key}, binding ${session.oem.digest})`);
  lines.push(
    `edge      ${session.edgeOrigin} (selected from the OEM binding, allow-list `
    + `${session.declared.allowed.join(', ')})`,
  );
  lines.push(
    session.sameOriginFanout
      ? `mode      ${session.transportMode} (renderer-origin bases, dev-server proxy to the edge)`
      : `mode      ${session.transportMode} (local document, API calls target the deployed edge)`,
  );
  for (const entry of session.plan) {
    lines.push('');
    lines.push(
      `surface   ${entry.surface.id} (${entry.surface.label}) kind=${entry.kind} appRoot=${entry.appRoot}`,
    );
    if (entry.kind === 'vite') {
      lines.push(`  renderer ${entry.rendererOrigin}`);
      lines.push(`  base     ${entry.baseUrl}`);
      lines.push(`  token    public application access token from ${entry.tokenSource}`);
      lines.push(`  config   ${entry.surfaceConfigPath}`);
      lines.push(`  runner   ${[entry.runner.command, ...entry.runner.args].join(' ')}`);
    } else if (entry.kind === 'mini-program') {
      lines.push(`  runner   ${entry.runner.description}`);
      lines.push(`  overlay  ${entry.overlayPath}`);
      lines.push(`  module   ${entry.generatedModulePath}`);
      lines.push(`  token    public application access token from ${entry.tokenSource}`);
      lines.push(`  config   ${entry.surfaceConfigPath}`);
    } else {
      lines.push(`  runner   ${[entry.runner.command, ...entry.runner.args].join(' ')}`);
      lines.push(`  overlay  ${entry.overlayPath}`);
      lines.push(`  device   ${entry.device ?? '<required at runtime; pass --device <id>>'}`);
    }
    for (const key of entry.envKeys) {
      lines.push(`  env      ${key}=${redactEnvValue(key, entry.env[key])}`);
    }
  }
  return lines;
}

/** Probe `/healthz` of the selected edge; fail closed unless explicitly allowed. */
export async function assertEdgeReachable(edgeOrigin, {
  allowUnreachable = false,
  timeoutMs = HEALTH_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const url = `${edgeOrigin}/healthz`;
  let detail;
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) {
      return { reachable: true, status: response.status };
    }
    detail = `HTTP ${response.status}`;
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
  }
  if (allowUnreachable) {
    return { reachable: false, status: 0, detail, tolerated: true };
  }
  fail(
    `the selected edge ${url} is not reachable (${detail}). \`pnpm prod\` never falls back to a local stack; `
    + 'fix connectivity, or pass --allow-unreachable for offline diagnosis.',
  );
}

/** Probe the cloud-style CORS allowance for one local renderer origin. */
export async function probeCloudStyleCors({
  edgeOrigin,
  rendererOrigin,
  timeoutMs = HEALTH_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const url = `${edgeOrigin}/app/v3/api/iam/app_access_tokens`;
  try {
    const response = await fetchImpl(url, {
      method: 'OPTIONS',
      redirect: 'follow',
      headers: {
        Origin: rendererOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,access-token,content-type',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const allowOrigin = response.headers.get('access-control-allow-origin') ?? '';
    const allowed = allowOrigin === rendererOrigin || allowOrigin === '*';
    return {
      allowed,
      detail: allowed
        ? `HTTP ${response.status}`
        : `HTTP ${response.status} without Access-Control-Allow-Origin for ${rendererOrigin}`,
    };
  } catch (error) {
    return {
      allowed: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Session registry (`pnpm stop` scope)                                       */
/* -------------------------------------------------------------------------- */

function existingAbsoluteDirectory(value) {
  const normalized = trim(value);
  if (!normalized || !path.isAbsolute(normalized)) {
    return null;
  }
  try {
    return fs.statSync(normalized).isDirectory() ? path.resolve(normalized) : null;
  } catch {
    return null;
  }
}

function repositoryRuntimeStateKey(repoRoot) {
  const real = fs.realpathSync.native(path.resolve(repoRoot));
  const canonical = process.platform === 'win32' ? real.toLowerCase() : real;
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

function runtimeBaseDirectory() {
  const runnerTemp = existingAbsoluteDirectory(process.env.RUNNER_TEMP);
  if (runnerTemp) {
    return runnerTemp;
  }
  if (process.platform !== 'win32') {
    const xdgRuntime = existingAbsoluteDirectory(process.env.XDG_RUNTIME_DIR);
    if (xdgRuntime) {
      return xdgRuntime;
    }
  }
  const fallback = existingAbsoluteDirectory(os.tmpdir());
  if (!fallback) {
    fail('an existing absolute OS temporary directory is required for the development session registry.');
  }
  return fallback;
}

/** The shared development-session registry path (`owner: sdkwork-app`). */
export function developmentSessionPath(repoRoot = REPO_ROOT) {
  return path.join(
    runtimeBaseDirectory(),
    'sdkwork',
    'sdkwork-app',
    repositoryRuntimeStateKey(repoRoot),
    'development-session.json',
  );
}

export function readRecordedSession(repoRoot = REPO_ROOT) {
  const sessionPath = developmentSessionPath(repoRoot);
  if (!fs.existsSync(sessionPath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  } catch {
    return null;
  }
}

function writeRecordedSession(repoRoot, session) {
  const sessionPath = developmentSessionPath(repoRoot);
  const directory = path.dirname(sessionPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(sessionPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(
      temporaryPath,
      `${JSON.stringify({ ...session, heartbeatAt: new Date().toISOString() }, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx', mode: 0o600 },
    );
    fs.renameSync(temporaryPath, sessionPath);
  } finally {
    if (fs.existsSync(temporaryPath)) {
      fs.rmSync(temporaryPath, { force: true });
    }
  }
}

function clearRecordedSession(repoRoot = REPO_ROOT) {
  const sessionPath = developmentSessionPath(repoRoot);
  if (fs.existsSync(sessionPath)) {
    fs.rmSync(sessionPath, { force: true });
  }
  try {
    fs.rmdirSync(path.dirname(sessionPath));
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) {
      throw error;
    }
  }
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sessionIsFresh(session) {
  const heartbeatAt = Date.parse(session?.heartbeatAt ?? '');
  return Number.isFinite(heartbeatAt) && Date.now() - heartbeatAt <= SESSION_STALE_MS;
}

/** Fail closed instead of clobbering a live development session registry. */
export function assertNoLiveSession(repoRoot = REPO_ROOT) {
  const session = readRecordedSession(repoRoot);
  if (!session) {
    return;
  }
  if (sessionIsFresh(session) && processIsAlive(session.supervisorPid)) {
    fail(
      `another development session (pid ${session.supervisorPid}) is already recorded for this repository; `
      + 'run `pnpm stop` before starting `pnpm prod`.',
    );
  }
}

function terminatePidTree(pid) {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // The recorded process may already have exited.
  }
}

/** `pnpm prod -- --stop`: reclaim only the session this repository recorded. */
export function stopRecordedSession(repoRoot = REPO_ROOT) {
  const session = readRecordedSession(repoRoot);
  if (!session) {
    console.log('[stop] no recorded online development session for this repository.');
    return 0;
  }
  if (processIsAlive(session.supervisorPid)) {
    terminatePidTree(session.supervisorPid);
  } else if (sessionIsFresh(session)) {
    for (const pid of Array.isArray(session.childPids) ? session.childPids : []) {
      if (processIsAlive(pid)) {
        terminatePidTree(pid);
      }
    }
  }
  clearRecordedSession(repoRoot);
  console.log(
    `[stop] cleared the recorded online development session `
    + `(supervisor ${session.supervisorPid}, edge ${session.edgeOrigin ?? 'unknown'}).`,
  );
  return 0;
}

function terminateChildren(children) {
  for (const child of children) {
    if (Number.isSafeInteger(child.pid)) {
      terminatePidTree(child.pid);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Per-target runners                                                         */
/* -------------------------------------------------------------------------- */

export function findWechatDevtoolsCli({
  env = process.env,
  exists = (candidate) => fs.existsSync(candidate),
  platform = process.platform,
} = {}) {
  const explicit = trim(env[WECHAT_DEVTOOLS_CLI_ENV]);
  if (explicit) {
    if (!exists(explicit)) {
      fail(`${WECHAT_DEVTOOLS_CLI_ENV} points at a missing path: ${explicit}.`);
    }
    return explicit;
  }
  const candidates = platform === 'win32'
    ? [
      path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Tencent', '微信web开发者工具', 'cli.bat'),
      path.join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Tencent', '微信web开发者工具', 'cli.bat'),
      path.join(env.LOCALAPPDATA ?? '', 'Programs', '微信web开发者工具', 'cli.bat'),
      path.join(env.LOCALAPPDATA ?? '', '微信web开发者工具', 'cli.bat'),
    ]
    : platform === 'darwin'
      ? ['/Applications/wechatwebdevtools.app/Contents/MacOS/cli']
      : ['/usr/local/bin/wechat-devtools-cli', '/usr/bin/wechat-devtools-cli'];
  const found = candidates.find((candidate) => candidate && exists(candidate));
  if (!found) {
    fail(
      'WeChat DevTools CLI is required for pnpm prod --architecture mini-program; install WeChat '
      + `DevTools and set ${WECHAT_DEVTOOLS_CLI_ENV} to its cli executable, then reopen the project `
      + 'from the printed instructions.',
    );
  }
  return found;
}

function run(command, args, cwd, env = {}, shell = false) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...env },
    shell,
    windowsHide: true,
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

function runMiniProgramOnlineDev({
  entry,
  session,
  repoRoot = REPO_ROOT,
}) {
  const appDirectory = path.join(repoRoot, entry.appRoot);
  const profile = resolveOemMiniProgramSurfaceProfile({
    oem: session.oem,
    repoRoot,
    verifyToken: true,
  });
  findWechatDevtoolsCli();
  const overlayPath = stateFilePath(repoRoot, 'mini-program', `runtime-env.${ONLINE_PROFILE_ID}.json`);
  fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
  fs.writeFileSync(
    overlayPath,
    `${JSON.stringify(miniProgramOverlay(profile.values), null, 2)}\n`,
    'utf8',
  );
  console.log(`[prod] mini-program runtime env generated: ${displayPath(repoRoot, overlayPath)}`);
  const env = {
    ...entry.env,
    SDKWORK_DEPLOY_APPLICATION_ID: profile.applicationId,
  };
  const generatedModulePath = stateFilePath(repoRoot, 'mini-program', 'runtime-env.generated.ts');
  const runtimeStatus = run(process.execPath, [
    'scripts/build-runtime.mjs',
    '--profile', ONLINE_PROFILE_ID,
    '--runtime-config', overlayPath,
    '--output', generatedModulePath,
  ], appDirectory, env);
  if (runtimeStatus !== 0) {
    return runtimeStatus;
  }
  const buildStatus = run(process.execPath, [
    'scripts/build-miniprogram.mjs',
  ], appDirectory, {
    ...env,
    SDKWORK_MALL_MP_RUNTIME_ENV_MODULE: generatedModulePath,
  });
  if (buildStatus !== 0) {
    return buildStatus;
  }
  console.log([
    `[prod] mini-program project: ${entry.appRoot}`,
    `[prod] generated runtime env: ${entry.overlayPath} (targets ${session.edgeOrigin})`,
    '[prod]   1. Open WeChat DevTools and import/select that project directory.',
    `[prod]   2. Details -> Local settings -> enable "${WECHAT_SKIP_DOMAIN_VERIFICATION}".`,
    '[prod]      This is a workstation setting only: the deployed gateway CORS/domain allow-list is never widened.',
    '[prod]   3. Compile in DevTools; the mini program calls the selected edge directly.',
    '[prod]   4. Generated runtime files are local build output and must not be committed.',
  ].join('\n'));
  return 0;
}

function runFlutterCapture(args, cwd, env) {
  return spawnSync('flutter', args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
}

export function parseFlutterDevices(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? ''));
  } catch {
    fail('flutter devices --machine did not return JSON.');
  }
  if (!Array.isArray(parsed)) {
    fail('flutter devices --machine must return a JSON array.');
  }
  return parsed
    .filter((device) => device !== null && typeof device === 'object' && typeof device.id === 'string')
    .map((device) => ({
      id: device.id,
      name: typeof device.name === 'string' ? device.name : device.id,
      targetPlatform: typeof device.targetPlatform === 'string' ? device.targetPlatform : '',
      isSupported: device.isSupported !== false,
    }));
}

export function selectFlutterDevice(devices, requested) {
  const available = Array.isArray(devices) ? devices.filter((device) => device.isSupported !== false) : [];
  const wanted = trim(requested);
  if (wanted) {
    const match = available.find((device) => device.id === wanted || device.name === wanted);
    if (!match) {
      fail(
        `--device ${wanted} is not available to flutter run; available devices: `
        + `${available.map((device) => `${device.id} (${device.name})`).join(', ') || '<none>'}.`,
      );
    }
    return match;
  }
  if (available.length === 0) {
    fail(
      'flutter run has no available device; connect a device or start an emulator, '
      + 'then pass --device <id> (run "flutter devices" to list them).',
    );
  }
  if (available.length > 1) {
    fail(
      'flutter run needs an explicit --device when more than one device is available: '
      + `${available.map((device) => `${device.id} (${device.name})`).join(', ')}.`,
    );
  }
  return available[0];
}

function preflightFlutter(entry, repoRoot, runtimeEnv) {
  const appDirectory = path.join(repoRoot, entry.appRoot);
  const version = runFlutterCapture(['--version'], appDirectory, { ...process.env, ...runtimeEnv });
  if (version.error || (version.status ?? 1) !== 0) {
    fail(
      'flutter is not available on PATH; install the Flutter SDK and re-run '
      + 'pnpm prod --architecture flutter, or use --dry-run to inspect the plan. '
      + `${version.error?.message ?? String(version.stderr ?? '').trim()}`,
    );
  }
  const devicesResult = runFlutterCapture(['devices', '--machine'], appDirectory, {
    ...process.env,
    ...runtimeEnv,
  });
  if (devicesResult.error || (devicesResult.status ?? 1) !== 0) {
    fail(
      `flutter devices --machine failed: `
      + `${devicesResult.error?.message ?? String(devicesResult.stderr ?? '').trim()}`,
    );
  }
  return selectFlutterDevice(parseFlutterDevices(devicesResult.stdout), entry.device);
}

function runFlutterOnlineDev({
  entry,
  session,
  repoRoot = REPO_ROOT,
  deviceId,
}) {
  const overlayPath = stateFilePath(repoRoot, 'flutter', `sdkwork.${ONLINE_PROFILE_ID}.json`);
  fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
  fs.writeFileSync(overlayPath, `${JSON.stringify(flutterOverlay(session.oem), null, 2)}\n`, 'utf8');
  const appDirectory = path.join(repoRoot, entry.appRoot);
  const child = spawn('flutter', [
    'run',
    '-d', deviceId,
    '--dart-define-from-file', overlayPath,
  ], {
    cwd: appDirectory,
    stdio: 'inherit',
    env: { ...process.env, ...entry.env },
    detached: process.platform !== 'win32',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  child.on('error', (error) => console.error(`[${entry.surface.id}] flutter run failed: ${error.message}`));
  return child;
}

function startViteSurface(entry, session, repoRoot = REPO_ROOT) {
  const child = spawn(entry.runner.command, entry.runner.args, {
    cwd: path.join(repoRoot, entry.appRoot),
    env: { ...process.env, ...entry.env },
    stdio: 'inherit',
    windowsHide: true,
    shell: false,
  });
  child.on('error', (error) => console.error(`[${entry.surface.id}] failed to start: ${error.message}`));
  return child;
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

export function parseProdArgs(argv) {
  const args = argv.filter((token) => token !== '--');
  const { values } = parseArgs({
    args,
    options: {
      architecture: { type: 'string' },
      'api-origin': { type: 'string' },
      'browser-api-origin': { type: 'string' },
      'same-origin-fanout': { type: 'boolean', default: false },
      'cloud-edge-base': { type: 'boolean', default: false },
      port: { type: 'string' },
      device: { type: 'string' },
      'deployment-profile': { type: 'string', default: ONLINE_DEPLOYMENT_PROFILE },
      environment: { type: 'string', default: ONLINE_ENVIRONMENT },
      'oem-domain': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'allow-unreachable': { type: 'boolean', default: false },
      stop: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });
  if (values.help || values.stop) {
    return values;
  }
  if (values['deployment-profile'] !== ONLINE_DEPLOYMENT_PROFILE) {
    fail(
      `prod is pinned to deployment profile ${ONLINE_DEPLOYMENT_PROFILE}; `
      + 'use `pnpm dev` or `pnpm dev:cloud` for other profiles.',
    );
  }
  if (values.environment !== ONLINE_ENVIRONMENT) {
    fail(
      `prod is pinned to environment ${ONLINE_ENVIRONMENT}; `
      + 'use `pnpm dev` or `pnpm dev:cloud` for other lifecycles.',
    );
  }
  const options = {
    architecture: values.architecture,
    'api-origin': values['api-origin'],
    'browser-api-origin': values['browser-api-origin'],
    'same-origin-fanout': values['same-origin-fanout'],
    'cloud-edge-base': values['cloud-edge-base'],
    device: values.device,
    'oem-domain': values['oem-domain'],
    'dry-run': values['dry-run'],
    'allow-unreachable': values['allow-unreachable'],
  };
  if (values.port !== undefined) {
    options.port = parseDevPort(values.port, '--port');
  }
  return options;
}

function printHelp() {
  console.log([
    'Usage: node scripts/sdkwork-command.mjs <dev|stop|build|test|check|verify|clean|typecheck> [options]',
    '',
    'Usage: pnpm prod -- [options]',
    '',
    'Runs local, live-reloading mall clients against the already deployed cloud.production environment.',
    'The lifecycle is pinned to cloud.production; an explicit OEM domain selects the deployed edge.',
    '',
    'Options:',
    '  --oem-domain <domain>        OEM domain (or set SDKWORK_OEM_DOMAIN); required',
    '  --architecture <id>          pc, h5, mini-program, flutter, all, browser, or a comma-separated list',
    '                               (default pc)',
    '  --api-origin <https origin>  confirm the selected OEM production edge',
    '  --browser-api-origin <...>   confirm the selected OEM production edge (browser only)',
    '  --same-origin-fanout         explicit fallback: renderer-origin bases + Vite proxy',
    '  --cloud-edge-base            cloud style direct calls (default; the edge must allow the renderer origin)',
    '  --port <port>                one browser surface only',
    '  --device <id>                flutter run device',
    '  --dry-run                    print the resolved plan and start nothing',
    '  --allow-unreachable          offline diagnosis; still warns',
    '  --deployment-profile cloud   fixed (must be cloud)',
    '  --environment production     fixed (must be production)',
    '  --stop                       stop the recorded session (same as pnpm stop)',
  ].join('\n'));
}

function argumentValue(args, name, fallback = '') {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === name) {
      return trim(args[index + 1]) || fallback;
    }
    if (token.startsWith(`${name}=`)) {
      return trim(token.slice(name.length + 1)) || fallback;
    }
  }
  return fallback;
}

function stripOptions(args, names) {
  const excluded = new Set(names);
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    const inlineName = token.startsWith('--') ? token.split('=', 1)[0] : '';
    if (excluded.has(token)) {
      if (args[index + 1] !== undefined && !args[index + 1].startsWith('--')) {
        index += 1;
      }
      continue;
    }
    if (inlineName && excluded.has(inlineName)) {
      continue;
    }
    result.push(token);
  }
  return result;
}

function runSdkworkApp(command, args) {
  const pnpmExecPath = process.env.npm_execpath;
  if (pnpmExecPath && /\.(?:cjs|mjs|js)$/iu.test(pnpmExecPath)) {
    return run(
      process.execPath,
      [pnpmExecPath, 'exec', 'sdkwork-app', command, ...args],
      REPO_ROOT,
    );
  }
  const pnpmCommand = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return run(
    pnpmCommand,
    ['exec', 'sdkwork-app', command, ...args],
    REPO_ROOT,
    {},
    process.platform === 'win32',
  );
}

function runRootTypecheck() {
  const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(tscBin)) {
    return run(process.execPath, [tscBin, '--noEmit'], REPO_ROOT);
  }
  return runSdkworkApp('typecheck', []);
}

async function main(argv) {
  const rawArgs = argv.filter((token) => token !== '--');
  if (rawArgs.includes('--stop')) {
    return stopRecordedSession();
  }
  const options = parseProdArgs(argv);
  if (options.help) {
    printHelp();
    return 0;
  }
  const profileEnv = readOnlineProfileEnv();
  const dryRun = options['dry-run'] === true;
  const session = resolveOnlineDevSession({
    options,
    env: process.env,
    profileEnv,
    repoRoot: REPO_ROOT,
    dryRun,
  });
  for (const warning of session.warnings) {
    console.warn(`[prod] warning: ${warning}`);
  }
  const lines = formatOnlineDevPlan(session);
  if (dryRun) {
    console.log('[prod] dry-run: the resolved plan below is the verification artifact; nothing was started.');
    console.log(lines.map((line) => (line ? `[prod] ${line}` : '')).join('\n'));
    return 0;
  }

  assertNoLiveSession();
  const reachability = await assertEdgeReachable(session.edgeOrigin, {
    allowUnreachable: options['allow-unreachable'] === true,
  });
  if (reachability.tolerated) {
    console.warn(
      `[prod] warning: ${session.edgeOrigin}/healthz is unreachable (${reachability.detail}); `
      + 'continuing because --allow-unreachable was passed.',
    );
  }

  const browserEntries = session.plan.filter((entry) => entry.kind === 'vite');
  const miniEntry = session.plan.find((entry) => entry.kind === 'mini-program');
  const flutterEntry = session.plan.find((entry) => entry.kind === 'flutter');
  const browserProfiles = new Map();
  for (const entry of browserEntries) {
    browserProfiles.set(
      entry.surface.id,
      resolveOemBrowserSurfaceProfile({
        oem: session.oem,
        surface: entry.surface,
        repoRoot: REPO_ROOT,
        verifyToken: true,
      }),
    );
  }
  if (miniEntry) {
    findWechatDevtoolsCli();
  }
  let flutterDeviceId = '';
  if (flutterEntry) {
    flutterDeviceId = preflightFlutter(flutterEntry, REPO_ROOT, flutterEntry.env).id;
    console.log(`[prod] flutter device: ${flutterDeviceId}; edge ${session.edgeOrigin}`);
  }
  if (!session.sameOriginFanout) {
    for (const entry of browserEntries) {
      const result = await probeCloudStyleCors({
        edgeOrigin: session.edgeOrigin,
        rendererOrigin: entry.rendererOrigin,
      });
      if (!result.allowed) {
        console.warn(
          `[prod] warning: ${session.edgeOrigin} does not answer a CORS preflight for ${entry.rendererOrigin} `
          + `(${result.detail}). Cloud-style debugging needs the deployed environment to allow this workstation `
          + 'origin; pass --same-origin-fanout when it cannot. This session never widens the deployed policy.',
        );
      }
    }
  }

  console.log(
    `[prod] ${ONLINE_PROFILE_ID} against ${session.edgeOrigin} `
    + '(development surface, not release evidence)',
  );
  for (const line of lines) {
    console.log(`[prod] ${line}`);
  }

  const children = [];
  const records = [];
  let shuttingDown = false;
  let heartbeat = null;

  const shutdown = (code) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (heartbeat) {
      clearInterval(heartbeat);
    }
    terminateChildren(children);
    clearRecordedSession();
    process.exit(code);
  };

  try {
    if (miniEntry) {
      const status = runMiniProgramOnlineDev({ entry: miniEntry, session, repoRoot: REPO_ROOT });
      if (status !== 0) {
        shutdown(status);
        return status;
      }
    }
    for (const entry of browserEntries) {
      const profile = browserProfiles.get(entry.surface.id);
      const child = startViteSurface({
        ...entry,
        env: {
          ...entry.env,
          SDKWORK_ONLINE_DEV_ACCESS_TOKEN: profile.accessToken,
          SDKWORK_ACCESS_TOKEN: profile.accessToken,
          SDKWORK_DEPLOY_APPLICATION_ID: profile.applicationId,
          VITE_SDKWORK_DEPLOY_APPLICATION_ID: profile.applicationId,
        },
      }, session);
      children.push(child);
      records.push({
        pid: child.pid,
        name: `sdkwork-mall-${entry.surface.id}`,
        surface: entry.surface.id,
        port: entry.port,
        runner: 'vite',
      });
      child.on('exit', (code, signal) => {
        if (shuttingDown) {
          return;
        }
        console.log(`[prod] ${entry.surface.id} exited (${signal ?? code}).`);
        shutdown((code ?? 1) === 0 ? 0 : (code ?? 1));
      });
    }
    if (flutterEntry) {
      const child = runFlutterOnlineDev({
        entry: flutterEntry,
        session,
        repoRoot: REPO_ROOT,
        deviceId: flutterDeviceId,
      });
      children.push(child);
      records.push({
        pid: child.pid,
        name: 'sdkwork-mall-flutter-mobile',
        surface: 'flutter',
        device: flutterDeviceId,
        runner: 'flutter-run',
      });
      child.on('exit', (code, signal) => {
        if (shuttingDown) {
          return;
        }
        console.log(`[prod] flutter exited (${signal ?? code}).`);
        shutdown((code ?? 1) === 0 ? 0 : (code ?? 1));
      });
    }
  } catch (error) {
    console.error(`[prod] ${error instanceof Error ? error.message : String(error)}`);
    shutdown(1);
    return 1;
  }

  if (children.length === 0) {
    console.log('[prod] no long-running client process is needed for the selected surface(s).');
    return 0;
  }

  const sessionRecord = () => ({
    schemaVersion: 1,
    owner: 'sdkwork-mall-prod',
    repoRoot: REPO_ROOT,
    supervisorPid: process.pid,
    childPids: children.map((child) => child.pid).filter((pid) => Number.isSafeInteger(pid)),
    profileId: ONLINE_PROFILE_ID,
    oem: session.oem.key,
    oemDomain: session.oem.domain,
    edgeOrigin: session.edgeOrigin,
    surfaces: session.plan.map((entry) => entry.surface.id),
    mode: session.transportMode,
    ownedBindings: [],
  });
  writeRecordedSession(REPO_ROOT, sessionRecord());
  heartbeat = setInterval(() => {
    try {
      writeRecordedSession(REPO_ROOT, sessionRecord());
    } catch {
      // The registry heartbeat must never take the session down.
    }
  }, SESSION_HEARTBEAT_MS);
  heartbeat.unref();
  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));

  if (session.sameOriginFanout) {
    console.log('[prod] browser transport: same-origin dev-server fan-out (API prefixes proxy to the edge)');
  } else {
    console.log('[prod] browser transport: cloud-edge-base (browser calls the deployed edge directly)');
  }
  return null;
}

function splitCommand(argv) {
  const args = argv.filter((token) => token !== '--');
  const commands = new Set(['dev', 'prod', 'stop', 'build', 'test', 'check', 'verify', 'clean', 'typecheck', 'help']);
  if (args.length > 0 && commands.has(args[0])) {
    const command = args.shift();
    return { command: command === 'prod' ? 'dev' : command, args };
  }
  return { command: 'dev', args };
}

async function cli(argv) {
  const { command, args } = splitCommand(argv);
  if (command === 'dev') {
    if (args.includes('--help') || args.includes('-h')) {
      printHelp();
      return 0;
    }
    const deploymentProfile = argumentValue(args, '--deployment-profile', 'standalone');
    const environment = argumentValue(args, '--environment', 'development');
    if (deploymentProfile === 'cloud' && environment === 'production') {
      return main(args);
    }
    const forwarded = stripOptions(args, ['--architecture', '--database']);
    return runSdkworkApp('dev', forwarded);
  }
  if (command === 'stop') {
    stopRecordedSession();
    return runSdkworkApp('stop', []);
  }
  if (['build', 'test', 'check', 'verify', 'clean'].includes(command)) {
    const forwarded = stripOptions(args, ['--architecture', '--runtime-target', '--database']);
    return runSdkworkApp(command, forwarded);
  }
  if (command === 'typecheck') {
    return runRootTypecheck();
  }
  printHelp();
  return 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = path.resolve(fileURLToPath(import.meta.url));
const invoked = process.platform === 'win32'
  ? invokedPath.toLowerCase() === modulePath.toLowerCase()
  : invokedPath === modulePath;

if (invoked) {
  try {
    const code = await cli(process.argv.slice(2));
    if (code !== null) {
      process.exitCode = code;
    }
  } catch (error) {
    console.error(`[sdkwork-command] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
