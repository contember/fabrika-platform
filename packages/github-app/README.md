# GitHub App repository operations

`GitHubAppClient.create` and `buildGitHubAppManifest` default to `capability: 'source-read'`.
An existing source App is never upgraded implicitly. Builder integrations must explicitly select
`capability: 'builder-write'` in both configuration and the operator-approved manifest. Builder
authority is exactly `contents: write`, `pull_requests: write`, `checks: read`, and `statuses: read`,
with GitHub's optional `metadata: read`. No workflow or repository-administration permission is accepted.

`mintRepositoryToken` continues to request only `contents: read` for one repository. It refuses
broader permissions when the token response includes permissions. Its existing minimal token-response
contract remains supported.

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

- At most 100 exact allowed file paths; ASCII repository paths; no `.git`, traversal, or
  `.github/workflows` paths. Writes add or replace regular UTF-8 files only, with a 64 KiB per-file
  and 256 KiB total changed-content bound. Publication and merge also fetch changed blobs for existing
  commits, verify their sizes, strict base64, UTF-8 text, and Git SHA-1. Allowed-path deletions in existing
  commits count as zero bytes and must be absent from the head tree. Renames, executable files, and
  symlinks are refused. Unchanged inherited files are not fetched or content-validated.
- Responses are bounded to 64 KiB, including streamed bodies; changed-blob JSON responses have a
  separate 96 KiB bound for base64-encoded files of up to 64 KiB. Every request has a timeout and
  caller cancellation. Evidence is limited to 500 check runs and 500 status contexts, with complete
  pagination required. Comparison is limited to 100 commits/files and trees to 1,000 entries.
  Truncated or larger evidence refuses the operation.
- Branch publication requires a direct expected parent, a matching current ref, validated allowed-file
  comparison, and `force: false` for updates. PR creation reconciles existing PRs for the exact branch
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
