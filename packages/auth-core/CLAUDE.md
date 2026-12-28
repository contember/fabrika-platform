# @fabrika/auth-core

The authz kernel every auth component shares: the policy model, the endpoint planner, the access-token
claim shape, and the `IamRpc` contract. It is what stops IAM, the proxy, and the app SDK from
drifting apart, because all three read the same definitions instead of agreeing by convention.
Assumes the root CLAUDE.md.

Published (`publishConfig.access: public`), so it ships to npm with `@fabrika/auth`.

```bash
bun run typecheck
bun test               # agent · app-environment · canonical-path · client-address · contract-canonical · device · egress · endpoint-digest · endpoints · environment · framework-release · framework-variables · iam-mail · json · locale · managed-environment · mcp-tools · ops · ops-dump · permissions · requirement · resource-token · service · sha256 · token · trace · wire · workloads
```

| Module                     | What it owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.ts`                 | An agent's device grant at an application (ADR-0090): `AGENT_CLIENT_ID`, `AGENT_CALLER`, the scope token (`parseAgentScope`: `read`, `write`, either narrowed to `<dimension>=<value>`), the tokens of a whole grant (`parseAgentGrantScope`: the scope, then `action:<action>` for each action it is cut to; the one parser, which refuses what it does not know), the kinds each mode admits, `narrowToAgentGrant` (the value, then the actions) and `narrowToValue`, IAM's narrowing of a person's entries to one value: `narrowPermissions` under `*` at the value plus the relations held inside it; a relation held anywhere is dropped, never moved inside (ADR-0076). |
| `app-environment.ts`       | `appEnvironmentId` / `parseAppEnvironmentId` — the IAM id `<app>@<env>` — and `FABRIKA_IAM_APP_ID`, the name it travels under.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `canonical-path.ts`        | `isCanonicalPath` — the one rule every hop refuses a path by — the raw request target readers, and `sameOriginTarget`, the one rule for a redirect or return path that must stay on its origin.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `client-address.ts`        | `clientAddressKey` — the client a per-client abuse bucket counts: an IPv4 address or an IPv6 /64, from the first header value. `clientIpAddress` — the exact address IAM's audit rows store (RFC 5952 for IPv6).                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `contract.ts`              | `ContractArtifact` — the compiled contract, types only — and its `EndpointTable` / `EndpointRow`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `contract-canonical.ts`    | `canonicalizeArtifact` and `canonicalArtifactJson` — the one canonical form and its digest bytes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `egress.ts`                | `parseEgressEntry` and `egressAdmits` — a site's `egress` entry (an exact origin or `https://*.<domain>`) and the URLs it admits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `endpoint-digest.ts`       | `requirementDigest`, `contractDigest`, `exportDigest`, the `X-Fabrika-Endpoint` value, and `FABRIKA_CONTRACT_DIGEST`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `mcp-tools.ts`             | An application's MCP tools (ADR-0109): `MCP_PATH`, `MCP_LIMITS`, what a name, a description and a key may be, `mcpToolDefinitions` (the one derivation of what a client reads from `ContractArtifact.mcpTools` and the endpoint's shapes) and `labelUntrusted`, which labels an answer where the output schema says so. Browser-safe, no dependency.                                                                                                                                                                                                                                                                                                                          |
| `endpoints.ts`             | The endpoint matcher — `assertNoAmbiguity`, `compileEndpointTable`, `planEndpoint` — for every endpoint table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `framework-release.ts`     | `FRAMEWORK_RELEASE_PATTERN` — the form a framework release takes before it reaches a generated command — and `releaseAtLeast`, the minor gate of ADR-0062.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `installation-endpoint.ts` | The forms only an installation entry may use: `protocol`/`service`, method `*`, caller `oauth`, requirement `authenticated`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `locale.ts`                | `LOCALES`, `DEFAULT_LOCALE`, `LOCALE_COOKIE`, `LOCALE_PARAM` and `displayNameProblem` — the languages IAM speaks, the language cookie and parameter, and the display-name rule.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `iam-mail.ts`              | IAM's own e-mails in every locale (`iamMailCatalog`), `mailLocale` (the person's, else the application's, else the default) and `iamMessageTemplate` (an application's `mail` template or the catalog's): IAM and the dev stand-in IAM render the same mail.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `path-segment.ts`          | `parameterName` — the one `:name` segment rule of every endpoint table.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `permissions.ts`           | `matchAction` and `permits` — the authorization decision itself — `uniquePermissions`, IAM's dedupe of resolved entries, and `narrowPermissions`, its ceiling of an OAuth scope or a terminal; the test kit's IAM applies both.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `public-egress.ts`         | `PUBLIC_EGRESS`, `publicEgressRefusal` and `isPublicAddress` — what a cron job's `egress: 'public'` refuses by the URL and by an address (ADR-0075); the runtime guard and the checker share it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `requirement.ts`           | `satisfies` — an endpoint requirement checked against a token's permissions — and `callerOf`, a token's caller kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `scope-values.ts`          | `DimensionValue` and `dimensionValuesProblem`: the values a dimension lists for the console (ADR-0085), one rule for the build, the artifact parser, the checker and IAM. `valueSourceProblem` and `parseDimensionValues`: what a value-source procedure must be, and IAM's one parse of its answer (§4).                                                                                                                                                                                                                                                                                                                                                                     |
| `service.ts`               | A private service's rule (ADR-0097): `parseServiceImage` (pinned by digest, from Docker Hub, a private ECR or Artifact Registry), `parseServiceOrigin` and `serviceOriginAdmits` (an exact `http:` or `https:` origin it may call), `SERVICE_LIMITS`, `MAX_SERVICES` and `serviceProblem`.                                                                                                                                                                                                                                                                                                                                                                                    |
| `sha256.ts`                | `sha256Hex` — synchronous SHA-256, for the digests checked where nothing may await.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `trace.ts`                 | `recordRequestId` — the proxy's request id as the span attribute `fabrika.request_id` on a Worker's active span, read structurally from the execution context, never throwing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `token.ts`                 | The access-token claim shape, cookie/prefix/TTL names, the size bound, `buildAccessClaims`/`parse…`, `isAgentLabel` (an agent's label: at most 64 characters, no control character).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `terminal.ts`              | `terminalIdentifyProblem` (the identification page rule), `IamTerminalRpc` and its inputs and results (ADR-0067).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `rpc.ts`                   | `IamRpc`, `IamHandoffRpc`, `IamGrantRpc` (an agent grant exchanged for a person's application token, ADR-0090), `IamSignInSignalsRpc` (Operations' read of refused and privileged sign-ins, IAM's full entrypoint only), and every input/result type they carry.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `device.ts`                | The device-authorization inputs, results and their parsers (ADR-0042).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `oauth.ts`                 | The OAuth 2.1 primitives IAM, the proxy and resource servers share: resource URIs, CIMD client ids, scopes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ops.ts`                   | The ops wire (ADR-0069/0070): row constants, refusals, key digests, object names, strict parsers, the dump format and `planOpsDump`, its one schema rule.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `membership.ts`            | `IamMembershipRpc` — delegation grants, scope creation, membership and share links — and its input/result types; `endpointMembers`, `endpointDirectory` and `endpointAppDirectory` (what `ctx.members` an endpoint gets).                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `types.ts`                 | `AppSchema` (with `agentCallers`, whether the environment admits the caller `agent`), `Scope`, `PermissionEntry`, `PrincipalType`, `WorkloadKind`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `workloads.ts`             | `contractWorkloads` — a contract's jobs, webhooks and public procedures with their actions — and the workload name rules.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `wire.ts`                  | The proxy→app header names, `FABRIKA_HOP_HEADERS` (every one, all stripped), the proxy secret and `proxySecretVariable`, and IAM's `IAM_CLIENT_ADDRESS_HEADER_VARIABLE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `environment.ts`           | The `ENVIRONMENT` name rule, and `FABRIKA_IAM_ISSUER` — the one name an issuer travels under.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `framework-variables.ts`   | `FRAMEWORK_VARIABLE_NAMES` — the names only the platform writes — `frameworkVariableReference`, a Zerops reference to one, `parseApplicationLocationHint`, the Durable Object location hint a Cloudflare Worker passes, `parseApplicationJurisdiction`, the data jurisdiction it asks for its objects in, and `parseFileRetentionDays`, the file tombstone retention the installation and the object read.                                                                                                                                                                                                                                                                    |
| `managed-environment.ts`   | `parseManagedEnvironment` — what Control hands a deploy, parsed once — `isManagedCredential`, the one credential rule, and `staleManagedVariables`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `json.ts`                  | Structural readers for untrusted JSON, so claims narrow without an `as` cast.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Invariants

