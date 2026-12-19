# sdkwork-mall-h5

H5 (mobile web) storefront and buyer console for SDKWork Mall, per
`APP_H5_ARCHITECTURE_SPEC.md`. Consume federated commerce through
`@sdkwork/cloudrouter-app-sdk/domains` (client.commerce.*) and the T1 domain
services; the shared headless anchors are
`@sdkwork/mall-commerce-sdk-ports` / `@sdkwork/mall-commerce-service`.

v1 scope: storefront + buyer surfaces (home, catalog/search, product detail,
cart, checkout, payment result, orders, logistics, my). Console/admin and the
Capacitor host package are follow-ups recorded in `docs/decisions.md`.

Architecture direction (`docs/decisions.md`, 2026-11-16): brick composition.
Login/session is the shared IAM H5 brick; order, cart, account and membership
surfaces migrate to their upstream mobile bricks instead of growing more
mall-owned implementations. Upstream gaps are fixed upstream.

## IAM H5 auth brick (login / register / recovery)

- `src/AuthGate.tsx` mounts the shared brick: `SdkworkIamH5AuthRoutes` with a
  controller from `createSdkworkIamH5AuthController({ service })`. The mall root
  owns no auth screen, appearance config, QR rail or credential flow.
- `src/bootstrap/iamRuntime.ts` composes the IAM runtime with
  `createIamH5RuntimeService`, seeds it with the committed public application
  token (`readBootstrapAccessTokenFromProcessEnv`) so access-token-only login
  calls work before a session exists, re-applies the session token after every
  commit, and projects the IAM session (tokens + tenant/user context) into the
  host session store that unlocks protected routes.
- `src/index.css` must keep the `@source` root for
  `@sdkwork/iam-h5-auth`: Tailwind v4 only scans this app root, so removing it
  strips every utility class of the auth surface and the screens render with no
  layout. The same file maps the brick's documented
  `.sdkwork-iam-h5-auth-surface` tokens onto the flat mall palette; do not
  restyle the screens or fork the brick. The H5 contract test pins both.
- A missing flow (verification code delivery, OAuth provider wiring, scan login)
  is completed in `sdkwork-iam`, not reimplemented here.

## Order mobile brick

- `src/bootstrap/runtime.ts` injects the order SDK client through
  `configureOrderMobileRuntime({ client: sdkClients.orderAppClient })`; the
  brick (`@sdkwork/order-mobile-react-orders`) owns the order read/write model
  and its card/tab UI. Do not add a second order service or hand-roll order
  cards.
- `OrderPage` keeps the mall page chrome, data loading, empty/error states and
  payment navigation; it renders the brick's `OrderTabsNav` and `OrderCard`.
  `src/index.css` must keep the brick's `@source` root and map its design tokens
  (`--color-text-main/sub`, `--color-primary-blue`, `--color-border-color`,
  `--color-active-bg`, `--color-chat-other-bg`) onto the flat palette.
- Detail/cashier/refund/voucher screens already ship in the brick; move them in
  rather than growing new mall-owned order pages.
- Detail is already migrated: `/buyer/orders/:orderId` mounts the brick's
  `OrderDetail`. Because that page owns its `PageLayout` header, the shell must
  keep `isSdkworkMallH5PageOwnedChrome` in sync (no second navbar) and the host
  passes its cashier/refund templates. Never add mall-owned order detail cards
  back.
- Payment is the brick's `CashierPage` at `/buyer/orders/:orderId/cashier`
  (lazy-mounted from `@sdkwork/order-mobile-react-orders`). Order list/detail
  must navigate into it instead of creating payment sessions; the cashier owns
  methods, QR, countdown, polling and provider redirects. Checkout hands off to
  the same route (`submitMallH5CheckoutOrder` returns the cashier URL and must
  not call `orders.pay`); `/payment/result` is only the provider-return surface.
- `/buyer/vouchers` mounts the brick's `VoucherCodePage` (own header; shell
  chrome is suppressed through `isSdkworkMallH5PageOwnedChrome`). The gift-card
  hub links there; do not reintroduce the brick's old mock scanner or an
  app-owned redeem form.
- `/buyer/refunds` mounts the brick's `RefundRequestsPage` (records + create
  form); the order detail refund action and the buyer hub entry both point at
  it. Keep refund status normalization in the brick (`refundStatusKey`), not in
  the host.
