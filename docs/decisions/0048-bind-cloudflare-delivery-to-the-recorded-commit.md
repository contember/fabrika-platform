---
id: 0048
title: Bind Cloudflare delivery to the recorded application commit
status: accepted
date: 2026-10-08
---

# 0048 — Bind Cloudflare delivery to the recorded application commit

## Context

Control records a commit A from a webhook. The Cloudflare runner container could clone a branch that
now points to commit B. The runtime release and the Operations source-map scope still name A. A
successful build then reports a release that does not match the deployed code.

The neutral provider contract already resolves an immutable source before Control freezes the run's
release context. Zerops uses it. Cloudflare must use it too, and its container must prove that the
checkout matches before it runs any repository code.

The access surface has the same problem. Without this decision, a Cloudflare application config builds its own
proxy Worker with its own rules, and IAM receives the schema from the runner's outcome. Both are written by
repository code that runs in the container, so the platform enforces what the application reports
about itself ([ADR-0050](0050-approved-access.md)).

## Decision

**Invariant: a successful non-dry Cloudflare run uses one commit for its run identity, verified
checkout, runtime release, source-map scope and contract snapshot.** Unavailable or mismatched source fails before
dependency installation or any repository-controlled command. Nothing falls back to a branch tip.

- The Cloudflare provider implements `resolveSource`. It resolves the run's source to a complete commit
  SHA once, before Control freezes the release context. A recorded commit ID wins over a mutable ref
  and must exist as a commit; a recorded non-commit object fails.
- A webhook or poll run of a branch (`refs/heads/…`) resolves the branch, not the recorded commit, and fails with
  `commit_mismatch` when the branch no longer points at it. The Zerops source check is wider: it checks the branch of
  every run that records a commit, a manual one included. A newer push has a run of its own, so the older one must
  not deploy after it. On Cloudflare a manual run pinned to a commit, and a tag, deploy the recorded commit wherever
  the ref points now.
- The push webhook records the commit an annotated tag points to (`head_commit.id`), because the payload's
  `after` is the tag object, which no commit lookup resolves.
- Ref resolution: qualified heads and tags keep their namespace; a bare name tries the exact branch,
  then the exact tag; an annotated tag is peeled to its commit; the GitHub composition accepts
  complete 40-hex SHA-1 commit IDs.
- Clone authorization (`prepareClone`) only returns a clone URL. It cannot change the selected commit.
- A non-dry `CloudflareRunnerJob.ref` carries that complete commit SHA. The runner refuses any other
  form for a non-dry job.
- The container fetches exactly that object, detaches HEAD on it, and compares HEAD with the expected
  SHA before it installs dependencies. It logs the expected and actual SHA.
- Git credentials go only into the Git child process's environment — never argv, persisted Git
  configuration or a repository-controlled child.
- A dry run of a mutable ref keeps its preview semantics and reports no release.

The runner Worker and its container image are rolled forward before Control, through the operator's CI.
Control does not negotiate a source protocol with them.

### The contract comes from the commit; the platform builds the proxy Worker

- After `resolveSource` pins the commit, Control reads the contract files at that commit and parses
  them statically ([ADR-0005](0005-compile-app-config-to-static-manifest.md)). The run stores the
  result as its snapshot (ADR-0050).
- The deployer builds the proxy Worker from the snapshot's endpoint table. An application config that
  builds its own proxy is refused, and so is a checkout without a contract.
- IAM receives the schema from `approvedSnapshot(app, env)`, never from the runner's outcome.
- The application config is still imported inside the credentialed runner. The checker and the type
  checks therefore stay advisory on Cloudflare until the runner separates a credential-free step.

### Exposure is refused, with no approval path

The provider refuses these on application Workers:

- `routes`;
- any `preview_urls` other than `false`, because Cloudflare enables preview URLs by default;
- any `workers_dev` other than `false`;
- a binding to another application's resources: a binding whose name belongs to another application of
  the installation, checked against Control's registry. A remote name `<env>-<name>` belongs to the
  registered deployment whose `<env>-<app>` is its longest prefix (exact, or followed by `-`). Another
  environment of the same application counts as another deployment (amended by
  [ADR-0086](0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md)).

