import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { decodeApplicationAccessToken } from "../../../sdkwork-specs/tools/app-access-token.mjs";
import {
  EDGE_ORIGIN_ENV,
  EDGE_ORIGIN_LIST_ENV,
  ONLINE_DEV_SURFACES,
  ONLINE_DEV_SURFACE_IDS,
  ONLINE_DEV_TRANSPORT_CLOUD_EDGE,
  ONLINE_DEV_TRANSPORT_SAME_ORIGIN,
  assertEdgeReachable,
  formatOnlineDevPlan,
  normalizeEdgeOrigin,
  parseFlutterDevices,
  parseProdArgs,
  probeCloudStyleCors,
  readOnlineProfileEnv,
  resolveDeclaredDevEdges,
  resolveOemBrowserSurfaceProfile,
  resolveOemMiniProgramSurfaceProfile,
  resolveOnlineDevOem,
  resolveOnlineDevSession,
  resolveOnlineDevSurfaces,
  selectFlutterDevice,
} from "../../scripts/sdkwork-command.mjs";
import { projectOnlineDevRuntimeEnvDocument } from "../../scripts/lib/online-dev-runtime-env.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const profileEnv = readOnlineProfileEnv(ROOT);
const declared = resolveDeclaredDevEdges(profileEnv);

function baseOptions(overrides = {}) {
  return {
    architecture: "pc",
    "oem-domain": "birdcoder.com",
    "same-origin-fanout": false,
    "cloud-edge-base": false,
    ...overrides,
  };
}

test("prod declares every shipped mall runtime target", () => {
  assert.deepEqual(ONLINE_DEV_SURFACE_IDS, ["pc", "h5", "mini-program", "flutter"]);
  for (const id of ONLINE_DEV_SURFACE_IDS) {
    assert.ok(fs.existsSync(path.join(ROOT, ONLINE_DEV_SURFACES[id].appRoot, "package.json"))
      || id === "flutter", id);
  }
  assert.deepEqual(
    resolveOnlineDevSurfaces("all").map((surface) => surface.id),
    ["pc", "h5", "mini-program", "flutter"],
  );
  assert.deepEqual(resolveOnlineDevSurfaces("browser").map((surface) => surface.id), ["pc", "h5"]);
  assert.deepEqual(resolveOnlineDevSurfaces(undefined).map((surface) => surface.id), ["pc"]);
  assert.throws(() => resolveOnlineDevSurfaces("nope"), /--architecture must be one of/u);
});

test("cloud.production declares domain-only HTTPS edges and includes both OEM production edges", () => {
  assert.equal(declared.primary, "https://api.birdcoder.com");
  assert.deepEqual(declared.allowed, [
    "https://api.birdcoder.com",
    "https://api.aidaxuesheng.com",
  ]);
  assert.equal(profileEnv[EDGE_ORIGIN_ENV], "https://api.birdcoder.com");
  assert.match(profileEnv[EDGE_ORIGIN_LIST_ENV], /api\.aidaxuesheng\.com/u);
  assert.equal(profileEnv.SDKWORK_MALL_PC_INTERNAL_DEV_PORT, "5175");
  assert.equal(profileEnv.SDKWORK_MALL_H5_INTERNAL_DEV_PORT, "5176");
  assert.equal(profileEnv.SDKWORK_MALL_WEB_DEV_INGRESS_BIND, "127.0.0.1:5175");
  assert.equal(profileEnv.SDKWORK_MALL_H5_WEB_DEV_INGRESS_BIND, "127.0.0.1:5176");
  assert.throws(() => resolveDeclaredDevEdges({}), /must declare SDKWORK_MALL_WEB_DEV_API_PROXY_TARGET/u);
  assert.throws(
    () => resolveDeclaredDevEdges({
      [EDGE_ORIGIN_ENV]: "https://api.birdcoder.com",
      [EDGE_ORIGIN_LIST_ENV]: "https://api.aidaxuesheng.com",
    }),
    /must be part of SDKWORK_MALL_WEB_DEV_API_PROXY_TARGETS/u,
  );
});

test("edge origins reject loopback, IPs, ports, paths, credentials and plain HTTP", () => {
  assert.equal(normalizeEdgeOrigin(" https://api.birdcoder.com/ "), "https://api.birdcoder.com");
  for (const value of [
    "api.birdcoder.com",
    "http://api.birdcoder.com",
    "https://api.birdcoder.com/path",
    "https://api.birdcoder.com?probe=true",
    "https://api.birdcoder.com#fragment",
    "https://api.birdcoder.com:443",
    "https://api.birdcoder.com:8443",
    "https://user:secret@api.birdcoder.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://[::1]",
    "https://203.0.113.10",
  ]) {
    assert.throws(() => normalizeEdgeOrigin(value), /HTTPS origin|HTTPS,|loopback|port or credentials|without path/u, value);
  }
});

