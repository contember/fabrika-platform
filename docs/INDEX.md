# fabrika-platform docs — index

The map of everything under `docs/`. Read [`CLAUDE.md`](CLAUDE.md) for the rules.
When sources disagree, precedence is: invariants/hard-rules → active sprint →
decisions → reference → archive.

**New here?** Start with [`reference/overview.md`](reference/overview.md) — what
fabrika-platform is and how the pieces fit — then skim
[`decisions/README.md`](decisions/README.md) for the _why_.

For editing an application from Claude or ChatGPT through MCP, see [MCP authoring](reference/mcp-authoring.md).
For raising an application's framework pin to the next minor, see [framework migrations](reference/framework-migrations.md).

## Folders

- [`reference/`](reference/README.md) — how the system works now.
- [`ideas/`](ideas/README.md) — proposals, no commitment.
- [`decisions/`](decisions/README.md) — ADRs (the _why_), living until 1.0.
- [`backlog/`](backlog/README.md) — decided work, not yet scheduled.
- [`sprints/`](sprints/README.md) — active thematic work-plans.
- [`specs/`](specs/README.md) — pre-build designs for features big enough to design first.
- [`archive/`](archive/README.md) — shipped sprints + reference-worthy records.

## Active sprints

[An application on a foreign runtime](sprints/sprint-2026-12-15-owned-database-runtime.md) is active: a spike that builds [ADR-0098](decisions/0098-an-application-on-a-foreign-runtime-owns-its-database.md) far enough for one opted-in application on a Zerops test installation, behind the proxy and IAM, whose export a contract application reads.
[Postgres through Hyperdrive on Cloudflare](sprints/sprint-2026-12-23-cloudflare-hyperdrive.md) is active: a contract application on Cloudflare chooses Postgres over its object's SQLite, through a Hyperdrive binding.

[Platform feedback loops](sprints/sprint-2026-11-02-platform-feedback-loops.md) is planned: agent task keys, Operations tools in the authoring MCP, the access diff as a GitHub check, a release watch window with rollback, an access simulator, a review widget on stage and dev, and a fleet overview. Its [specs](specs/README.md) were reviewed on 2026-11-04; it starts with their verify-first checks.

[Provider-neutral core](sprints/sprint-2026-10-23-provider-neutral-core.md) is active: what is the same on every cloud moves out of the provider packages into Control or a neutral library, so a provider package holds only its cloud ([ADR-0011](decisions/0011-static-provider-bundles.md)).

[Terminals](sprints/sprint-2026-10-21-terminals.md) is active: an administrator enrols a shared computer, an application asserts who stands at it, and IAM signs that person in under the terminal's ceiling ([ADR-0067](decisions/0067-a-terminal-signs-a-person-in-on-an-application-s-word.md)).

Shipped on 2026-10-20 in v0.7.0: [declare the surface](archive/sprint-2026-10-19-declare-the-surface.md), the revision of the contract kinds in [ADR-0012](decisions/0012-fabrika-app-runtime.md) §9–§16, [ADR-0060](decisions/0060-a-handler-kicks-a-declared-job-after-its-commit.md), [ADR-0061](decisions/0061-a-file-is-a-value-in-a-table-column.md) and [ADR-0063](decisions/0063-a-public-procedure-runs-as-its-own-workload.md), with the platform serving framework 0.4, 0.5 and 0.6 ([ADR-0062](decisions/0062-a-platform-release-serves-older-framework-releases.md)); and [the platform transport and mail relay](archive/sprint-2026-10-20-platform-transport-mail-relay.md) ([ADR-0064](decisions/0064-applications-reach-the-platform-over-a-receiver-verified-transport-key.md), [ADR-0019](decisions/0019-portable-outbound-email.md) §8).

[MCP application authoring](archive/sprint-2026-10-07-mcp-authoring.md) shipped its code on 2026-10-08 ([ADR-0049](decisions/0049-author-applications-through-mcp-in-control.md)); its live acceptance is [backlog 196](backlog/196-mcp-authoring-has-no-live-acceptance.md).

