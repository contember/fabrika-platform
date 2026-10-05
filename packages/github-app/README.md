# GitHub App repository operations

`GitHubAppClient.create` and `buildGitHubAppManifest` default to `capability: 'source-read'`.
An existing source App is never upgraded implicitly. Builder integrations must explicitly select
`capability: 'builder-write'` in both configuration and the operator-approved manifest. Builder
authority is exactly `contents: write`, `pull_requests: write`, `checks: read`, and `statuses: read`,
with GitHub's optional `metadata: read`. No workflow or repository-administration permission is accepted.

`mintRepositoryToken` continues to request only `contents: read` for one repository. It refuses
broader permissions when the token response includes permissions. Its existing minimal token-response
contract remains supported.

## Immutable workspace reads

`GitHubAppClient.mintReadRepositoryClient(input: GitHubReadRepositoryRequest)` returns
`Promise<GitHubReadRepositoryClient>`. Supply `installationId`, `repositoryId`, `owner`,
`repository`, and optional `signal`. The factory verifies the repository installation and
mints `{ repository_ids: [repositoryId], permissions: { contents: 'read' } }`. It requires
the response to bind the exact repository ID, owner/name, and read-only permission profile.
Both source-read and builder-write Apps can use it. The returned object exposes only reads,
and retains its token privately through the existing repository transport.

```ts
readRef(branch: string, signal?: AbortSignal): Promise<GitHubRef | null>
readCommit(sha: string, signal?: AbortSignal): Promise<GitHubCommit>
readTree(commitSha: string, directory?: string, signal?: AbortSignal): Promise<GitHubTreeListing>
readFiles(commitSha: string, paths: readonly string[], signal?: AbortSignal): Promise<GitHubFileRead>
```

- Resolve a branch with `readRef`, then pass its full lowercase 40-character SHA to all
  snapshot reads. Results include the verified `commitSha` and root `treeSha`.
- `readTree` lists up to 100 immediate children, sorted by repository-relative path.
  Omit `directory` or use `''` for the root. Entries retain Git `sha`, `type`, `mode`, and
  blob `size`. Symlinks, executables and gitlinks are visible as metadata, never followed.
  Missing or non-directory listing targets fail.
- `readFiles` accepts 1–100 unique paths. It returns `files` with `path`, `blobSha`, `size`
  and UTF-8 `content`, plus explicit `missingPaths`. File results and missing paths each
  retain request order. Files are limited to 64 KiB each and 256 KiB combined, with all
  advertised sizes checked before any blob download. Only regular `100644` files qualify.
  Binary controls, invalid UTF-8/base64, size mismatches and blob SHA-1 mismatches fail.
- Both operations fetch one commit and non-recursive trees along requested paths only.
  Directory trees are memoized by immutable SHA within each call. Unselected descendant
  metadata and blobs are never downloaded, so repository-wide file counts do not limit
  targeted reads. Each visited directory is capped at 1,000 immediate entries and 1 MiB
  of JSON; a returned listing is still limited to 100 children. Truncated, duplicate,
  structurally inconsistent or oversized trees fail rather than becoming partial results.
- Each call permits at most 128 total requests (commit, trees and blobs combined), 2 MiB
  of aggregate commit/tree response bytes, and paths of at most 16 components. These
  independent limits bound branching traversal as well as depth. At most 100 selected
  blobs are fetched, each capped at 96 KiB of JSON. Commit metadata retains its 64 KiB
  response cap. Exceeding any budget fails the whole read, with no partial result.
- Paths support up to 1,024 characters, including Unicode, brackets and dollar signs.
  Whitespace, controls, unpaired surrogates, backslashes, colons and percent signs fail. Traversal and case-insensitive
  `.git` components fail, including in returned trees. Read-only inspection permits
  `.github/workflows`; the write-path prohibition is unchanged. A child of a symlink,
  executable, gitlink or regular file fails rather than being reported as a missing file.
- Every request retains transport timeout, cancellation, token-expiry checks, disabled
  redirects and sanitized errors. No read auto-retries. Invalid caller input and decoded
  evidence use the existing generic configuration/response errors; transport refusals and
  unsupported content use `GitHubRepositoryError`.

Source owns actor authorization and connection lifecycle checks before calling this factory.
The read client does not depend on a write allowlist or grant write authority.

## Builder API

`GitHubAppClient.mintBuilderRepositoryClient(input: GitHubBuilderRepositoryRequest)` returns
`Promise<GitHubBuilderRepositoryClient>`. The input includes `installationId`, `owner`, `repository`, `repositoryId`,
exact `allowedPaths`, and optional `signal`. Minting verifies the authenticated App, the repository's
installation, its approved grant, and the returned token's exact permission and one-repository scope.
The write token stays in a native private field and is not returned or serialized.

| Method                 | Input                                                           | Output                               |
| ---------------------- | --------------------------------------------------------------- | ------------------------------------ |
| `readRef`              | `branch: string, signal?: AbortSignal`                          | `Promise<GitHubRef \| null>`         |
| `readCommit`           | `sha: string, signal?: AbortSignal`                             | `Promise<GitHubCommit>`              |
| `readCheckEvidence`    | `sha: string, signal?: AbortSignal`                             | `Promise<GitHubCheckEvidence>`       |
| `readPullRequest`      | `number: number, signal?: AbortSignal`                          | `Promise<GitHubPullRequest>`         |
| `createCommit`         | `GitHubCreateCommitInput`                                       | `Promise<GitHubCommit>`              |
| `createBranch`         | `GitHubCreateBranchInput`                                       | `Promise<GitHubRef>`                 |
| `updateBranch`         | `GitHubUpdateBranchInput`                                       | `Promise<GitHubRef>`                 |
| `reconcilePullRequest` | `GitHubPullRequestIdentity`                                     | `Promise<GitHubPullRequest \| null>` |
| `createPullRequest`    | `GitHubCreatePullRequestInput`                                  | `Promise<GitHubPullRequest>`         |
| `mergePullRequest`     | `GitHubMergePullRequestInput`                                   | `Promise<GitHubPullRequest>`         |
| `reconcileMerge`       | `number: number, expectedHeadSha: string, signal?: AbortSignal` | `Promise<GitHubMergeReconciliation>` |