- **BROWSER-SAFE AND DEPENDENCY-FREE, DELIBERATELY — including no `jose`.** This package is imported
  by IAM, the proxy, the app SDK, and browser contract packages alike, so it may import nothing.
  **Signing and verifying stay in the packages that own key material**: IAM signs, the proxy and the
  SDK each verify with their own `jose` verifier. What lives here is the _shape_ both sides agree on
  — `buildAccessClaims` assembles claims for a caller that will sign them, `parseAccessClaims`
  narrows a payload a caller has already verified. Adding a runtime dependency here breaks four
  consumers at once.
- **`IamRpc` is the contract BOTH transports implement byte-for-byte.** IAM's Cloudflare
  `WorkerEntrypoint` declares `implements IamRpc`; its Bun `/rpc/*` surface and the SDK's
  `HttpIamRpc` carry the same methods over HTTP. Consumers type their binding as `IamRpc` and never
  import IAM. Changing a method's shape here is a simultaneous change to the Worker, the HTTP
  transport, and every caller — make it in one commit or the two transports diverge silently.
- **`IamMemberChangesRpc` is apart from `IamMembershipRpc`** (ADR-0111): applications write test doubles of the latter,
  so an operation added to it breaks their types. `IamMembershipBinding` (`@fabrika/auth`), what
  `boot` and the test kit take, has it as optional.