test("OEM selection comes from the explicit domain and its binding edge is allow-listed", () => {
  const birdcoder = resolveOnlineDevOem({
    oemDomain: "birdcoder.com",
    declared,
    repoRoot: ROOT,
  });
  assert.equal(birdcoder.key, "birdcoder");
  assert.equal(birdcoder.domain, "birdcoder.com");
  assert.equal(birdcoder.edgeOrigin, "https://api.birdcoder.com");
  assert.equal(birdcoder.brandName, "BirdCoder");

  const aidaxuesheng = resolveOnlineDevOem({
    oemDomain: "aidaxuesheng.com",
    declared,
    repoRoot: ROOT,
  });
  assert.equal(aidaxuesheng.key, "aidaxuesheng");
  assert.equal(aidaxuesheng.edgeOrigin, "https://api.aidaxuesheng.com");

  assert.throws(
    () => resolveOnlineDevOem({ oemDomain: "", declared, repoRoot: ROOT }),
    /an OEM domain is required/u,
  );
  assert.throws(
    () => resolveOnlineDevOem({ oemDomain: "unknown.example", declared, repoRoot: ROOT }),
    /does not resolve to a declared binding|no OEM binding|not declared by any binding/u,
  );
});

test("verified OEM surface configs carry the matching application anchor and token", () => {
  const oem = resolveOnlineDevOem({ oemDomain: "birdcoder.com", declared, repoRoot: ROOT });
  for (const id of ["pc", "h5"]) {
    const profile = resolveOemBrowserSurfaceProfile({
      oem,
      surface: ONLINE_DEV_SURFACES[id],
      repoRoot: ROOT,
      verifyToken: true,
    });
    assert.equal(profile.applicationId, oem.binding.surfaces[ONLINE_DEV_SURFACES[id].surfaceId].deployApplicationId);
    assert.equal(decodeApplicationAccessToken(profile.accessToken).payload.app_id, profile.applicationId);
    assert.equal(profile.browserEnv.VITE_SDKWORK_OEM, "birdcoder");
    assert.equal(profile.browserEnv.VITE_SDKWORK_MALL_PLATFORM_API_GATEWAY_HTTP_URL, oem.edgeOrigin);
  }
  const mini = resolveOemMiniProgramSurfaceProfile({ oem, repoRoot: ROOT, verifyToken: true });
  assert.equal(decodeApplicationAccessToken(mini.accessToken).payload.app_id, mini.applicationId);
  assert.equal(mini.values.SDKWORK_OEM, "birdcoder");
  assert.equal(mini.values.SDKWORK_MALL_MINI_PROGRAM_PLATFORM_API_GATEWAY_HTTP_URL, oem.edgeOrigin);
});

test("dry-run plan pins the profile, OEM edge, all targets and injected keys without starting anything", () => {
  const session = resolveOnlineDevSession({
    options: baseOptions({ architecture: "all" }),
    profileEnv,
    repoRoot: ROOT,
    dryRun: true,
  });
  assert.equal(session.transportMode, ONLINE_DEV_TRANSPORT_CLOUD_EDGE);
  assert.equal(session.edgeOrigin, "https://api.birdcoder.com");
  assert.deepEqual(session.plan.map((entry) => entry.surface.id), ["pc", "h5", "mini-program", "flutter"]);
  const pc = session.plan.find((entry) => entry.surface.id === "pc");
  assert.equal(pc.baseUrl, "https://api.birdcoder.com");
  assert.equal(pc.env.SDKWORK_ONLINE_DEV_API_ORIGIN, "https://api.birdcoder.com");
  assert.equal(pc.env.SDKWORK_ONLINE_DEV_SAME_ORIGIN_FANOUT, "false");
  assert.equal(pc.env.SDKWORK_DEV_API_PROXY_TARGET, undefined);
  assert.equal(pc.env.VITE_SDKWORK_OEM, "birdcoder");
  assert.equal(pc.env.VITE_SDKWORK_BRAND_NAME, "BirdCoder");
  assert.equal(pc.env.SDKWORK_ONLINE_DEV_ACCESS_TOKEN, undefined);
  assert.equal(session.plan.find((entry) => entry.surface.id === "h5").baseUrl, "https://api.birdcoder.com");
  assert.equal(session.plan.find((entry) => entry.surface.id === "mini-program").overlayPath,
    ".sdkwork/tmp/online-dev/mini-program/runtime-env.cloud.production.json");
  assert.equal(session.plan.find((entry) => entry.surface.id === "flutter").overlayPath,
    ".sdkwork/tmp/online-dev/flutter/sdkwork.cloud.production.json");
  const lines = formatOnlineDevPlan(session).join("\n");
  for (const token of ["cloud.production", "https://api.birdcoder.com", "pc", "h5", "mini-program", "flutter"]) {
    assert.ok(lines.includes(token), token);
  }
  assert.ok(!lines.includes("eyJ"));
});

