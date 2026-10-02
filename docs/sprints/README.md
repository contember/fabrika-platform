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

- [Zerops production readiness](sprint-2026-09-23-zerops-production-readiness.md) — approved release-readiness sprint for a small internal fleet; platform probes and contract design in progress.