The provider checks what `wrangler deploy` reads — the wrangler configs oblaka generates — and never the
objects that emitted them, because any binding object can write any key into a config.

An application Worker is therefore reachable only through its proxy Worker's service binding, and that
binding is the authenticated hop ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)). Only CSP
extensions in the contract are approvable ([ADR-0050](0050-approved-access.md)).

What is built (work unit B8): the deployer builds every application's proxy Worker from the runner
image's own copy — from the contract's endpoint table — and writes the contract digest into the application Worker; a config Worker that
binds `APP` is refused; the exposure and name refusals above are checked on the wrangler configs oblaka
generates, before provisioning and again before deploying; Control sends its registry of Cloudflare
deployments with each job. Work unit B6 sends the run's approved access in the job: the deployer builds
the proxy and writes the digest from the approved contract. IAM receives the approved contract's schema,
never a runner-reported one ([ADR-0050](0050-approved-access.md)). Every
framework variable of each generated config must equal the platform's value. Outside Control (a local
deploy) the deployer reads the contract from the checkout with the same static reader.

### On Cloudflare the runner deploy keeps repository code away from the token

Code that holds `CLOUDFLARE_API_TOKEN` can change the deployed proxy Worker, the application Worker and its
exposure directly, past `approvedSnapshot` and past the provider's refusals. A runner deploy builds the commit
without any credential and deploys the build's output without running its code
([ADR-0086](0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md)), so these refusals hold against repository-controlled code there. The token is still
account-wide, and another application's names are refused by a naming rule, not an ownership record
([backlog 86](../backlog/86-a-cloudflare-deploy-holds-the-account-token-beside-the-repositorys-code.md)).

## Consequences

- A moved branch cannot change an already selected deployment or mislabel its release and source maps.
- A run triggered by a push fails when its branch moved before the run resolved its source; the newer push's run
  deploys instead.
- A force-pushed or removed commit is a pre-install failure; the source host need not keep old commits.
- The runner is rolled forward before Control. An outdated runner refuses Control's jobs instead of ignoring what it
  does not know ([ADR-0086](0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md)).
- An agent that edits only the contract cannot change the proxy's endpoint table or the IAM schema of a
  Cloudflare application without the approval of ADR-0050. Before ADR-0086, repository code that used the account
  token could.
- Applications that an agent writes for an inexperienced person should run on Zerops until backlog 86
  lands.
- The Cloudflare build checks are weaker than on Zerops
  ([ADR-0043](0043-validate-and-render-one-zerops-descriptor-meaning.md)): repository code runs next to
  the account token, so a skipped checker is not detected.

Run ownership and how Control applies the runner's outcome follow the lease rules in
[ADR-0044](0044-zerops-delivery-ownership-and-recovery.md), which cover both clouds.

## Alternatives considered

- **Pass the branch alongside the recorded release.** It keeps the A/B race.
- **Trust the requested SHA or the executor's outcome file.** A request is not checkout evidence. An
  outcome written after repository code runs is too late to stop that code.
- **A source-protocol capability handshake** — Control checks the Worker's capability, the Worker checks
  the image's, before any job. It protects mixed-version installations, but costs an authenticated
  admission path across three components for a case that deploy order already prevents.
- **Keep the authored proxy Worker and check its rules against the contract.** Rejected: the check
  would run inside the build the agent controls, and a check that agrees with a widened contract proves
  nothing.
- **An approval path for exposure.** Rejected: a route, a preview URL or a foreign binding reaches the
  application past the proxy, so no contract could describe what it exposes.
- **Make the checks binding on Cloudflare now.** Deferred: the config import holds the account token,
  so repository code could skip any check that runs beside it. A credential-free step comes first.
- **Move Cloudflare onto the Zerops source transport.** It adds a transporter and changes the native
  deployment path without being needed for exact checkout.
