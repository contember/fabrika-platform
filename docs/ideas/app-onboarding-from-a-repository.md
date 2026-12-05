# App onboarding from a repository

The console's new-app form (`packages/dashboard/src/routes/apps/new.tsx`) asks for up to nine fields, and most of
them can be derived. Proposal: start from a repository picker that lists what the installed GitHub Apps can read,
derive what the platform can, and ask the person only for the rest, with the overrides behind an "Advanced" section.

## What each field feeds, and whether it can be derived

The form sends one `register` call (`RegisterAppRequest`, handled by `registerAppUseCase` in
`packages/control/src/api/registry/registration.ts`).

| Field (provider)                       | Feeds                                                                         | Derivable? From what                                                                                                                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| App id                                 | `apps.id`, every coordinate, Zerops service names                             | **Yes.** The repository name, lowercased, every run of other characters turned into `-`; a suffix when the id is taken. Editable inline.                                                                                 |
| GitHub repo URL                        | `apps.repo_url` (normalized), webhook matching                                | **Yes.** The picked repository.                                                                                                                                                                                          |
| Repository access (public/private)     | `resolveInstallationId` → `github_connection_id`, `github_installation_id`    | **Yes.** A repository picked from a connection's list binds that connection. On Cloudflare the "public" option never applies: the provider refuses anonymous reads (`CLOUDFLARE_SOURCE.anonymous: 'refused'`).           |
| Default branch (not in the form)       | `apps.default_branch`, the ref a manual deploy resolves                       | **Yes.** GitHub's `default_branch` of the repository. Neither the form nor `fabrika app register` sends it, so Control stores `main` even for a repository whose default branch is `master`.                             |
| Environment                            | `app_envs.env`; on Zerops the namespace filter and the manifest's coordinates | **Default.** `prod`, as today; an override in Advanced.                                                                                                                                                                  |
| Config path (Cloudflare)               | the artifact envelope `{ configPath }`, the file the runner builds            | **Yes.** The repository tree at the default branch's head: one `fabrika.config.ts` → prefilled; several (a monorepo) → a choice between them; none → the picker marks the repository "no fabrika config" and refuses it. |
| Target envelope (both)                 | `provider_target_json`                                                        | **Already derived.** Cloudflare sends `{}`; Zerops' provider builds it during `prepareRegistration`.                                                                                                                     |
| Deployment namespace (Zerops)          | `namespace_id`, the Zerops project the import goes into                       | **Partly.** Exactly one ready namespace for the environment → preselected; several → a choice; none → the existing "Provision one" link.                                                                                 |
| Built manifest (Zerops)                | the artifact envelope, resource claims, the import document                   | **No, not by Control.** `fabrika app build` evaluates the app's TypeScript, and Control never runs application code (`docs/reference/provider-bundles.md`; ADR-0003: no runner on Zerops). See the Zerops section.       |
| Trigger ref                            | `app_envs.trigger_ref`; push auto-deploys                                     | **Default available, but a choice.** `refs/heads/<default branch>` is the obvious value; today empty means manual-only. Proposed: a checkbox "Deploy on push to `<branch>`", on by default.                              |
| Domain                                 | `app_envs.domain`, the proxy's host                                           | **No.** A person names it. The installation has no apps domain to derive `<app>.<domain>` from. Stays optional in the main section.                                                                                      |
| Public origin                          | `app_envs.public_origin`, Operations monitoring, IAM's dimension requests     | **Yes, from the domain.** `https://<domain>` when a domain is set; an override in Advanced for an origin that differs.                                                                                                   |
| `workerDir`, `buildCmd`, cross-origins | API fields the form does not show                                             | Not shown today; stay API-only.                                                                                                                                                                                          |

## The reduced flow

1. **Pick a repository.** A list grouped by connection (organization or personal account), with a filter box. Each
   row shows `owner/name`, private or public, and the default branch. Repositories that already back an app are
   marked and link to it.