test("cloud-edge-base is the default direct base; same-origin fanout pins the renderer origin", () => {
  const direct = resolveOnlineDevSession({
    options: baseOptions({ architecture: "pc" }),
    profileEnv,
    repoRoot: ROOT,
    dryRun: true,
  });
  assert.equal(direct.transportMode, ONLINE_DEV_TRANSPORT_CLOUD_EDGE);
  const directPc = direct.plan[0];
  assert.equal(directPc.baseUrl, "https://api.birdcoder.com");
  assert.equal(directPc.env.SDKWORK_ONLINE_DEV_SAME_ORIGIN_FANOUT, "false");
  assert.equal(directPc.env.SDKWORK_DEV_API_PROXY_TARGET, undefined);
  assert.equal(directPc.env.VITE_SDKWORK_COMMERCE_PC_APP_API_BASE_URL, "https://api.birdcoder.com/app/v3/api");

  const fanout = resolveOnlineDevSession({
    options: baseOptions({ architecture: "pc", "same-origin-fanout": true }),
    profileEnv,
    repoRoot: ROOT,
    dryRun: true,
  });
  assert.equal(fanout.transportMode, ONLINE_DEV_TRANSPORT_SAME_ORIGIN);
  assert.equal(fanout.plan[0].baseUrl, "http://127.0.0.1:5175");
  assert.equal(fanout.plan[0].env.SDKWORK_DEV_API_PROXY_TARGET, "https://api.birdcoder.com");
  assert.equal(fanout.plan[0].env.VITE_SDKWORK_COMMERCE_PC_APP_API_BASE_URL, "http://127.0.0.1:5175/app/v3/api");
  assert.ok(fanout.warnings.some((warning) => /--same-origin-fanout keeps the renderer origin/u.test(warning)));
});

test("fail-closed branches reject mismatched origins, multi-surface ports and conflicting transports", () => {
  assert.throws(
    () => resolveOnlineDevSession({
      options: baseOptions({ "api-origin": "https://api.aidaxuesheng.com" }),
      profileEnv,
      repoRoot: ROOT,
      dryRun: true,
    }),
    /cannot repoint the session/u,
  );
  assert.doesNotThrow(() => resolveOnlineDevSession({
    options: baseOptions({ "api-origin": "https://api.birdcoder.com/" }),
    profileEnv,
    repoRoot: ROOT,
    dryRun: true,
  }));
  assert.throws(
    () => resolveOnlineDevSession({
      options: baseOptions({ architecture: "pc,h5", port: 6000 }),
      profileEnv,
      repoRoot: ROOT,
      dryRun: true,
    }),
    /--port applies to one browser surface/u,
  );
  assert.throws(
    () => resolveOnlineDevSession({
      options: baseOptions({ architecture: "flutter", port: 6000 }),
      profileEnv,
      repoRoot: ROOT,
      dryRun: true,
    }),
    /--port applies only to browser surfaces/u,
  );
  assert.throws(
    () => resolveOnlineDevSession({
      options: baseOptions({ 'same-origin-fanout': true, 'cloud-edge-base': true }),
      profileEnv,
      repoRoot: ROOT,
      dryRun: true,
    }),
    /mutually exclusive/u,
  );
  assert.throws(
    () => resolveOnlineDevSession({
      options: baseOptions({ architecture: "flutter", "browser-api-origin": "https://api.birdcoder.com" }),
      profileEnv,
      repoRoot: ROOT,
      dryRun: true,
    }),
    /--browser-api-origin applies only to browser surfaces/u,
  );
  assert.throws(() => parseProdArgs(["--deployment-profile", "standalone"]), /pinned to deployment profile cloud/u);
  assert.throws(() => parseProdArgs(["--environment", "development"]), /pinned to environment production/u);
  assert.equal(parseProdArgs(["--oem-domain", "birdcoder.com", "--port", "6000"]).port, 6000);
});

