# reference

How the system works **now** — architecture, conventions, runbooks. Flat files,
`kebab-case.md`.

Rules (see [`../CLAUDE.md`](../CLAUDE.md)): describe the current state only — no
status updates, no TODOs (file those in `../backlog/`), no design rationale (that's
a `../decisions/` ADR). Update reference in the **same change** that alters
behaviour.

<!-- index the reference docs here, one line each -->

- [`overview.md`](overview.md) — what fabrika-platform is, why it exists, the
  three product planes, the services an installation actually runs, packages, and
  primary request flows. **Start here.**
- [`security-runtime.md`](security-runtime.md) — the runtime security model: the proxy, the endpoint contract it
  checks, identity in IAM, audit, isolation and secrets, each marked built or decided.
- [`security-deployment.md`](security-deployment.md) — the gates a deploy passes before it serves traffic, who
  approves an access change, and what is decided but not built.
- [`security-guarantees.md`](security-guarantees.md) — for whoever chooses or audits an installation: what the design
  guarantees, what can go wrong scenario by scenario, and what stays with the organization.
- [`returning-rows-from-a-past-time.md`](returning-rows-from-a-past-time.md) — get back rows an application
  environment on Cloudflare lost while it keeps serving: a side restore, the rewound backup as a SQLite file, the
  query, and the application's own write.
- [`large-transactions-on-cloudflare.md`](large-transactions-on-cloudflare.md) — a transaction above 64 MiB can leave
  an environment without a new backup: the rule for authors, how it shows, and how a person ends it by hand.
- [`restoring-on-aws.md`](restoring-on-aws.md) — bring an AWS installation's platform database back to a past time:
  `fabrika platform restore --provider=aws`, its steps, the check, the clean-up and the same steps by hand.
- [`restoring-on-azure.md`](restoring-on-azure.md): bring back one application's data on Azure, a namespace's lost
  database server, or the platform's database, by hand. Not rehearsed on a subscription yet.
- [`azure-platform.md`](azure-platform.md): what the Azure provider (under construction) assumes of Azure, by client.
  Nothing on it is verified against a subscription yet; the first live installation settles it.
- [`gcp-platform.md`](gcp-platform.md): what the Google Cloud provider (under construction) assumes of Google Cloud, what
  never ran there, and what the first installation must check, the isolation of a build first.
- [`installing-on-zerops.md`](installing-on-zerops.md): how install and deploy work inside. The
  operator's own procedure is [the guide the CLI prints](../../packages/provider-zerops/src/installation/guide.md).
- [`application-runtime.md`](application-runtime.md) — the `@fabrika/app` serving
  surfaces (the staged kit and `serve`, `serveService`), typed RPC, and authorization boundary.
- [`application-architecture.md`](application-architecture.md) — where an application's code goes: the layers, the
  slice, what each file holds, the import table, and what `fabrika-check` refuses or only hints.
- [`cli-device-grant.md`](cli-device-grant.md) — hand an agent or a script a person's narrow, expiring grant to the console: `fabrika control auth device`, the presets, the credential helper, refresh rotation.
- [`mcp-authoring.md`](mcp-authoring.md) — edit an application from Claude or ChatGPT through Control's `/mcp`: the OAuth flow, the tools, how an operator enables it, and its limits.
- [`local-builder.md`](local-builder.md) — connect local coding and preview to an installed platform through human consent, then deploy and update the same application.
- [`core-application-composition.md`](core-application-composition.md) — how IAM,
  Delivery, and Operations share that runtime, RPC, auth, migrations, and
  protocol boundaries.
- [`human-authentication.md`](human-authentication.md) — independently configured
  OIDC/password login, enrollment, reset, sessions, and bootstrap behavior.
- [`cross-host-sso.md`](cross-host-sso.md) — the session handoff: how a browser
  authenticated at IAM ends up authenticated at an app, on any host, with no shared
  cookie.
- [`outbound-email.md`](outbound-email.md) — the portable sender contract,
  Resend adapter, configuration, and domain ownership boundary.
- [`operations-errors.md`](operations-errors.md) — current Sentry ingest,
  grouping, issue lifecycle, query, alert production, delivery, and console
  behavior.
- [`zerops-platform.md`](zerops-platform.md) — the Zerops facts the decisions rest
  on, each with a source (and each unverified claim marked as such).
- [`cloudflare-platform.md`](cloudflare-platform.md) — the Cloudflare facts the application runtime rests on:
  variable size, D1 and Durable Object transactions, input gates, latency.
- [`portability-surface.md`](portability-surface.md) — every Cloudflare primitive in
  use and its portable counterpart; how portable each deploy layer is; the IAM
  and Operations port assessment.
- [`provider-bundles.md`](provider-bundles.md) — the static provider contract,
  versioned persistence boundary, composition roots, and unified CLI dispatch.
- [`deployment-namespaces.md`](deployment-namespaces.md) — provider-neutral
  placement lifecycle, assignment and resource claims, Zerops isolation presets,
  and operator interfaces.
- [`local-development.md`](local-development.md) — operate and verify the real
  local Delivery, Access, and Operations data plane behind the narrow Zerops REST
  emulator.
- [`framework-migrations.md`](framework-migrations.md) — how an application raises its `@fabrika/*` pin to the
  next framework minor: every removed or changed form, old and new, with its migration steps.
- [`release-process.md`](release-process.md) — required CI gates, the public package contract, trusted tag publication, and the per-account deployment boundary.