- `/buyer/logistics` mounts the brick's `OrderShipmentPage`; the mall order
  package supplies shipments through `configureOrderLogisticsRuntime`
  (`src/logistics-brick.ts`). Do not rebuild the tracking timeline in the host.
- Order surfaces must format wire timestamps with the brick's
  `formatOrderDateTime` (detail, refunds, tracking), never render raw ISO.

## Membership mobile brick

- /buyer/membership mounts MembershipSubscriptionPage from
  @sdkwork/membership-mobile-react-subscription. The mall membership package
  injects the service through src/membership-brick.ts
  (configureMembershipSubscriptionRuntime -> status, plans, payment methods,
  purchase) and no longer owns level/plan/marketing markup.
- The brick renders the level hero, benefit grid, plan list, payment-method
  picker and purchase feedback; the host supplies localized amounts and the
  page owns its chrome. The app stylesheet keeps the brick's @source root.

## Wallet / points mobile brick

- /buyer/wallet and /buyer/points mount @sdkwork/account-mobile-react-wallet
  (AccountWalletWalletPage / AccountWalletPointsPage). The mall account package
  injects the data plane through src/wallet-brick.ts
  (configureAccountWalletRuntime -> loadMallH5WalletOverview, loadMallH5CashLedger,
  loadMallH5Points); do not rebuild balances, ledgers or point lots in the host.
- The brick renders the balance hero, cash ledger, point lots and the
  loading/error/empty states; the host only supplies localized amounts. The
  app stylesheet must keep the @source root for the account wallet package.

## Account mobile brick (IAM user center)

- Profile and password are the IAM H5 user-center bricks
  (`@sdkwork/iam-h5-user-center` + `@sdkwork/iam-h5-commons`), wrapped with
  `SdkworkIamH5I18nProvider` + `IAM_H5_USER_CENTER_I18N_CATALOG`. The mall root
  injects its single IAM service through
  `configureSdkworkMallH5UserCenter(iamRuntime.iamService)`; do not build a
  second IAM client in the buyer package.
- `/buyer/profile` and `/buyer/password` are page-owned chrome (the IAM screen
  frame renders the header). The security page links to
  `/buyer/password`; never route password changes through `/auth/login`.

## Cart mobile brick

- `/cart` mounts `ShoppingCartPage` from
  `@sdkwork/shop-mobile-react-shopping`; the mall cart package only supplies the
  data plane through `src/cart-brick.ts` (`configureShopMobileCartRuntime` →
  commerce `cart.current` / `cart.items`). Do not re-add mall-owned cart rows,
  totals or selection state.
- `/checkout` mounts the same brick's `CheckoutPage` (confirm-order form) through
  `configureShopMobileCheckoutRuntime` (`src/checkout-brick.ts`); the adapter
  keeps the cashier handoff. The page owns its chrome.
- The brick is the single cart/checkout UI: shop grouping, selection, totals,
  empty/loading/error states, `?items=` handoff and the confirmation form all
  live there. `src/index.css` must keep its `@source` root and the
  `--color-bg-color` / `--color-fill` / `--shopping-accent` token mapping.
- The workspace registry entry
  (`sdkwork-specs/workspace/consumers/sdkwork-mall.json`) is the source of the
  `pnpm-workspace.yaml` sibling paths; after adding a brick, register it there
  and re-run `sync-workspace.mjs`, not by hand-editing only the workspace file.

<!-- SDKWORK-TENANT-IDENTITY-STANDARD: v4 -->
## Tenant And Organization Login Scope Is Server-Resolved (API_SPEC §10.4, IAM_SPEC §5.1)

The caller's login scope, tenant, and organization are resolved by the server from the verified
credential. Two login scopes exist; every protected page and endpoint reachable under a scope
MUST behave correctly for it. An application MAY be organization-only by IAM login policy
(`requiredLoginScope`), enforced server-side rather than by a hard-coded client assumption:

| Login scope | Verified token claims | Resolved `organization_id` | Data rule |
| --- | --- | --- | --- |
| `TENANT` | `login_scope = "TENANT"`, organization absent or `0` | sentinel `0` (tenant-global bucket shared by every user of the tenant) | tenant-global rows (`organization_id = 0`) only; never every organization — except an explicitly declared cross-scope analytics read model (API_SPEC §10.4.1) |
| `ORGANIZATION` | `login_scope = "ORGANIZATION"`, positive `organization_id` bound to tenant/user membership | that organization id | only that organization's rows inside the verified tenant by default; tenant-global `0` rows only through an explicitly declared, allowlisted fallback (API_SPEC §10.4.2); never another organization |

