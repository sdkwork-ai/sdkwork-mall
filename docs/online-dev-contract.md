# Online-development contract (`pnpm prod`)

Authority: [APP_ONLINE_DEV_SPEC.md](../../sdkwork-specs/APP_ONLINE_DEV_SPEC.md),
[PNPM_SCRIPT_SPEC.md](../../sdkwork-specs/PNPM_SCRIPT_SPEC.md) §3.1,
[OEM_DEPLOYMENT_SPEC.md](../../sdkwork-specs/OEM_DEPLOYMENT_SPEC.md) and
[OEM_SURFACE_CONFIG_SPEC.md](../../sdkwork-specs/OEM_SURFACE_CONFIG_SPEC.md).
The launcher is [`scripts/sdkwork-command.mjs`](../scripts/sdkwork-command.mjs).

`pnpm prod` is a **development surface**, not a release, deploy, or packaging
step. It runs local, live-reloading mall clients against the already deployed
`cloud.production` environment selected by an explicit OEM domain. It starts no
local API gateway, worker, database, migration, or seed process and never builds
or deploys a release artifact.

## Command

```bash
pnpm prod -- --oem-domain birdcoder.com
pnpm prod -- --oem-domain birdcoder.com --dry-run
pnpm prod -- --oem-domain birdcoder.com --architecture all --dry-run
pnpm prod -- --oem-domain birdcoder.com --architecture pc,h5
pnpm prod -- --oem-domain birdcoder.com --same-origin-fanout
pnpm stop
```

PowerShell:

```powershell
pnpm prod -- --oem-domain birdcoder.com
$env:SDKWORK_OEM_DOMAIN = 'birdcoder.com'
pnpm prod -- --dry-run
pnpm stop
```

The lifecycle is pinned: `deploymentProfile = cloud`,
`environment = production`, profile `cloud.production`. `--deployment-profile`
and `--environment` exist only to restate that and fail closed otherwise.

The OEM domain is explicit: `--oem-domain <domain>` or `SDKWORK_OEM_DOMAIN`
(for example `birdcoder.com`). The catalog default is never a selector. The
binding must be release-enabled and its `environments.production.apiBaseUrl`
must be a member of the `cloud.production` edge allow-list. The launcher reads
and verifies the domain-named OEM surface config under
`etc/oem/<key>/config/<domain>/` (manifest, binding digest, file hash, API
origin, application anchor, public application token). Unknown domains,
staged bindings, foreign surface configs, and mismatched origins fail before
any process starts.

Other options:

- `--architecture pc|h5|mini-program|flutter|all|browser` or a comma-separated
  list. Default `pc`; `browser` means `pc,h5`; unknown ids fail before startup.
- `--api-origin <https origin>` and `--browser-api-origin <https origin>` only
  confirm the selected OEM production edge; they cannot repoint the session.
- `--port <port>` applies to one browser surface only.
- `--device <id>` selects the `flutter run` device.
- `--same-origin-fanout` selects the explicit fallback transport;
  `--cloud-edge-base` states the default cloud-style direct calls.
- `--dry-run` prints the resolved plan and starts nothing; it does not probe the
  network or resolve credentials.
- `--allow-unreachable` allows offline diagnosis after a warning; it never
  silently falls back to a local stack.
- `--stop` is equivalent to `pnpm stop`.

## Runtime target matrix

| id | runtime | application root | local runner | edge injection |
| --- | --- | --- | --- | --- |
| `pc` | browser | `apps/sdkwork-mall-pc` | Vite dev server (`127.0.0.1:5175`) | `/runtime-env.json` pins every SDK base URL to the selected deployed edge (direct domain calls) |
| `h5` | browser | `apps/sdkwork-mall-h5` | Vite dev server (`127.0.0.1:5176`) | `/runtime-env.json` pins every SDK base URL to the selected deployed edge (direct domain calls) |
| `mini-program` | WeChat mini program | `apps/sdkwork-mall-mini-program` | generated runtime overlay + `build-miniprogram.mjs`, then WeChat DevTools | generated `.sdkwork/tmp/online-dev/mini-program/runtime-env.cloud.production.json` |
| `flutter` | Flutter mobile | `apps/sdkwork-mall-flutter-mobile` | `flutter run -d <device>` | generated `.sdkwork/tmp/online-dev/flutter/sdkwork.cloud.production.json` via `--dart-define-from-file` |

Ports come from `SDKWORK_MALL_PC_INTERNAL_DEV_PORT` / `SDKWORK_MALL_H5_INTERNAL_DEV_PORT`
(defaults `5175` / `5176`) and are validated against the loopback ingress bind
`SDKWORK_MALL_WEB_DEV_INGRESS_BIND` / `SDKWORK_MALL_H5_WEB_DEV_INGRESS_BIND`.
One session has exactly one selected edge; every surface in `all` uses it.

