# sprints

Active thematic work-plans being executed **now**. One file per sprint:
`sprint-YYYY-MM-DD-<theme>.md` (copy [`_template.md`](_template.md)). Multiple may
be active at once.

A sprint is the unit of work. Running it unattended ("do everything autonomously")
is just a sprint with no human watching — same file, same rules.

Lifecycle (full detail in [`../CLAUDE.md`](../CLAUDE.md)):

1. **Create** — copy the template; re-verify load-bearing facts at HEAD before
   planning on them.
2. **Run** — work the WUs; append discoveries/blockers to `## Run log`; graduate
   entries to a `../decisions/` ADR or a `../backlog/` item.
3. **Close** — stamp the `OUTCOME` header, `git mv` to `../archive/`, delete/rescope
   consumed backlog items, refresh affected `../reference/`, update
   [`../INDEX.md`](../INDEX.md).

## Active

- [Hosted builder productionization](sprint-2026-10-02-hosted-builder-productionization.md) — approved implementation and CI sprint for one organization's hosted MCP builder; IAM OAuth/CIMD, durable isolated execution, bounded private source Git writes, Zerops first and then independent Cloudflare. Both target gates remain required. Real-host verification is separate backlog 92.

  Managed CIMD now follows [ADR-0046](../decisions/0046-trust-exact-managed-cimd-endpoints.md)'s exact
  configured HTTPS endpoint/DNS trust boundary. [ADR-0047](../decisions/0047-select-preconfigured-bindings-and-provision-revision-previews.md)
  accepts preconfigured creation bindings and automatic fresh per-revision previews. Auth and GitHub
  are approved and committed in `2a486e4` / `9bbf5b9`; SDK delegation is committed in `62ab52d`, IAM in
  `7632b0d`, proxy in `c84b3c0` and the GitHub dispatch guard in `d9d0789`. Their scoped reviews and
  leader gates passed. Source dispatch repairs passed review and real-Postgres checks but remain
  uncommitted on unfrozen Delivery contracts. Runtime foundation fixes passed bounded review and
  Postgres/Docker witnesses; the full runtime remains partial. Delivery needs another fix/re-gate and
  Control policy enforcement is incomplete. The
  [product clarification](../reference/overview.md#product-purpose) requires a revised runtime spec;
  candidate two-app acceptance scopes, data topology and editable metadata/schema policy await approval.
  Affected templates/consumer/data provisioning are held, while foundation fixes continue. Whole CI
  and live E2E are not reported passed; the YAML correction is committed in `d2f3c2c`.

- [Zerops production readiness](sprint-2026-09-23-zerops-production-readiness.md) — approved release-readiness sprint for a small internal fleet; platform probes and contract design in progress.
