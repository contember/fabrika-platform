---
id: 0014
title: Model deployment namespaces as provider-owned placement boundaries
status: accepted
date: 2026-10-08
---

# 0014 — Model deployment namespaces as provider-owned placement boundaries

## Context

ADR-0006 made Zerops project placement registry data instead of a code-level
constant. That permits several apps to target one project, but repeats the
project coordinate in every app environment and leaves the shared placement
itself unmanaged. The control plane cannot provision or reconcile the project's
proxy, identify infrastructure shared by its apps, or prevent one app import
from overriding another app's service.

ADR-0011 moved provider semantics behind statically composed provider bundles.
A placement abstraction therefore belongs in the open provider contract, while
its topology, target data, and lifecycle remain provider-owned.

Zerops projects are network and failure boundaries. Every service in one project
shares its private network, project resources, and `corePackage`. Separating
every app maximizes isolation but costs more; sharing a project reduces cost but
makes its apps one network trust domain. Operators need both choices without
leaking Zerops project concepts into the neutral control core.

Some shared projects also need one PostgreSQL service. Zerops supplies its
connection credential through a service-variable reference. Fabrika can safely
let apps consume that reference, but it cannot claim per-app database isolation
unless it also brokers databases, users, credentials, rotation, and deletion.

Applications on the contract framework ([ADR-0012](0012-fabrika-app-runtime.md))
keep their tables in this database and run their migrations from their own
container, because Control cannot reach a namespace's Postgres: Zerops projects
share no private network. The framework's data layer scopes every query an
application makes, but it runs inside the application process. It does not stop
one application from reading another application's tables with the shared
credential.

## Decision

We will model a deployment namespace as one provider-owned placement boundary.
The neutral control plane stores its identity, logical environment, provider,
ownership policy, provider target envelope, lifecycle state, and generic
resource claims. A provider may expose namespace normalization, provisioning,
and reconciliation capabilities. Providers that do not need namespaces remain
valid provider bundles without that capability.

On Zerops, one deployment namespace maps to exactly one project and owns exactly
one `proxy` service. All app environments assigned to it use the same logical
environment and provider. The `platform` project is not a deployment namespace;
global IAM, control, their database, and run storage remain outside this model.

Namespace assignment is registry data, not app source configuration. An app
environment may join a shared namespace or an exclusive namespace reserved for
that app. A successful deployment fixes the assignment. Moving deployed
services or data requires an explicit migration workflow and cannot be expressed
as an ordinary namespace update. Deleting the environment ends its assignment,
and an environment created again under the name assigns a namespace afresh.
Deleting it releases its resource claims, which the provider allows only once
the claimed services are gone; while any still exists, the deletion is refused. A `cheap` namespace's shared `postgres` is the
namespace's, not the environment's, so the application's schema stays in it: an
environment created again in another namespace starts on an empty database, and
one created again in the same namespace finds the old schema. Carrying that data
over is the operator's step (a dump and a restore).

We will offer `cheap`, `mid`, and `full` as Zerops operator presets that resolve
to explicit placement, exclusivity, and resource policy. They are compositions,
not a closed enum in the provider-neutral contract:

- **Cheap:** several apps share a namespace, its proxy, and one namespace-owned
  `postgres` service. Each app owns its runtime services.
- **Mid:** several apps share a namespace and its proxy. Each app owns
  deterministically prefixed runtime and database services.
- **Full:** one namespace is exclusive to one app. It contains the namespace
  proxy and only that app's services; app service names need not carry a
  shared-namespace prefix.

The namespace owns its proxy and every shared infrastructure service. App
manifests may reference namespace-owned services but may not declare, mutate, or
delete them. Each app environment owns claims for its provider resources.
Claims survive removal from a later manifest. Control releases an app
environment's claims only when the provider's read-only `claimedResources`
check confirms every claimed resource gone, because a freed name over a live
service would let the next application adopt it with its old secrets. Deleting
the environment or its application does that release first and is refused when
it cannot; `namespaces.releaseClaims` does it alone for an environment that
stays. A release that frees only confirmed-gone names makes nothing adoptable,
so the delete needs only its own `app.manage`; the standalone release keeps
`namespace.manage`. Deleting the resources stays with the operator
([ADR-0034](0034-the-control-plane-creates-the-projects-it-owns.md)); the
procedure is in `docs/reference/deployment-namespaces.md`. Shared namespaces require deterministic app
prefixes so ownership can be validated before any provider mutation.

**Invariant:** a Zerops namespace owns exactly one project and exactly one
reserved `proxy` service.

**Invariant:** an app import must not declare or override a namespace-owned
service or a provider resource claimed by another app environment.