- The verified `auth_token` decides whether this is a `TENANT` or an `ORGANIZATION` login; the
  matching `access_token` MUST carry the same `login_scope`, `organization_id`, `tenant_id`,
  subject, and session. Missing, unsupported, or contradictory claims fail `40103`. Never infer scope
  from the route, host, application mode, membership list, a request field, or a deployment default.
- Server: project the resolved scope once into
  `WebRequestContext.tenancy.organization_id` — `0` for a `TENANT` login and the positive claim
  id for an `ORGANIZATION` login. Every read, write, uniqueness check, join/CTE/subquery, aggregate,
  cache/idempotency/rate-limit key, queue partition, object-storage prefix, audit record, and
  database seed/initialization MUST bind both `tenant_id` and this organization scope. A
  NULL-optional predicate, a widening to all organizations, or an implicit fallback to a
  default organization or the tenant-global bucket is a defect. A target organization id in a
  path/body is a resource identifier
  authorized against the resolved scope, never an ambient selector; mismatches fail `40304`.
- A `TENANT` login is tenant-level isolation, not an unscoped admin credential. An operation
  contractually bound to one non-zero organization MUST reject a `TENANT` request with `40304`
  instead of degrading to tenant-level data or selecting an organization.
- The only exception to the tenant-level sentinel is a read-only analytics operation that the
  owning API contract explicitly declares as a cross-scope read model and registers in
  `API_SPEC.md` §10.4.1. For such an operation a `TENANT` login aggregates every organization
  row of its verified tenant while an `ORGANIZATION` login still binds only its own organization;
  the tenant predicate is always bound and no other operation inherits the exception. Any read or
  write not registered there follows the sentinel rule above.
- Tenant-global sharing and fallback: `organization_id = 0` is the tenant-global bucket shared by
  all users of the verified tenant, not a private scope for a `TENANT` login. An `ORGANIZATION`
  login MUST NOT include `0` rows (`IN (:organization_id, 0)`, `= :organization_id OR = 0`,
  or any equivalent predicate) unless the owning module/API contract explicitly declares the
  fallback in an allowlisted domain under `API_SPEC.md` §10.4.2: payment, storage, SMS, email,
  model pricing, base data, system role catalog. The system role catalog fallback covers only
  platform-defined system role definitions read through an organization-scoped binding; role
  bindings, grants, and assignments never fall back. Routing resources (account groups, upstream
  accounts, credentials, membership, quotas) are never fallback domains. Absence of a declaration
  means no fallback.
- Frontend: when the application login policy permits both scopes, the same page/service MUST work
  in both without sending its own tenant or organization as request context. A client MUST NOT
  decode a JWT to obtain scope, hard-code an organization id, pick the first membership, or append
  the caller's own id to make a request pass. An organization-only application relies on the
  server-enforced IAM login policy and MUST NOT emulate a tenant-level view.
  A server-projected `loginScope`/`organizationId` MAY drive display, copy, and cache namespacing
  only; it is not a credential. On `40304` under `TENANT`, render an honest organization-login-
  required/unavailable state — never silently fall back to tenant-level data, choose an
  organization, or render an empty list as success.
- A tenant/organization switch or a `40304` scope response MUST invalidate organization-derived
  caches and state and use only the newly issued token pair. The same rules apply to app-api,
  backend-api, and open-api credential records.
- The only permitted client-supplied tenant and organization ids are **target** ids of a
  `backend-admin` or platform-scoped administration operation (tenant/organization CRUD,
  cross-tenant membership, installation or application provisioning) verified server-side; a
  caller lacking the permission is rejected with `40301`/`40303`, never defaulted to a scope.
- When the client cannot resolve a tenant projection it MUST still send the request with its
  credential and let the server resolve or reject it. A client-side throw before dispatch is a
  defect.

Authority (load only the section the current task reaches):
`../../../sdkwork-specs/API_SPEC.md` §10.4-10.6 (including §10.4.1 and §10.4.2), `../../../sdkwork-specs/IAM_SPEC.md` §5.1,
`../../../sdkwork-specs/DATABASE_SPEC.md` §16, `../../../sdkwork-specs/FRONTEND_SPEC.md` §6.