test("runtime-env projection pins SDK bases and identity without mutating the committed document", () => {
  const source = {
    appApiBaseUrl: "https://api.sdkwork.com;https://api.birdcoder.com",
    backendApiBaseUrl: "https://api.sdkwork.com",
    browserOriginMode: "cross-origin",
  };
  const direct = projectOnlineDevRuntimeEnvDocument(source, {
    edgeOrigin: "https://api.birdcoder.com",
    identity: { SDKWORK_OEM: "birdcoder" },
  });
  assert.equal(direct.appApiBaseUrl, "https://api.birdcoder.com");
  assert.equal(direct.backendApiBaseUrl, "https://api.birdcoder.com");
  assert.equal(direct.SDKWORK_ONLINE_DEV_API_BASE_URL, "https://api.birdcoder.com");
  assert.equal(direct.browserOriginMode, "cross-origin");
  assert.equal(direct.SDKWORK_OEM, "birdcoder");
  assert.notEqual(source.appApiBaseUrl, direct.appApiBaseUrl);

  const fanout = projectOnlineDevRuntimeEnvDocument(source, {
    edgeOrigin: "https://api.birdcoder.com",
    sameOriginFanout: true,
    rendererOrigin: "http://127.0.0.1:5175",
  });
  assert.equal(fanout.appApiBaseUrl, "http://127.0.0.1:5175");
  assert.equal(fanout.sdkBaseUrl, "http://127.0.0.1:5175");
  assert.equal(fanout.SDKWORK_ONLINE_DEV_API_BASE_URL, "http://127.0.0.1:5175");
  assert.equal(fanout.browserOriginMode, "same-origin");
  assert.deepEqual(fanout.cloudApiBaseUrls, ["http://127.0.0.1:5175"]);
  assert.throws(
    () => projectOnlineDevRuntimeEnvDocument(source, { edgeOrigin: "http://api.birdcoder.com" }),
    /domain-only HTTPS origin/u,
  );
});

test("reachability and CORS probes fail closed or report missing allowance", async () => {
  await assert.rejects(
    () => assertEdgeReachable("https://api.birdcoder.com", {
      fetchImpl: async () => { throw new Error("offline"); },
    }),
    /never falls back to a local stack/u,
  );
  const tolerated = await assertEdgeReachable("https://api.birdcoder.com", {
    allowUnreachable: true,
    fetchImpl: async () => { throw new Error("offline"); },
  });
  assert.equal(tolerated.reachable, false);
  assert.equal(tolerated.tolerated, true);
  const ok = await assertEdgeReachable("https://api.birdcoder.com", {
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.deepEqual(ok, { reachable: true, status: 200 });

  const allowed = await probeCloudStyleCors({
    edgeOrigin: "https://api.birdcoder.com",
    rendererOrigin: "http://127.0.0.1:5175",
    fetchImpl: async () => ({
      status: 204,
      headers: new Headers({ "access-control-allow-origin": "http://127.0.0.1:5175" }),
    }),
  });
  assert.equal(allowed.allowed, true);
  const missing = await probeCloudStyleCors({
    edgeOrigin: "https://api.birdcoder.com",
    rendererOrigin: "http://127.0.0.1:5175",
    fetchImpl: async () => ({ status: 200, headers: new Headers() }),
  });
  assert.equal(missing.allowed, false);
  assert.match(missing.detail, /without Access-Control-Allow-Origin/u);
});

test("Flutter device selection fails closed on missing or ambiguous devices", () => {
  const devices = parseFlutterDevices(JSON.stringify([
    { id: "emulator-1", name: "Pixel", targetPlatform: "android-arm64", isSupported: true },
    { id: "chrome", name: "Chrome", targetPlatform: "web", isSupported: false },
  ]));
  assert.deepEqual(devices.map((device) => device.id), ["emulator-1", "chrome"]);
  assert.equal(selectFlutterDevice(devices, undefined).id, "emulator-1");
  assert.equal(selectFlutterDevice(devices, "Pixel").id, "emulator-1");
  assert.throws(() => selectFlutterDevice(devices, "missing"), /not available to flutter run/u);
  assert.throws(
    () => selectFlutterDevice([
      { id: "a", name: "A", isSupported: true },
      { id: "b", name: "B", isSupported: true },
    ], undefined),
    /needs an explicit --device/u,
  );
  assert.throws(() => selectFlutterDevice([], undefined), /has no available device/u);
});