**A cheap namespace is one trust boundary between its applications.** All
assigned apps share the physical PostgreSQL service and its platform-issued
connection credential, so one application can read another's tables. Fabrika
does not create per-app databases, users, or credentials and does not promise
schema-level isolation. Apps consume `${postgres_connectionString}` directly
through Zerops service-variable resolution. Migrations run with the same
credential as the runtime, through `fabrika db migrate` in the application's
`run.initCommands` ([ADR-0017](0017-service-owned-postgres-migrations.md)).

**An application that must be isolated from other applications goes to an
exclusive namespace.** Per-application Postgres roles and row-level security are
the later hardening step; this decision does not take it. The code does not
generate the migration command yet (part A, work unit A9; part B, work unit B7).

**Invariant:** Fabrika never resolves, persists, or logs the shared PostgreSQL
connection value, and never copies it into project-level environment variables.

The two paragraphs above on the shared credential are about Zerops, whose platform issues it. On Azure a cheap
namespace has one PostgreSQL server of its own as well, made with the first application that needs a database, but no
platform issues its credential: Control derives the administrator's password from a key in its vault and stores it
nowhere. An application gets a schema and two roles of its own in that server, and its serving process holds the
runtime role's credential alone (ADR-0017). Its migration job, which runs the application's own image, holds the
administrator's, and with it the reach to every schema of the server. So the namespace is still the trust boundary.

Failure boundaries follow ownership:

- A namespace proxy failure affects every app in that namespace.
- A cheap namespace PostgreSQL failure or credential rotation affects every app
  that consumes it.
- An app-owned runtime or mid/full database service failure remains app-owned,
  although apps in a shared Zerops project still share its network and project
  resource boundary.
- A full namespace isolates project network, capacity, and proxy failures from
  every other app namespace.
- The separate `platform` project remains available to reconcile an app
  namespace failure.

Existing Zerops environment rows will migrate once by grouping their provider
targets by project ID. Project and proxy coordinates then live in the namespace
target; the app target retains only app-specific coordinates. The migration
must reject inconsistent groupings rather than guess ownership. There will be
no dual-read compatibility path for the old envelope. Automatic project
deletion, claim release, and data movement are not part of namespace
reconciliation.

## Consequences

- Project placement, proxy initialization, shared resources, and app assignment
  gain one lifecycle and one provider-owned target.
- The neutral control core can support namespaced providers without naming
  Zerops or constraining future providers to the three Zerops presets.
- Shared-project deploys can validate resource ownership before an import with
  `override: true` reaches Zerops.
- Cheap is materially cheaper but intentionally has the broadest network,
  proxy, database, and credential blast radius. Its applications trust each
  other with their data, and the namespace choice must say so to the operator.
- HTTP between applications still passes the proxy: the proxy secret per
  application and environment refuses a direct dial
  ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)). The shared
  boundary is the database and the network, not the application's endpoints.
- Mid isolates physical database services, but does not create a network
  boundary between apps in the shared project.
- Full has the clearest isolation and simplest ownership rules, at the cost of a
  project and proxy per app.
- Operators cannot move a deployed app by editing its namespace. A future
  workflow must copy data, switch domains, and retire the old services.
- Namespace adoption and reconciliation must validate reserved services and
  claims. They must fail closed when existing project state cannot be assigned
  safely.
- Per-app database/user brokerage inside a shared PostgreSQL service remains a
  separate feature requiring its own secret and data lifecycle.

## Alternatives considered

- **Keep project IDs duplicated in app targets.** Rejected because the control
  plane cannot own, provision, or reconcile the shared proxy and resources, and
  cannot attach authoritative cross-app claims to the placement boundary.
- **Put `cheap | mid | full` in the neutral provider contract.** Rejected because
  these names describe Zerops cost and isolation compositions. Another provider
  may expose different placement and resource policies.
- **Always use one project per app.** Rejected because it removes the requested
  lower-cost shared-project options. Full remains available when its stronger
  boundary is worth the cost.
- **Use one project for all environments or include the platform project.**
  Rejected by ADR-0006's stage/production and recovery-boundary analysis.
  Namespaces may share apps only within one logical environment.
- **Broker one database and user per app inside shared PostgreSQL.** Deferred
  because safe provisioning also requires credential storage, rotation,
  backup/restore, and deletion semantics. Cheap instead names its shared
  credential trust boundary explicitly.
- **Separate migration and runtime credentials, or row-level security, in a
  cheap namespace.** Deferred with per-app roles. Both need brokered Postgres
  roles, and an exclusive namespace already gives isolation to the applications
  that need it.
- **Run application migrations from Control.** Rejected: Control cannot reach a
  namespace's Postgres, because Zerops projects share no private network.
- **Copy the shared connection string through Fabrika.** Rejected because Zerops
  already resolves service-variable references and ADR-0004 forbids Fabrika
  from becoming a second store for platform-managed secret values.
