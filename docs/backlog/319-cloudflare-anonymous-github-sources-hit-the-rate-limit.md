---
id: 319
title: An anonymous public GitHub source does not deploy on Cloudflare
blocked-by: []
---

# 319 — An anonymous public GitHub source does not deploy on Cloudflare

**Summary.** A Cloudflare deploy from a public repository with no GitHub connection spends 15 rate-counted anonymous
REST reads for a small application, and more for a bigger one. Cloudflare's shared egress addresses have usually spent
GitHub's 60 anonymous reads an hour already, so the deploy fails. The option is still open: this draft lists the
measurements and the options, with a recommendation.

**TLDR.**

- Measured: one Cloudflare deploy of `contember/fabrika-restore-probe` (18 files) makes **15 counted REST calls**:
  1 to resolve the ref, 14 for the access snapshot. Registration makes 1 more. The count grows with every source file
  the contract reaches and every migration.
- The tarball endpoint, codeload, `raw.githubusercontent.com`, git's `info/refs` and the Atom feeds do **not** count
  against the 60 an hour (measured, `x-ratelimit-used` unchanged). GitHub's own, unpublished limits for anonymous
  traffic still apply to them, and since 2025 it may require authentication for anonymous `git clone`.
- Recommendation: **(a) refuse an anonymous source on Cloudflare**, with a clear message at registration and at deploy.
  It is small, predictable and reversible. (c) is the only option that keeps anonymous deploys, and it still depends
  on GitHub limits that are not published.

## Problem

When an app has no GitHub connection, Control reads its source without a token (`ownerConnectionToken` returns
`undefined` when no connection owns the repository; `packages/control/src/github/connections/credentials.ts`).
GitHub counts anonymous REST calls per source IP address, 60 an hour. Every tenant behind Cloudflare's egress shares
that budget. On a throwaway Cloudflare installation three deploys of the probe app failed with
`GitHub rate limit for anonymous reads reached`, one of them seconds after the hourly reset. That timing suggests other
tenants use up the budget, not fabrika, so fewer calls per deploy would not be enough on their own.

The Zerops path does not have this problem. It reads through the tarball endpoint, which the limit does not count
(ADR-0029, `packages/control/src/github/source/repository.ts`). Cloudflare still uses the per-file REST client.

### Every GitHub read of a Cloudflare deploy from an anonymous source

Measured on 2026-12-05 against real GitHub: the real Control code (`GitHubMetadataClient`, `gitHubCommitSource`,
`readAccessSnapshot`, `readLockfile`) ran from a scratch script with a counting `fetch`. The anonymous
`x-ratelimit-used` went from 34 to 49, matching the 15 calls the script counted.

| Step                                                              | Where                                                               | Endpoint                                          | Counted calls (probe) |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------- | --------------------- |
| Registration probe                                                | `assertAnonymouslyReadable`, `api/registry/registration.ts`         | `GET /repos/…/commits/HEAD`                       | 1 (once per app)      |
| Resolve the ref                                                   | `cloudflareGitHubSource.resolveSource`, `platform-cf.ts`            | `GET /repos/…/commits/{ref}`                      | 1                     |
| Snapshot: the commit and its tree                                 | `gitHubCommitSource.open` → `metadata.commitFiles`                  | `/commits/{sha}`, `/git/trees/{tree}?recursive=1` | 2                     |
| Snapshot: each file the reader asks for                           | `readAccessSnapshot`, `approval/read.ts`                            | `GET /contents/{path}?ref={sha}`, one per file    | 11                    |
| Lockfile, read a second time (not cached)                         | `readLockfile`, called from `readAtCommit` in `approval/publish.ts` | `GET /contents/bun.lock`                          | 1                     |
| Protected environment only: manual run, or a non-person's request | `assertManualCommitReachable`, `requestedCommit`                    | `/compare/…`, `/commits/{sha}`                    | +1 to +2              |
| Trigger poll                                                      | `github/triggers/poll.ts`                                           | `github.com/…/commits/{branch}.atom`              | 0 (not REST)          |
| Checkout in the runner container                                  | `runner-container/src/runner.ts`                                    | `git fetch --depth=1` over HTTPS                  | 0 (not REST)          |

So one deploy costs **15 counted calls** (16 the first time, with registration). The 11 file reads are the probe's
lockfile, its one migration, the contract, `package.json`, `tsconfig.json` and the six `src/` modules the contract
imports. A contract that declares `sql` also reads every `src/` file with SQL statements. A production application
has tens of such files.

### What the other endpoints count against

Measured with `curl` from one address, `GET /rate_limit` read before and after each request:

- `api.github.com/repos/…/tarball/{ref}` answers a 302 to codeload with `x-ratelimit-used: 0`. Neither the branch nor
  the sha form spent a call.
- `codeload.github.com/…/tar.gz/{ref}`, `raw.githubusercontent.com/…/{sha}/{path}`,
  `github.com/….git/info/refs?service=git-upload-pack` (it resolves a ref without REST) and the Atom feed: none spent
  a call, and none sends rate-limit headers.
- GitHub said in May 2025 that it would tighten limits for anonymous HTTPS clones, anonymous REST and
  `raw.githubusercontent.com` downloads, and it publishes no numbers. Later reports, from secondary sources, say that
  under unusual traffic it may answer an anonymous clone or fetch with 401. Cloudflare's shared egress is the kind of
  source those protections target. **Not measured:** whether codeload, raw or `git fetch` refuse requests from a
  Worker's or a container's egress address.

