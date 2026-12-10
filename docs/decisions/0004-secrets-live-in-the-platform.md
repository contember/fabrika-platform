---
id: 0004
title: App secret values live in the target platform, or in the vault where it has none
status: accepted
date: 2026-07-28
---

# 0004 — App secret values live in the target platform, or in the vault where it has none

## Context

Today fabrika has a `SecretResolver`: given a reference, fetch the value, so the
deploy can **push** it to the target. That is a _read_ seam, and its whole purpose
is transport — get the value from wherever it lives to wherever the app will read
it.

On Zerops the value is **already at the target**. Environment variables — project
level, service level, and secret variants — are a first-class platform feature, and
secret and project variables can change **without a redeploy**
([import reference](https://docs.zerops.io/references/import),
[env variables](https://docs.zerops.io/nodejs/how-to/env-variables)). There is
nothing to transport. A Zerops deploy writes no secret.

Cloudflare has no equivalent the client edits by hand: a Worker secret is uploaded
with the Worker's version at deploy time, so there the value has to come from
somewhere fabrika controls.

The decisive fact is operational, not architectural: **the client has Zerops GUI
access.** They can and will edit a secret there. Any copy fabrika keeps drifts by
construction. The question is not "can we detect drift" but "can we avoid having
something to drift".

## Decision

On Zerops we treat the **platform** as the system of record for secret values, and
store only **references** in fabrika. The Zerops adapter is a thin wrapper over the Zerops
environment-variable API, with **no local copy**.

On Cloudflare the built-in vault holds app secret values: the only app-secret
reference fabrika stores there is a `vault:` ref, minted when a value is written,
and the deploy resolves it into the Worker's secrets.

Either way an app secret enters fabrika as a **value** — no API accepts a
reference — and the installation's provider decides where it lands:
provider-managed storage on Zerops, the vault otherwise. A `dev` environment on Zerops counts as "otherwise": it runs
in Box sandboxes, which have no service variables, so its values are kept in the vault and handed to a sandbox at deploy
([ADR-0049](0049-author-applications-through-mcp-in-control.md) rule 10).

**Invariant: fabrika never writes an app secret to project-level env on Zerops.**
Project-level variables are injected into _every_ service in the project
([import reference](https://docs.zerops.io/references/import)), and one project
holds many apps — a project-level write would hand app A's credentials to app B.
**Service-level only.** No exceptions, no "just this one shared value".

**Where the provider keeps the values, every secret value is per environment.** The `app` scope (one value for all of
an application's environments) has no counterpart there: Control refuses an `app`-scoped value on such an installation
(`secretTarget`, `packages/control/src/api/vault.ts`: a provider-managed value needs an explicit env), even when the
application's only environments are `dev` ones. Its natural home on Zerops, project level, is forbidden above, and with
project per environment ([ADR-0006](0006-zerops-project-topology-is-a-registry-field.md)) no single platform location
spans an application's environments. Control reports which store keeps the values (`InstallationDto.secretValuesKeptBy`,
`provider` or `vault`), and the console offers no value for all environments where it reads `provider`; a console
reading a Control released before the field offers it, and Control refuses it as before.

On AWS (the provider under construction, [ADR-0081](0081-the-aws-provider-calls-aws-without-the-sdk.md)) the platform
holds the values too: **one Secrets Manager secret per application environment**, holding its secrets and managed
credentials as one JSON object. Every deploy writes the run's whole set as a version of its own (its id the run's), and
the run's task definition names each value by JSON key and that version, so ECS injects exactly the run's values at a
task's start. Nothing is merged into an earlier version, so two concurrent deploys write over nothing; `AWSCURRENT`
marks the newest successful run's version for an operator and moves by compare-and-swap. Control creates the secret,
writes versions and moves labels, and is denied every direct read of a value. No role Control writes reads one either,
but an environment's execution role (the applications' ceiling holds the read to `…_execution` by `aws:PrincipalArn`,
and Control may pass such a role to ECS tasks alone); a container Control deploys with that role still receives the
environment's values, as deploying an application does. The secret is encrypted with the AWS-managed
`aws/secretsmanager` key, so KMS separates no application from another; the role's resource scope is the only
boundary. The design, its limits and its cost are in [the AWS provider's design](../ideas/aws-provider.md) ("Secrets:
one Secrets Manager secret per application environment").

The first AWS design wrote one standard `SecureString` parameter in Parameter Store per secret and run. One secret per
environment keeps an environment's values together, versioned by run, and readable in the console as one object; it
costs about $0.40 an environment a month where parameters cost nothing. The platform's own secrets, written once by the
install and each read by one service, stay in Parameter Store.

**Invariant: on AWS every application environment has its own execution role, scoped to its own secret (and the
parameters an earlier release wrote under its own path), its own log group and its own image repository, and its own
task role, which is never the execution role.** One execution role shared by the applications would hand any
application's secrets to a mistake in any other's task definition, the AWS form of the project-level write above. The
provider's ECS client refuses a task role that is the execution role, and a Secrets Manager reference to anything but
one key of one version (`packages/provider-aws/src/aws/ecs.ts`); the step that provisions the roles holds the rest.

## Consequences

Benefits:

- **Drift becomes impossible rather than merely detectable.** There is no second
  copy to disagree with the first.
- **No KEK to lose.** The vault's own documentation says key loss is unrecoverable
  by design; not being on that path is worth something.
- Secrets stay out of the control plane's database dump — though that was already
  true with the vault, so it is a secondary argument, not the reason.

Costs, stated plainly:

- **No secret can be set before the Zerops service exists.** The env API is
  addressed by service. Registration must therefore _provision_ — "register the app,
  set its secrets, then deploy" stops being a valid order.
- **GUI edits fall outside fabrika's audit log.** A client changing a secret in the
  Zerops GUI leaves no trace in fabrika. For an IAM-and-audit product, that is a
  real hole, consciously accepted.
- **No secret is shared across environments on Zerops.** A value every environment needs is set once per
  environment, and rotated once per environment.
- **No rotation history.** The platform stores a current value, not a timeline.
- **On Cloudflare the vault's costs remain** — a KEK whose loss is unrecoverable,
  and a copy of every app secret in the control plane's database (encrypted).
- Whether values can be **read back** from the Zerops API is unknown and changes
  the dashboard UX. _(Answered 2026-08-03: yes — a write-capable token reads the
  plaintext back in `content`. See
  [`../reference/zerops-platform.md`](../reference/zerops-platform.md#verified-live-2026-08-03-account-prg1);
  the consequence for the dashboard UX is still open.)_

## Alternatives considered

- **Keep the vault as the system of record and push values to Zerops on deploy.**
  Rejected: the client has GUI access, so fabrika's copy and the platform's copy
  diverge the first time anyone touches the GUI — and fabrika would then
  "correct" the client's change on the next deploy, silently. Worse, this
  reintroduces a KEK whose loss is unrecoverable, to protect values the platform is
  already storing.
- **Vault as system of record, GUI edits treated as drift and reported.** Rejected:
  it keeps all the costs (KEK, transport, two copies) and buys only _detection_ of
  a problem that the chosen design does not have.
- **Platform of record, plus a cached copy in fabrika for display.** Rejected: a
  cache of a secret is a copy of a secret. It re-creates the drift surface and the
  exfiltration surface to improve a dashboard.
- **Do nothing platform-specific — keep pushing env vars from the vault on
  Cloudflare and mirror that on Zerops.** Rejected for Zerops by the drift argument
  above; kept for Cloudflare, where nobody edits the value outside fabrika.
- **Cloudflare Secrets Store as the Cloudflare system of record.** Rejected: it
  changes every app's code (`env.X` becomes `await env.X.get()`), and fabrika never
  wired a binding for it, so the vault already covers the case.
- **Replicate an `app`-scoped secret to each service that needs it, regardless of topology**, keeping "app scope" a
  fabrika-side concept. Rejected: one write becomes N writes and N places to update on rotation; a value edited in the
  GUI on one service silently diverges from its siblings, and fabrika holds no copy to compare against; and "app scope"
  would mean less on Zerops than on Cloudflare, where the one value is the one every environment reads. Setting the
  value per environment says what the platform holds.
- **Accept caller-supplied references (`env:`, `literal:`).** Rejected: an `env:`
  ref names a control-plane variable that is never set for an app, so it cannot
  deploy, and a `literal:` ref stores the plaintext in the registry row.