Mini-program and Flutter overlays are written under the git-ignored private
`.sdkwork/tmp/online-dev/` directory. The committed runtime profiles and
generated EnvConfig modules are not edited per session. The mini-program
overlay is projected by the canonical `generate-app-env-config.mjs` generator
and routed to the bundle without touching `src/bootstrap/runtime-env.generated.ts`.
A missing WeChat DevTools CLI, missing Flutter SDK, or missing/ambiguous device
fails closed with guidance.

## Edge authority

The `cloud.production` profile declares the only allowed edges in
[`etc/topology/overrides/cloud.production.env`](../etc/topology/overrides/cloud.production.env),
materialized into [`etc/topology/cloud.production.env`](../etc/topology/cloud.production.env):

| carrier | meaning |
| --- | --- |
| `SDKWORK_MALL_WEB_DEV_API_PROXY_TARGET` | declared primary reference edge |
| `SDKWORK_MALL_WEB_DEV_API_PROXY_TARGETS` | allow-list; the selected OEM binding's production edge must be a member |
| `SDKWORK_MALL_PC_INTERNAL_DEV_PORT` / `SDKWORK_MALL_H5_INTERNAL_DEV_PORT` | browser renderer ports |
| `SDKWORK_MALL_WEB_DEV_INGRESS_BIND` / `SDKWORK_MALL_H5_WEB_DEV_INGRESS_BIND` | loopback ingress binds |

Values are domain-only HTTPS origins: no loopback, IP literal, port,
credentials, path, query, or fragment. These carriers are development-only:
no build, release, or deploy artifact reads them.

## Browser transport

**Default — cloud style, direct domain calls** (`mode=cloud-edge-base`). The
locally served `/runtime-env.json` points every SDK base URL at the selected
deployed edge (for example `https://api.birdcoder.com`) and the browser calls
that domain directly; API requests do not go through the Vite proxy. The
deployed edge must allow the workstation origin (`http://127.0.0.1:<port>`) in
its local debug CORS allow-list. The launcher probes the preflight and warns
when it does not; it never repairs or widens the deployed policy.

**Explicit fallback — same-origin fan-out** (`--same-origin-fanout`,
`mode=same-origin-dev-server-fan-out`). The browser keeps the renderer origin
as its API base and the Vite dev server proxies the canonical API prefixes
(`/app/v3/api`, `/backend/v3/api`, and `/im/chat` on H5) to the selected edge
through `SDKWORK_DEV_API_PROXY_TARGET`. The flag warns, the lifecycle identity
and selected edge stay unchanged, and it must be chosen explicitly.

## Credentials

- Browser surfaces use the selected domain's verified OEM surface config public
  application access token (`token_class=application`) and its provisioned
  deploy application anchor. The token is validated against the selected
  binding's environment, profile, runtime target, tenant, organization, and
  ownership scope before it reaches Vite.
- The mini-program overlay uses the verified OEM mini-program surface config
  token and anchor. Flutter receives only the selected edge and lifecycle
  identity; interactive login remains the normal IAM flow.
- No fixture, generated, or local bootstrap access token is injected. Starting
  the session never registers applications, provisions credentials, seeds data,
  or writes a deployed CORS policy.
- `pnpm prod` is not release, deploy, or packaging evidence.

## Session state and stop

The supervisor records its session in the standard private runtime state
`<OS temp>/sdkwork/sdkwork-app/<repo-sha>/development-session.json` with its
supervisor PID, child PIDs, OEM, edge, transport mode, and a 2 s heartbeat.
`pnpm stop` (`sdkwork-app stop`) reads that registry and reclaims only the
recorded supervisor, its children, and the ports they own. It never kills
processes merely by executable name and never touches deployed services. A
live, fresh recorded session makes `pnpm prod` fail closed until `pnpm stop` is
run.

## Verification

```bash
node ../sdkwork-specs/tools/check-online-dev-standard.mjs --root .
node --test tests/contract/verify-online-dev.test.mjs
pnpm prod -- --oem-domain birdcoder.com --architecture all --dry-run
pnpm prod -- --oem-domain birdcoder.com --dry-run
```

The contract test pins the runtime-target registry, the injected keys, the
same-origin vs cloud-edge base URLs, the fail-closed branches, and the dry-run
plan. A real cloud-edge session is proven by the browser calling the declared
edge and by its preflight returning the renderer origin in
`Access-Control-Allow-Origin`; the explicit same-origin fan-out session is
proven by the local Vite server proxying the API prefix to the selected edge.