- **The membership RPC is a SEPARATE interface too.** `IamMembershipRpc` is what an application's IAM
  entrypoint serves on top of the SDK's `IamRpc` subset; a platform component implementing `IamRpc`
  does not implement it. Its requests carry the caller's own credential and never an actor.
- **A workload token has `ptype` `job`, `webhook`, `public` or `app` and names its workload in `workload`** (ADR-0022
  "Principal kinds"); `parseAccessClaims` refuses a workload kind without a name, a name on any other kind, and an
  unknown kind. A `public` workload is a public procedure, named by its full endpoint id (`PUBLIC_WORKLOAD_NAME`).
  `callerOf` maps `app` to `app:<workload>` and the other three to no caller; `callerAdmittedAt` admits
  `app:<id>` only under `CONNECT_PREFIX`. `PrincipalType` stays `user | service` (what IAM stores);
  `TokenPrincipalType` adds the workload kinds, so a consumer that builds a principal from a token must decide what a
  workload token is. `contractWorkloads` (`workloads.ts`) is the one enumeration of a contract's own workloads, which
  IAM's schema, Control's keys and the application's boot read. `FRAMEWORK_VARIABLE_PREFIXES` reserves the job, webhook,
  public procedure (`FABRIKA_PROCEDURE_`, never `FABRIKA_PUBLIC_`, an application's build values), connector, mail
  (`FABRIKA_EMAIL_`, `isEmailTransportVariable`) and platform transport families (`FABRIKA_PLATFORM_`,
  `platformTransportVariables`, `isPlatformTransportVariable`; ADR-0064)
  (`workloadKeyVariable`, `isWorkloadKeyVariable`; `connectVariables`, `isConnectKeyVariable`, `isConnectUrlVariable`).
  `RpcCaller` is `human | machine`: an `app:<id>` reaches only an export row, a `link` only its own link mount.
- **Only a user token carries `email`, the principal's normalized mailbox** (`isNormalizedMailbox`), beside `label`,
  its spelling. `buildAccessClaims` throws and `parseAccessClaims` refuses the token for an `email` on any other kind
  or one that is not a trimmed, lower-cased address. `isNormalizedMailbox` never normalizes again: NFC before
  lower-casing is not idempotent, so a second pass would refuse a mailbox IAM stored. The claim is IAM's recorded
  mailbox, not proof of possession. It is optional here; `@fabrika/app` refuses a `human` caller whose token lacks it
  (rollout and rollback order: ADR-0022 rule 6).
- **A person's session token asserted at a terminal carries `amr: 'terminal_assertion'` and `terminal: { id, label }`,
  both or neither** (ADR-0067 §6), only beside `ptype: 'user'` and `session`; `parseAccessClaims` refuses the token
  otherwise. Its `perms` may carry source `terminal`. A parser older than that source refuses such a token whole, so
  only an application whose framework knows terminals may be an asserter.
- **A person's session token names its session, `sid`** (ADR-0104): the id of the row at IAM, at most
  `MAX_SESSION_ID_LENGTH`, only beside `ptype: 'user'` and `session`; the builder throws and the parser refuses it
  otherwise. `liveSession(claims)` is the one reading of "signed in to a browser" (no `act`, no `terminal`), shared by the
  proxy and the framework; never test `session` alone for it. The claim is optional: an older IAM signs none, and then
  `liveSession` is null. A row's `session` is in its digest only where declared.
- **A person's token that acts for an agent carries `act: { sub: 'agent-cli', grant, scope, label? }`** (ADR-0090), only
  beside `ptype: 'user'`, without `session`, `terminal`, OAuth claims or a link; `buildAccessClaims` throws and
  `parseAccessClaims` refuses it otherwise. A narrowed scope (`read:<dimension>=<value>`) requires every entry to lie
  within that value (`liesWithinValue`), so a reader refuses a token that carries more. `callerOf` maps it to `agent`.
  A parser older than `act` ignores the claim and reads a `human` token, so the proxy exchanges a grant only on a row
  that lists `agent`, which only a framework that knows it can declare.
- **A person's token carries `aff: 'internal' | 'external'`** (ADR-0105), the affiliation IAM holds for the principal,
  never on another kind; an unknown value refuses the token. Read it through `isExternalPerson` only: a token without the
  claim, of an older IAM, counts as external.
- **A share-link token has no `ptype` and carries `link: { mount, chain }`.** `principalKind` reads the
  kind ADR-0022 rule 3 checks (`user`, `service`, `link`); a plain anonymous token has none, so no
  contract mount admits it. `parseAccessClaims` rejects a link claim next to a `ptype` or OAuth claims.
- **The handoff RPC is a SEPARATE interface on purpose.** `exchangeAuthCode` lives on
  `IamHandoffRpc`, never on `IamRpc`, because only the proxy may turn a one-time code into a session
  and `IamRpc` is held by every SDK consumer. On Zerops that split is a real key boundary
  (`/auth/mint/*` vs `/rpc/*`, two secrets); on Cloudflare one entrypoint implements both, so the
  separation survives only as a type — see
  [ADR-0022](../../docs/decisions/0022-the-proxy-is-the-only-enforcement-point.md). Folding the
  method into `IamRpc` would remove even that.
- **A handoff redemption includes a browser-held verifier.** The proxy sends only its S256 challenge
  through the browser-facing login flow, then submits the verifier privately with the one-time code.
  Keep `state`, the challenge, the dynamic cookie prefix, and their TTL in this shared wire contract.
- **The endpoint matcher here is CANONICAL, and there must never be a second one.** `planEndpoint`
  matches a whole `:name` segment to exactly one non-empty segment (`path-segment.ts`), a terminal `*`
  to the rest of the path, case-sensitively, on the raw pathname with no normalization. Caddy's path
  matcher is case-insensitive and merges `//`, which is why endpoint rows are never compiled into
  routes ([ADR-0022](../../docs/decisions/0022-the-proxy-is-the-only-enforcement-point.md)). A second
  matcher anywhere selects for a slightly different set of requests than the contract declared,
  silently, in the permissive direction.
- **A non-canonical path never reaches a matcher.** `isCanonicalPath` refuses an empty segment, `.`
  or `..` (also encoded), an encoded `/` or `\`, a literal `\` and a percent escape that
  `decodeURIComponent` cannot decode, which one reader would decode and another refuse. The proxy
  and the application router both run it on the RAW path — before `new URL()`, which resolves dot
  segments — and answer 400. A trailing `/` is allowed and matched literally by every matcher
  (Sentry's `/api/<id>/envelope/` needs it); a router that dropped it would serve `/a` for a `/a/`
  that the proxy decided for another endpoint. Widening the rule, or normalizing a path anywhere, breaks that
  agreement.
- **Wildcards stay patterns and are never pre-expanded.** `matchAction` and `permits` compare a
  pattern to an action at request time, so a grant written today covers an app registered tomorrow.
  Any code that expands `project.*` into a list has broken that property and is also now stale. Only a platform
  audience resolves a pattern: IAM gives a contract application's token exact actions only.
- **`permits` semantics are exact and load-bearing.** `scope === undefined` means scope-less and is
  satisfied only by entries with `scope === null`; a concrete scope is satisfied by a global entry
  or by one matching the same `(type, value)` pair. `can()` in the SDK is this function; do not
  reimplement it with "close enough" behaviour.
- **The contract artifact is types only, and each reader parses it.** `ContractArtifact` is plain
  JSON; its zod schemas live where it is read (`@fabrika/app/contract` for the build,
  `proxy-core/manifest` for the proxy). Every optional field is
  normalized to `null`, `[]` or `{}`, because two producers — `compileContract` over the evaluated
  module and the static reader over source — must emit the same artifact. Keep new fields that way. One field
  is absent instead: `declared` (what a site of the staged kit declares off the paved road, by endpoint id or
  `job:<name>`) appears only for a contract of the staged kit, whose sites reach only what they declare, so a
  `defineContract` contract keeps its digest and the digests stored approvals name.
  `SchemaShape` represents exactly the zod subset of `packages/check/CLAUDE.md`; extend the two together
  (`@fabrika/app`'s `schema-shape.ts` reads one into the other).
- **An artifact is canonical: declaration order never reaches it.** `canonicalizeArtifact` sorts every array
  whose order carries no meaning — `endpoints` by id, `reservedPrefixes`, role `grants` and `assignableBy`, RPC
  and endpoint `callers`, link `grants`, webhook and job `actions`, relay `methods` and each relay issuer's `algorithms`, export `consumers`, import `procedures` and
  `usedBy`, a declared site's `connect` and `services`, a service's `egress`, file `types`, admission `contentTypes`, CSP sources by origin, table `insert`, `update` and
  `inherit`, a reveal's and a member reveal's `actions`, enum `values` — by code unit, and a dimension's listed `values` by their
  `value`; a condition's `allOf` and `anyOf`
  operands and its `in` and `notIn` lists by their canonical JSON (`canonicalCondition`). Three arrays are ordered: tuple `items` and union `options`, because the
  order changes what a schema admits, and an attachment's `columns`, because it is the file's column order. `canonicalArtifactJson` also sorts object keys; it is the only
  serialization a digest of an artifact may be taken over. A new array field is unordered unless it is added to
  that list.
- **The endpoint matcher selects; it does not decide.** `planEndpoint` refuses a non-canonical
  raw path, then selects the most specific endpoint of the request's method: per segment, left to
  right, a literal beats a parameter and a parameter beats a terminal `*`. Under a reserved prefix
  only the endpoints declared under it compete, so an unknown procedure never reaches the SPA. There
  is no fall-through, and parameters come back raw. Segments match raw and case-sensitively, a
  trailing `/` literally, a non-root `*` only after its slash. The caller, requirement and admission
  checks of the proxy's decision (`@fabrika/proxy-core`) and of the framework run on the endpoint it
  selects. The proxy, a contract application's `boot` and `serveService` all select with it, so a request reaches the
  endpoint whose rules the proxy applied (ADR-0022 rule 3).
- **`planEndpoint` takes only a `compileEndpointTable` result.** Compiling runs `assertNoAmbiguity`
  — an invalid path or reserved prefix, a duplicate id, a parameter named `__proto__`,
  `constructor` or `prototype`, or two endpoints of one method and one path shape — so a request
  never meets a tie. Compile once where the table is loaded; never bypass it. It is generic over the row:
  selection reads only `id`, `method` and `path`, so the proxy compiles its manifest rows, which carry the rules
  but no schemas, with the same code.
- **The installation-only forms never reach an application's types.** `installation-endpoint.ts` holds
  them apart from `contract.ts`: `Caller`, `EndpointMethod`, `EndpointKind` and `EndpointRequirement` stay
  the application's closed sets, and the widened unions (`TokenCaller`, `InstallationEndpointMethod`) are
  read only by the matcher, the digest and `callerOf`. `callerOf` maps an OAuth resource token to
  `oauth`, which no application row lists. The method `*` serves every request method, but a request's
  method is never a pattern: a request sent as `*` selects only a `*` row.
- **`satisfies(requirement, perms)` is the requirement check.** `member` is any permission of the
  application; an action form is that action in some scope, including global, through `permits` over
  each entry's own scope. The `app` form (`{ form: 'app' }`, data of the whole application) is the action held as a
  global grant only: an entry with any scope does not meet it. The proxy runs it as part of its decision; the framework repeats it as
  authorization, which never replaces the proxy's decision.
  Scopes stay flat here: the framework resolves a containment chain, and each link is checked as a
  flat scope.
- **An endpoint digest covers exactly what the proxy applies.** `requirementDigest` hashes the canonical JSON of
  the row's kind, method, path, callers, requirement, admission and delegation; callers and content types are
  sorted, and the id, source and schemas are not part of it. An installation row's OAuth scopes join it, sorted,
  only when the row carries them, and an application row's `crossOrigin` (`environment` or `any`) only when it is
  declared, so every other row's digest is unchanged byte for byte (`endpoint-digest.test.ts` records them).
  `CROSS_ORIGIN_KINDS` (`query`, `mutation`, `form`, `public`) and `ANY_ORIGIN_KINDS` (`form`, `public`) are the one statement of which
  kinds may carry it; the contract build, the artifact schema and the manifest parser all read them. The delegation is derived from the artifact by
  `endpointDelegation` alone — the proxy table, the IAM schema's `delegations` and `endpointDigest` all call it. The proxy sends `<id>@<digest>` and the application recomputes it, so a
  new rule the proxy enforces must join the digest in the same change, or the two can disagree unnoticed.
  `contractDigest` is the digest of `canonicalArtifactJson`. Both are synchronous on purpose (`sha256.ts`): the
  manifest parser and `boot` check them, and neither can await WebCrypto.
- **`FABRIKA_HOP_HEADERS` lists every `X-Fabrika-*` name a proxy hop carries.** Caddy's first step and
  the Cloudflare proxy Worker delete exactly that list, so a header the proxy starts to set joins it in
  the same change; `wire.test.ts` fails on an `X-Fabrika-*` constant of `wire.ts` missing from it. The
  Operations upload headers stay out: a client sends them to Operations through the platform proxy.
- **A token carries its global grants in one of two layouts, and the parser reads both into `perms`.** The entries
  layout writes every `PermissionEntry` into `perms`; the compact one writes each global grant (scope null, source
  `grant`) into `gperms` as its action name (`accessTokenPayload`). `signAccessClaims` signs the compact layout only when
  the entries layout is above the caller's bound, because a parser older than `gperms` reads such a token without those
  grants (ADR-0022, "Global grants travel as names"). IAM and the test kit sign through it; never sign a compact token
  below the bound, and never read the raw `perms` claim around `parseAccessClaims`. `gperms`, when present, is a
  non-empty array of non-empty strings, or the token is refused. `global-grant-token-compat.test.ts` (`packages/control`)
  holds every auth-core release of the window to keeping a compact token and reading no global grant from it.
- **The claim parser must reject rather than coerce.** `parseAccessClaims` returns `null` on any
  malformed field. It runs on a payload whose signature has been checked but whose custom claims
  have not, so a lenient read is a trust bug, not a convenience.
- **A scope type starting with `~` is reserved for IAM's derived pseudo-scopes** (`isReservedScopeType`). There are
  two: `~rel` (`RELATION_SCOPE_TYPE`): an entry `{ action, scope: { type: '~rel', value: <relation> } }` says the
  principal holds the action through that relation anywhere, which the data layer resolves per statement (ADR-0073);
  `~relin` (`RELATION_INSIDE_SCOPE_TYPE`) says it holds it only inside one node, its value
  `<relation>:<dimension>:<node>` (`relationInsideScope` builds it and refuses a name holding `:`; `parseRelationInside`
  reads it from the left, the node verbatim). `permits` reads neither as a global grant nor as a scope value, so a
  consumer that knows no relations keeps them and grants nothing by them. The artifact's relation fields (`relations`, a role's `via`, a table's `confers`, `when`, `reveals`,
  `readThrough`, `memberReveals`) are absent unless declared, so an artifact without them keeps its digest.
- **An action of `relationActions` counts only in an entry with a `~` scope** (ADR-0103). `directRelationActions(entries,
  relationActions)` names the ones an entry list holds any other way, a pattern included, and
  `withoutDirectRelationActions` gives the list without them, a pattern spelled out as the actions it still covers. IAM and
  the framework both use them; `permits` itself knows no such rule, so never decide such an action with it alone.
- **An action of `consentActions` leaves a client's entries unless the grant names it** (ADR-0109). `withoutUnnamed` does
  it from a `ConsentRule` (the catalogue and the names this grant lacks, which IAM works out from the marks and the grant's
  stored answer), and spells a pattern out as the actions it still covers. IAM
  alone applies it, at the exchange; the proxy and the application read the token it signed. `schema-actions.ts` is the one
  reader and writer of a schema's three action lists: `actionLists` puts an action into one of them, `declaredActions`
  reads them back. A marked action stands in `consentActions` alone, `held` beside it, so an IAM that does not know the
  list refuses the schema.

## Notes

- `json.ts` mirrors readers that also exist in `@fabrika/iam` and `@fabrika/proxy-core/manifest`. That
  duplication is deliberate — the alternative is a runtime dependency, which the first invariant
  forbids.
- Some comments in `token.ts` and `rpc.ts` describe the pre-merge Cloudflare-Access world in the present
  tense. The active wire names (`__Host-px_session`,
  `__Host-px_handoff_`, `px_`) are durable and must not be renamed; the historical framing around
  them is not a description of current behaviour. `token.ts` says "parent cookie domain" nowhere any more:
  ADR-0023 made every session cookie host-only and the `__Host-` prefix is the browser-enforced
  restatement of that — a cookie of either name carrying a `Domain` is DROPPED, not widened.