The application framework plan shipped and its idea documents were deleted; the contract is
[ADR-0012](decisions/0012-fabrika-app-runtime.md) and [`reference/application-runtime.md`](reference/application-runtime.md). Its sprints: [M0](archive/sprint-2026-10-08-m0-current-holes.md) (shipped), [A-M1](archive/sprint-2026-10-08-a-m1-framework-core.md) (shipped), [A-M2](archive/sprint-2026-10-08-a-m2-data.md) (shipped), [A-M3](archive/sprint-2026-10-08-a-m3-multi-tenant.md) (shipped), [B-M1](archive/sprint-2026-10-08-b-m1-binding-contract.md) (shipped), [B-M2](archive/sprint-2026-10-09-b-m2-locked-providers.md) (shipped), [A-M4](archive/sprint-2026-10-09-a-m4-companions.md) (shipped), [B-M3](archive/sprint-2026-10-09-b-m3-workloads-and-platform.md) (shipped).

[External people](archive/sprint-2026-10-13-external-people.md) shipped on 2026-10-13: external principals and roles in IAM ([ADR-0051](decisions/0051-external-principals.md)), application-wide assigners, IAM in the application's language, plain-text application e-mail templates, one-e-mail onboarding.

The paved-road application framework shipped on 2026-10-13, in two parts: [the core](archive/sprint-2026-10-11-paved-road-core.md) (the staged kit, the mini-ORM, declared raw SQL, reviewed deviations, a role per application, the skill) and [the framework](archive/sprint-2026-10-11-paved-road-framework.md) (the public intake gaps, the CRM in `examples/crm`, the trials, application-wide data).

The [local-hardening port](archive/sprint-2026-10-08-local-hardening-port.md) shipped on 2026-10-08.
The [second simplification pass](archive/sprint-2026-10-08-second-simplification-pass.md)
shipped on 2026-10-08.

## What's hot

<!-- hand-maintained, keep short: the few things actually in motion + what's next.
     If everything is "hot", nothing is. -->

- **Live test installations must be reinstalled.** Migrations are squashed to one initial file per
  bundle ([ADR-0017](decisions/0017-service-owned-postgres-migrations.md)) and both clouds use
  vault-backed GitHub connections ([ADR-0029](decisions/0029-github-app-sources.md)).
- **Auth has one enforcement point.** The proxy makes the only enforcement decision, from an endpoint table
  ([ADR-0022](decisions/0022-the-proxy-is-the-only-enforcement-point.md)); a browser gets an app
  session only through the one-time handoff
  ([ADR-0023](decisions/0023-one-session-per-host.md),
  [`reference/cross-host-sso.md`](reference/cross-host-sso.md)).
- **Zerops builds only uploaded, pinned sources.** Control streams an application's exact commit
  through the operator's GitHub App ([ADR-0029](decisions/0029-github-app-sources.md)); installation
  commands upload one `--source-dir` snapshot, and each namespace pins its proxy commit
  ([ADR-0045](decisions/0045-upload-immutable-platform-and-namespace-proxy-sources.md)). How it works:
  [`reference/installing-on-zerops.md`](reference/installing-on-zerops.md) and
  [`reference/provider-bundles.md`](reference/provider-bundles.md).
- **Zerops runs production workloads on the `light` tier.** Still open there: original-source frames from the
  uploaded source maps are unproven ([36](backlog/36-complete-zerops-release-artifact-correlation.md)), Operations
  egress is not DNS-safe ([38](backlog/38-add-dns-safe-operations-egress.md)), and no live run records the
  `standard` tier, the rest of custom domains or a release and recovery rehearsal
  ([05](backlog/05-bring-up-on-a-real-zerops-account.md)).
- **Releases are tokenless.** `release.yml` publishes every public `@fabrika` package through npm
  trusted publishing with provenance ([`reference/release-process.md`](reference/release-process.md)).
- **IAM's own audit is transactional; domain audit delivery is best-effort.** Every IAM change writes its
  `audit_events` row in its own transaction, and logins and logouts write `auth_log` before the answer.
  `IamRpc.audit`, which Control and Operations call, returns before the IAM write is durable; durable delivery is
  [71](backlog/71-deliver-domain-audit-events-durably.md).
