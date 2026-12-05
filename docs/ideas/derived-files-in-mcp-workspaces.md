# Derived files in an MCP workspace

A proposal: an MCP author has no shell, so it cannot run `fabrika db codegen`, and a schema-changing migration it
commits fails the build with `schema types are stale`. This draft lays out where the regeneration could happen and
recommends one.

**TLDR.** The file that breaks the build is `src/db/schema.generated.ts`, not `fabrika/migrations.generated.ts`. It must
be correct in the commit itself, because Control's approval reads `src/db/tables.ts` against it, so the build cannot
fix it silently (option C is out). Recommended: the build prints the regenerated file when the check fails, and the
author commits it (D), plus stop committing `fabrika/migrations.generated.ts` on Cloudflare (G): about 5–8 agent hours,
no new orchestration. The cost is one failed stage deploy per schema change. If that is too costly, an MCP tool that runs
codegen on the runner (A) removes it, at about 12–16 hours and a new runner job kind.

## What happens today

Observed in the code at `71411ef4c`:

- `fabrika db codegen --verify` (`packages/cli/src/db.ts`) regenerates `src/db/schema.generated.ts` from
  `db/migrations/` (SQLite in memory on Cloudflare, a migrated Postgres on Zerops) and fails when the committed text
  differs. On Cloudflare the check step runs it last (`runChecks`, `packages/provider-cloudflare/src/provider.ts`); on
  Zerops the build recipe runs it on a throwaway Postgres (`buildSchemaChecksCommand`, `packages/app/src/build-recipe.ts`),
  and the Zerops dev launcher runs it at boot and after `reset_dev`.
- It reads `db/migrations/` directly (`applicationMigrations`, `packages/app/src/build.ts`), not
  `fabrika/migrations.generated.ts`. The application's tests read `db/migrations/` too (`references/tests.md`). A stale
  `fabrika/migrations.generated.ts` therefore breaks nothing: every Cloudflare build rewrites it before `tsc` and the
  bundle. It is drift in the pull request, no more.
- The MCP tools (`packages/control/src/mcp/handler.ts`) read and write files only. Nothing on the MCP path runs the
  application's CLI, so an author can only hand-write `schema.generated.ts`, and `--verify` compares text byte for byte.

Two facts constrain every option:

1. **The approval reads the generated file.** Control's snapshot reads `src/db/tables.ts` with its imports, including
   `schema.generated.ts` (`readTablesDefinition`, `packages/check/src/contract.ts`), through `@fabrika/db`'s one policy
   parse, which checks every policy against the column list: a table the list lacks is refused (`no such table in the
   column list`), a column too, and defaults and `notNull` checks come from it. So the file must be right in the commit
   Control reads. A commit that adds a migration and the policy of its new table, with a stale file, fails at the snapshot
   read, before any build runs.
2. **Only the pinned CLI's output passes `--verify`.** The check runs the application's own `fabrika` binary. Control
   runs the platform's release, and an application may pin an older minor (ADR-0062), so output computed by Control's
   own `@fabrika/db` is not guaranteed to match. Control on Cloudflare is a Worker without `bun:sqlite`, and Postgres
   codegen needs a database.

## Options