Verification (from the repository root):

```bash
node ../../../sdkwork-specs/tools/check-api-operation-patterns.mjs --workspace .
node ../../../sdkwork-specs/tools/check-tenant-isolation-sql.mjs --root .
node ../../../sdkwork-specs/tools/sync-agent-tenant-identity-standard.mjs --root . --check
```

The first fails when a protected contract declares a current-tenant selector, the second when an
executable SQL predicate makes tenant/organization scope optional or nullable, and the third when
this block is out of date.
<!-- /SDKWORK-TENANT-IDENTITY-STANDARD: v4 -->

<!-- SDKWORK-OEM-DEPLOYMENT-STANDARD: v1 -->
## OEM Deployment And Release (Progressive Loading)

An OEM/white-label build selects exactly one binding from `etc/oem/oem.catalog.json` and
`etc/oem/<key>/oem.json` by its registrable domain. `--oem-domain <domain>` and
`SDKWORK_OEM_DOMAIN` are the only OEM selection inputs on every user-facing entrypoint
(authoring, development, build, registration, gates, and deployment). The binding key and the
recorded `SDKWORK_OEM` value are provenance, never selectors; there is no `--oem <key>` alias.
Load the following authority sections only when the current task touches OEM binding, domain
selection, release/packaging, access-token generation, operator credentials, or deployment.
Do not eagerly load them for unrelated work.

1. `../../../sdkwork-specs/OEM_DEPLOYMENT_SPEC.md` §2-§9 — catalog/binding, selection, lifecycle origins,
   surface anchors and set validation.
2. `../../../sdkwork-specs/OEM_SURFACE_CONFIG_SPEC.md` §2-§7 — explicit `--oem-domain`, domain-named
   surface-config sets, build context and artifact readback.
3. `../../../sdkwork-specs/APP_ACCESS_TOKEN_SPEC.md` §2.1, §8 — OEM token matrix and runtime API refresh.
4. `../../../sdkwork-specs/IAM_APPLICATION_BOOTSTRAP_SPEC.md` §5.2 — domain-isolated local operator profile.
5. `../../../sdkwork-specs/PACKAGING_SPEC.md` §4.0, `../../../sdkwork-specs/RELEASE_SPEC.md` §4, and
   `../../../sdkwork-specs/GITHUB_WORKFLOW_SPEC.md` §4 — access-token env hook, artifact identity, and
   release preflight.
6. `../../../sdkwork-specs/SDKWORK_DEPLOY_SPEC.md` §16 — OEM deployment and remote access.
7. `../../../sdkwork-specs/OEM_BRANDING_SPEC.md` — only when installed/desktop brand identity is touched.

Rules (the linked specs remain authoritative):

- Every OEM-resolving entrypoint MUST accept `--oem-domain <domain>` or
  `SDKWORK_OEM_DOMAIN` and MUST NOT accept a binding key as a selection (no `--oem <key>`
  compatibility alias and no selection from a recorded `SDKWORK_OEM` value). Release, package,
  and public-token generation MUST pass the domain explicitly; the catalog default is never a
  release input.
- Before building, packaging, creating an image/installer, or deploying, materialize/verify the
  selected domain's build context:
  `node ../../../sdkwork-specs/tools/oem-build-context.mjs --root . --oem-domain <domain>`
  (add `--check` in a read-only gate). This writes the canonical carriers and the
  domain-named OEM env set `etc/oem/<key>/config/<domain>/<domain>.<surfaceId>.<profileId>.<env|json>`.
- The OEM env file is the build input. It carries the selected binding's API base URL, application
  entry base URL, and public application token. Build, package, and deploy MUST use the file for
  the same domain; never build from the canonical default-brand env and rewrite its base URL or
  token after compilation. That pairs another brand's token with the customer IAM and fails with
  `40103 invalid or expired IAM access token`.
- Build and package wrappers MUST accept/forward `--oem-domain <domain>` (or export
  `SDKWORK_OEM_DOMAIN` to every child tool), including `sdkwork-app build`, browser/app builds,
  `bin/apps-build.sh`, `bin/apps-package.sh`, `bin/apps-pkg-installer.sh`, and
  `bin/docker-image.sh build`. A missing domain for an OEM-hosting module fails before output and
  names the OEM env path to use.
