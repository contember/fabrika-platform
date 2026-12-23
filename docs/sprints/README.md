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

- [Postgres through Hyperdrive on Cloudflare](sprint-2026-12-23-cloudflare-hyperdrive.md) — a contract application on Cloudflare chooses Postgres over its object's SQLite, rewritten from draft PR #85 on today's main, ending in a live deploy.
- [An application on a foreign runtime](sprint-2026-12-15-owned-database-runtime.md) — ADR-0098 built far enough for one opted-in application on a Zerops test installation, behind the proxy and IAM, read by a connector.
- [Platform feedback loops](sprint-2026-11-02-platform-feedback-loops.md) — seven features from [specs](../specs/README.md) that show people and agents what their change did; specs reviewed, starts with the verify-first wave.
- [Provider-neutral core](sprint-2026-10-23-provider-neutral-core.md) — what is the same on every cloud moves out of the provider packages into Control or a neutral library (ADR-0011).
- [Terminals](sprint-2026-10-21-terminals.md) — an enrolled shared computer signs a person in on an application's word, bounded by a ceiling, through the unchanged handoff (ADR-0067).