2. **Prefilled form.** Control inspects the picked repository and returns what it found; the form shows:
   - main section: app id (prefilled, editable), domain (optional), "Deploy on push to `<branch>`" (on);
   - on Zerops: the namespace (preselected when there is one) and the manifest step below;
   - Advanced (collapsed): environment, config path (prefilled, a select in a monorepo), public origin, trigger ref
     other than the default branch, and a pasted repository URL for a public repository no connection covers (Zerops
     only; Cloudflare refuses it anyway).
3. **Register.** The same `register` call as today, now with `resolveInstallationId: true`.

On Cloudflare a typical registration is one click on a repository and one on "Register", plus a domain if the app
needs one now.

### What Control needs

- **`source.repositories.list`** (requires `app.manage`, global): for each verified connection, mint an
  installation-wide token with `metadata: read` only and page `GET /installation/repositories`. The token never leaves
  Control. This is a new token shape: every token today is restricted to one repository (`mintToken` in
  `packages/github-app/src/client.ts`); ADR-0029 needs one line for it. For an installation with
  `repositorySelection: 'selected'` GitHub returns exactly the selected repositories, which is the "repos the
  installation can read" the picker should show. Bound the listing (for example 1,000 repositories per connection)
  and say so when it is cut.
- **`source.repositories.inspect`** (requires `app.manage`): for one repository, the default branch, its head tree
  (one repository-scoped Contents-read token, the same as a deploy mints) and from it the `fabrika.config.ts` paths
  and whether `fabrika.contract.ts` and `zerops.yaml` sit at the root. No file contents are read, nothing is evaluated.
- **`register`**: when `defaultBranch` is absent, read the repository's `default_branch` from GitHub instead of assuming
  `main`. Fixing it there covers the console, the CLI and agents in one place; an explicit `defaultBranch` still wins.

The picker shows private repository names to anyone with global `app.manage`; such a person can register those
repositories today, so no new authority is granted. A grant scoped to one application gets no list.

## Zerops: the manifest

The manifest is the one field nobody can derive inside Control. Options, cheapest first:

| Option                                                                                                                                                                                                     | Cost          | Trade-off                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Z1. The console hands off to the CLI.** After the picker, the form shows the prefilled `fabrika app register --app=<id> --repo=<url> --env=<env> …` to run in the checkout; the paste stays in Advanced. | ~0.5 h        | Still a terminal step, but no copy-paste of a JSON document. `fabrika app register` already builds the manifest in memory and registers it.       |
| **Z2. A per-environment manifest committed in the repository** (`fabrika.manifest.<env>.json`), which `inspect` reads.                                                                                     | ~3-4 h        | The app id is baked into a committed file, so a fork or a rename breaks it; the existing descriptor-mismatch check catches a stale one at deploy. |
| **Z3. Control builds the manifest in a Zerops build container.**                                                                                                                                           | ~8-12 h + ADR | A new execution path for application code, against ADR-0003's shape. Not recommended for this card.                                               |

Everything else (picker, id, access, default branch, namespace preselection) works on Zerops as on Cloudflare: the
Zerops provider already binds sources through a connection (`source: { binding: 'connection' }`). The Zerops
installation needs a verified GitHub source connection for the picker to list anything; without one, the Advanced
URL field is the path for a public repository.

## Cost

Elapsed agent time, one PR:

- Control: the two source RPCs, the metadata-only token, tests: ~3 h.
- Console: picker, prefilled form, Advanced section, namespace preselection, Z1 hint: ~2 h.
- Review round and CI: ~1.5 h.
- **Total: ~6-7 h** for Cloudflare plus Z1. Z2 adds ~3-4 h.

Rollout: no generated installation file, no environment variable, no provider state changes; the new RPCs are additive
and Control ships with its console. A release and an installation upgrade go through their own card. GitHub App
permissions do not change (every App holds `metadata: read`).

## Questions for the user

1. **Trigger ref default:** deploy on push to the default branch by default (proposed), or keep manual-only by default?
2. **Zerops manifest:** Z1 (CLI hand-off, proposed), Z2 (committed manifest), or leave the Zerops form as it is?
3. **Domain:** keep it optional on the first screen (proposed), or move it to Advanced?