## Options

### (a) Refuse an anonymous source on Cloudflare

Registration (`register`, `apps.update` with a new repository) on Cloudflare requires a connection whose installation
covers the repository. Without one it answers 409: "a Cloudflare installation deploys only from a repository a GitHub
App connection covers: connect the GitHub App for `<owner>` in Settings → Source". The same message replaces the rate
limit error at deploy for an app registered before the change.

- **Cost:** about 2–3 h including review and CI. A provider capability (for example
  `ControlProvider.sources.anonymous: false`) in `@fabrika/provider-contract`, because core never branches on the
  provider id. One check in registration and in `resolveSource`. The ADR-0029 rewrite ("a fresh installation starts
  anonymous and deploys public repositories" becomes Zerops only) and tests.
- **Risk:** low and reversible. It removes a capability. A fresh Cloudflare installation deploys nothing until someone
  creates a connection. A public repository of an account the operator cannot install an App on (a third party's) can
  no longer be deployed on Cloudflare. ADR-0025 says the operator deploys their own applications, so this case is
  rare.
- **Upgrade path:** an existing app registered anonymously keeps its row, and its next deploy fails with the new
  message before any provider step. No data migration.
- **Acceptance evidence:** on a Cloudflare test installation, the console's register form refuses an anonymous public
  repository with the message (screenshot).

### (b) Read public repositories with a token

Use an installation token from any connection of the installation for public reads. GitHub counts its calls against
that installation (5,000 an hour or more), not against the IP address.

- **Cost:** about 4–6 h, plus a live check. Today a repository-scoped token is minted, and GitHub refuses that for a
  repository the installation does not cover. (b) needs a token scoped to a repository the installation does cover,
  with `metadata: read`, used only in Control to read a public repository outside the installation. Whether GitHub
  accepts such a token for public data of another account is **not verified**: it needs a check with a real App.
- **Risk:** medium. The installation still needs at least one connection, so a fresh installation behaves as under (a).
  Most of the scope is (a) plus a new token rule that ADR-0029 must justify. The runner's clone stays anonymous: handing
  a token for another repository to the build container would widen what a build can read, so the 401 risk of
  anonymous `git fetch` remains. A personal access token is out: ADR-0029 never asks for one.

### (c) Read through the tarball on Cloudflare too, with a cache

Do on Cloudflare what Zerops does. Resolve the ref with a tarball pass (the pax header names the commit) and read the
snapshot from one archive pass (`archiveCommitSource`). Neither spends a counted call. Optionally keep the archive in
R2 by commit, and let the runner unpack it instead of running `git fetch`, so GitHub is read once per commit.

- **Cost:** about 8–14 h. `archive.ts` and `repository.ts` are process-only today (they use `node:crypto` and Bun's
  streams through `pullThrough`). They would have to run in the Worker, within its CPU and memory limits, for an
  archive of up to 512 MiB, or the runner would have to do the pass. The R2 cache and a runner that checks out from it
  add about 4–6 h more, and they change the checkout check in `runner.ts`.
- **Risk:** medium to high. It moves the dependency from a published limit to unpublished ones: codeload and git from
  Cloudflare's egress addresses are the traffic GitHub's anonymous protections target. A Worker that would check this
  (request codeload and `info/refs` from Cloudflare and record the answers) has not been deployed. That check comes
  first if (c) is chosen. The protected-environment steps (`compare`, `commits/{sha}`) still spend 1–2 counted calls.
  The registration probe would move to `info/refs`.
- **Gain:** anonymous public sources keep working, and the Cloudflare and Zerops source paths become one.

### Not enough alone: fewer calls

Reading the lockfile once and caching tree reads per commit would bring the probe from 15 calls to 14, and a commit
deployed again to fewer. It helps nothing when other tenants have already used up the budget, which is what the failure
right after the reset shows.

## Recommendation

**(a).** It meets the criterion by refusing, cheaply, with a message that names the fix. It matches who fabrika is for:
the operator's own applications, which on Cloudflare already have a connection for push webhooks and private
repositories. (b) costs more, still needs a connection, and leaves the anonymous clone in place. (c) is the right
direction if anonymous public sources on Cloudflare matter. It is the bigger change, and it relies on limits GitHub
does not publish. If (c) is wanted later, (a) does not block it: the capability flag is turned back on.

What would prove (a) wrong: operators who need to deploy third-party public repositories on Cloudflare without
installing an App. Then go with (c), starting with the codeload and `info/refs` check from a Worker.

## Touch points

- (a): `packages/provider-contract` (the capability), `packages/provider-cloudflare` (declares it),
  `packages/control/src/api/registry/registration.ts` (`assertAnonymouslyReadable` and the app update path),
  `packages/control/src/platform-cf.ts` (`resolveSource` message), `docs/decisions/0029-github-app-sources.md`,
  the console's register form (it shows the 409).
- (b): `packages/control/src/github/connections/credentials.ts`, `packages/github-app` (token minting), ADR-0029.
- (c): `packages/control/src/github/source/*`, `packages/control/src/platform-cf.ts`,
  `packages/runner-container/src/runner.ts` (checkout from an archive), ADR-0029.