The concrete input and output contracts are exported from `src/index.ts` and defined in
`src/repository-types.ts`. Mutation inputs never accept URLs, headers, or credentials.

## Source-owner integration

1. Keep actor authorization, installation policy, connected-repository selection, required-check
   selection, and audit ownership in the source/control use cases. This generic client owns only
   GitHub protocol validation and repository credential confinement.
2. Persist an immutable intent before a mutation: connection/installation/repository, exact paths,
   UTF-8 contents, parent/head/base SHAs, commit author with a stable ISO timestamp, PR branches,
   and exact required check names. Pin check-run requirements to GitHub App IDs.
3. Mint a short-lived builder repository client for that intent. Continue to use
   `mintRepositoryToken` for deployment downloads and source reads, including on a builder-enabled App.
4. Create the immutable tree/commit, publish a fenced branch, then create/reconcile the PR.
   Commit timestamps and authors are explicit so repeating the same intent produces the same object.
5. Before merging, supply the expected head/base SHAs and all required checks. Missing, duplicate,
   pending, skipped, neutral, or unsuccessful required evidence refuses the merge. GitHub retains
   enforcement of repository rules, protections, review requirements, and enabled merge methods.
6. Handle `GitHubRepositoryError.outcome === 'unknown'` by reading/reconciling first. Never report a
   lost response as a clean failure. Ref reads, PR reconciliation, and merge reconciliation support
   recovery. Repeating deterministic immutable-object creation is safe. No mutation auto-retries.

Source identity codecs must preserve the approved permission union rather than synthesizing a
read-only identity from a write-enabled App. The credential connection must persist an explicit
capability and pass it to the App-client factory. Legacy credentials remain source-read.

## Bounds and concurrency

- At most 256 exact allowed file paths; no `.git`, traversal, or
  `.github/workflows` paths. Writes add or replace regular UTF-8 files only, with a 64 KiB per-file
  and 256 KiB total changed-content bound. Publication and merge also fetch changed blobs for existing
  commits, verify their sizes, strict base64, UTF-8 text, and Git SHA-1. Allowed-path deletions in existing
  commits count as zero bytes and must be absent from the head tree. GitHub-detected renames require
  both distinct old and new paths in the exact allowlist, without collisions with other changed paths;
  the old path must be absent from the head tree. Executable files and symlinks are refused.
  Unchanged inherited files are not fetched or content-validated. Diff admission uses the bounded
  non-recursive snapshot traversal for exact changed/deleted paths and both rename endpoints. A
  directory at a deleted or renamed-away path is not absence. The snapshot's head tree must match
  the comparison's head tree. Write admission permits 384 verification requests: up to 256 distinct
  blob reads plus 128 commit/compare/tree metadata requests. The metadata sublimit independently
  bounds directory traversal. Aggregate metadata stays capped at 2 MiB and paths at 16 components;
  public snapshot reads retain their 128-total-request limit. A previously read commit
  is charged one request and its full 64 KiB response allowance. Identical blobs are fetched once,
  but every changed file still counts toward the total content bound.
- Responses are bounded to 64 KiB, including streamed bodies; changed-blob JSON responses have a
  separate 96 KiB bound for base64-encoded files of up to 64 KiB. Every request has a timeout and
  caller cancellation. Evidence is limited to 500 check runs and 500 status contexts, with complete
  pagination required. Comparison is limited to 100 commits and 256 changed files. Visited
  directories are limited to 1,000 entries. New-commit verification uses the same non-recursive
  path traversal, rooted at the newly created tree SHA before a commit exists. It verifies every
  put's regular-file mode, byte size and content SHA, and every deletion's absence. Since creation
  downloads no blobs, it uses the write metadata sublimit of 128 requests and the 2 MiB metadata
  budget, reserving the parent read and both mutations at their full response
  allowances (64 KiB, 1 MiB, 64 KiB); remaining tree responses consume the shared balance.
  Truncated or larger evidence refuses the operation.
- Branch publication requires a direct expected parent, a matching current ref, validated allowed-file
  comparison, and `force: false` for updates. Initial branch creation also permits the exact expected
  base commit, without a changed-file comparison; the base ref must still match before creation.
  An existing branch at the requested SHA is a successful replay. PR creation reconciles existing PRs for the exact branch
  pair and head before creating; multiple matches refuse the operation.
- Merge verifies PR identity, current refs, allowed-file comparison, and checks, then sends GitHub's
  atomic head-SHA precondition. It verifies the resulting merged PR and merge SHA after success.
- GitHub REST does not provide an atomic base-ref precondition or a compare-and-swap expected-old
  ref field. Base checks and custom check evidence are preflight observations. GitHub protections
  remain the final concurrent enforcement mechanism. Non-force direct-parent updates reject competing
  divergent heads, but do not provide full compare-and-swap against concurrent ancestor rewinds.
- Reads after an unknown outcome are observations, not proof that an in-flight server operation can
  never finish. The source owner must serialize intent execution and preserve ambiguous state until
  reconciliation settles it. PR branches should be unique per intent; closed/reused branch pairs
  intentionally fail conservatively when reconciliation cannot identify one PR.
- This package is validated with fixture transports. No live GitHub mutation is needed for its tests.