- The GitHub packaging entrypoint MUST pass the `oem_domain` input to the reusable
  `sdkwork-package.yml` workflow (falling back to the repository variable
  `SDKWORK_OEM_DOMAIN`). A reusable workflow run for a module with `etc/oem/oem.catalog.json`
  and no domain fails at the release-token preflight.
- Public application tokens are generated locally but require the OEM domain. A signed runtime
  token refresh MUST call the selected binding's `environments.<environment>.iamBaseUrl` at
  `appAccessTokens.create`; a missing local operator fails closed.
- Local operator profiles live only at `~/.sdkwork/iam-bootstrap/<domain>/<profile>.json`;
  issued credential bundles live only at
  `~/.sdkwork/oem/<domain>/<application-code>/credentials/<profile-id>.json`. Never read the
  flat/legacy profile or a sibling domain's credential.
- Packaging of every application architecture/OS runs `../../../sdkwork-specs/tools/release-access-token-hook.mjs`
  (or the reusable workflow's release-token preflight) before build, with anchor enforcement;
  a missing, stale, foreign or placeholder token env file blocks the run.
- Remote deployment for a selected OEM domain uses key-based non-interactive
  `ssh ubuntu@api.<brand.primaryDomain>` (production API role host; tier hosts use
  `api-<tier>.<brand.primaryDomain>`). Never deploy to another OEM's host, prompt for a password,
  or fall back when the key/operator is missing.
- Deployment entrypoints (`bin/apps-deploy.sh`, `bin/docker-deploy.sh`, and the bundle
  `deploy.sh`) MUST require `--oem-domain <domain>` for an OEM-hosting module, verify the built
  artifact/runtime document records that OEM key, binding digest, API origin, and application
  origin (and, for browser artifacts, that the dist embeds the selected OEM env token), and print
  the OEM env configuration paths they verified. A deployment without a domain or with an
  artifact from a sibling/default OEM fails before SSH or mutation.
- The server's default invite-free login (`login_required=false`) never substitutes for the
  domain-local operator credential.

Do not hand-edit this block; edit the owning sync tool or authority spec and rerun:
`node ../../../sdkwork-specs/tools/sync-agent-oem-standard.mjs --root . --apply`.
<!-- /SDKWORK-OEM-DEPLOYMENT-STANDARD: v1 -->

<!-- SDKWORK-SINGLE-WORKSPACE-SCHEMA-STANDARD: v1 -->
## Single Workspace Schema Contract

Authority: `../../../sdkwork-specs/DATABASE_SPEC.md` §3.3 and
`../../../sdkwork-specs/DATABASE_FRAMEWORK_SPEC.md` §4.1.1, §7.4.

One deployed SDKWork workspace has one authoritative PostgreSQL database and exactly one active
business schema, whose name equals the database name. All bundled modules in that workspace share
that one schema.

- Request code, repositories, services, handlers, and workers MUST consume the current schema
  directly. They MUST NOT probe `pg_attribute`, `information_schema`, `to_regclass`, migration
  history, or equivalent metadata to choose between old and new schema generations.
- Cross-schema compatibility branches, legacy/mirror schemas, and per-request schema fallback are
  forbidden. `public` is not an alternate application schema; production keeps
  `SDKWORK_DATABASE_SCHEMA_FALLBACK_PUBLIC=false`.
- Repository SQL that references a new column, table, index, constraint, function, or type MUST
  land with the reviewed forward migration, the matching baseline end state, and the materialized
  database contract in the same change.
- Existing deployments converge only through ordered forward migrations. Fresh installs use the
  committed baseline, which MUST express the same end state as the migration chain.
- A missing or stale schema object is a migration/deployment defect. Startup and readiness MUST
  fail closed before serving traffic; request paths MUST NOT turn it into per-request 500/503
  errors or silently skip the missing SQL.
- Repository and migration tests MUST provision their schema from committed baseline and
  migration assets. Ad hoc production-column patches inside tests are forbidden because they hide
  missing migrations.
- Cross-application data access MUST use the owner's HTTP, SDK, RPC, or event contract rather
  than reading another application's database or schema.

Verification (from the repository root):

```bash
node ../../../sdkwork-specs/tools/sync-agent-single-schema-standard.mjs --root . --check
```
<!-- /SDKWORK-SINGLE-WORKSPACE-SCHEMA-STANDARD: v1 -->