|    | Option                                                          | What changes                                                                                                                                                                     | Agent hours           | Main risk                                                                                                                                           |
| -- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| A  | MCP tool `regenerate_files`                                     | Control runs the pinned CLI on the workspace head and commits the result. Cloudflare: a new runner job kind in the build sandbox. Zerops: a launcher command in the dev sandbox. | CF 12–16; Zerops +6–8 | New runner job kind and protocol; runner and Control upgraded together                                                                              |
| B  | `apply_changes` regenerates                                     | As A, triggered by every commit that touches `db/migrations/`                                                                                                                    | A + 3–4               | A runner job takes minutes; `apply_changes` answers in seconds, so the result is a second commit that moves the head under the author               |
| C  | The build regenerates before the tests                          | Run `codegen` (write) instead of `--verify` in the build                                                                                                                         | CF 3–5; Zerops +3–4   | Breaks fact 1: the build would deploy policies parsed against another column list than the one approved; a stale file still fails the snapshot read |
| D  | The build prints the regenerated file                           | When `--verify` fails, the check step runs `codegen` (write) in the build sandbox and logs the whole file; the author commits it with `apply_changes` and deploys again          | CF 3–5; Zerops +2–3   | One failed stage deploy per schema change; a migration and its new table's policy go in separate commits                                            |
| D′ | The build commits the regenerated file                          | As D, but the runner returns the file and Control commits it to the workspace branch                                                                                             | 8–10                  | Plumbing from the build sandbox to Control; the head moves when a run fails                                                                         |
| E  | Repository CI regenerates                                       | A GitHub workflow in the application template commits the file on `fabrika/*` pushes                                                                                             | 2–4                   | `.github/` is protected, so a person adds it to each repository; runs outside the platform; head moves                                              |
| F  | Control computes codegen itself                                 | SQLite codegen inside Control                                                                                                                                                    | 6–10                  | Breaks fact 2; no `bun:sqlite` in the Worker; no Postgres                                                                                           |
| G  | Stop committing `fabrika/migrations.generated.ts` on Cloudflare | Ignore it like `contract.generated.ts`: skill `app-setup.md`, the application template, `examples/app`                                                                           | 1–2                   | None found: no check or test reads the committed copy                                                                                               |

Hours are elapsed agent time including one review round and CI. Each option that changes the runner or Control reaches
an installation only after a platform release and an installation upgrade, which waits on the user.

### A: an MCP tool

The tool takes `workspaceId` and `expectedHeadSha`, regenerates `src/db/schema.generated.ts` (and on Cloudflare
`fabrika/migrations.generated.ts`, unless G lands) with the application's pinned CLI, and commits the changed files as
one commit. On Cloudflare it runs as a runner job without a credential (ADR-0086's build half: clone, frozen install,
`fabrika db codegen`), its output returned through the run's status in R2; on Zerops the dev launcher runs it against its
sandbox database. The author calls it after writing a migration and before writing the policy; one deploy follows.

It is the only option where a schema change costs no failed build. It is also the largest: a job kind the runner does not
have, an outcome field, a Control use case that commits as the workspace, and two provider implementations.

### D: the build prints the file (recommended)

In `runChecks` (Cloudflare), a failed schema check runs the same CLI without `--verify` in the build sandbox and logs
`schema.generated.ts` whole, between two fixed marker lines, before the step fails. The Zerops recipe gets the same
failure branch; it changes no build that passes, so it stays an additive change of the recipe (ADR-0062). The skill and
the MCP instructions tell the author the loop:

1. Commit the migration, without the policy of a new table or column, and `deploy_stage`.
2. The run fails with `schema types are stale`; `get_deployment` shows the regenerated file between the markers.
3. Commit it as `src/db/schema.generated.ts`, then the policy, and `deploy_stage` again.

It uses the pinned CLI, so the text passes `--verify`. The file lands in the author's own commit, so the snapshot and the
pull request see it. It needs no new job, protocol or state. A local author benefits too: the failure shows what changed.

Costs and risks:

- One failed stage deploy per schema change, and the commit order of step 1. An author that commits the policy together
  with the migration gets the snapshot refusal instead, and the skill must name that case.
- The file passes through the run log, which the instructions call untrusted data. It is derived from the workspace's own
  migrations and lands in a commit Control reads as any other, so it grants nothing.
- Size: `get_deployment` returns at most 500 lines per call and pages. A schema file over that is read in pages.

### G: companion

`fabrika/migrations.generated.ts` is the second derived file the brief names. Every Cloudflare build rewrites it, and the
application's tests do not read it, so ignoring it as `contract.generated.ts` is ignored removes it from the MCP problem
without any tool. An existing application keeps its committed copy, which stays harmless.

## Recommendation

D with G. It is the smallest change that makes the MCP path work, it keeps both constraints, and it adds no orchestration.
What would prove it wrong: authors routinely lose more than one deploy per schema change, or misapply the printed file.
Then A is the next step, and D's failure output stays useful beside it.

Open question for the decision: the acceptance criterion reads "builds on Cloudflare without 'schema types are stale'".
Under D the second build passes and the first one fails by design. Only A meets the criterion on the first build.
