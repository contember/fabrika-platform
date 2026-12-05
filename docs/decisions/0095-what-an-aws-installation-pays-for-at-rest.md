---
id: 0095
title: What an AWS installation pays for at rest
status: proposed
date: 2026-12-05
---

# 0095: What an AWS installation pays for at rest

## Context

A test installation of the AWS provider in eu-central-1, running almost nothing, cost about 100 USD a month. Its
fixed costs, as measured on the account's bill:

| Item                                              | USD a month |
| ------------------------------------------------- | ----------: |
| Two Application Load Balancers                    |         ~39 |
| Ten public IPv4 addresses (~3.65 each)            |         ~36 |
| RDS for PostgreSQL, `db.t4g.micro`, 20 GB gp3     |         ~17 |
| The installation's CloudTrail trail, a second one |        6–10 |
| **Total**                                         |    **~100** |

Each of those is there for a reason, written down where it was decided:

- **Two balancers** ([the AWS idea](../ideas/aws-provider.md), step 11, decided 2026-11-26; `installation/balancers.ts`,
  `installation/network.ts`). The platform (IAM, Control, Operations, the platform proxy, the database) lives in a VPC
  of its own, with no route to the applications' VPC, and has a balancer of its own there. Control's role creates the
  applications' ECS services, and ECS joins a service's tasks to whatever target group the service names, with ECS's
  own role: no condition key of Control's policy names a target group. In one VPC, a Control role used against its code
  could so join an application's task to the platform proxy's target group, and the balancer would send it a share of
  IAM's, Control's and Operations' requests: sign-ins, tokens, the console. The platform's target group in the
  platform's VPC, where no application task has an address, closes that. The split also keeps the platform's security
  groups out of the task runner's reach and the database out of the applications' network.
- **A public IPv4 address per task** (`network.ts`). Every Fargate task pulls its image from ECR and writes CloudWatch
  Logs, and IAM, Control and the proxies reach the internet (GitHub, mail, OIDC issuers). A public address is the
  cheapest way out for a handful of tasks; a NAT gateway costs more until about ten.
- **The installation's own CloudTrail trail** (ADR-0094; `installation/ceilings.ts`). Every management event of every
  region, with log file validation, into a bucket the platform's roles cannot empty. The account's first trail of
  management events costs nothing but its bucket; every further copy is charged per event (2 USD per 100,000). The test
  account already had a trail, so this one was the paid copy, and so it is in most accounts an operator would use.
- **The database**: `db.t4g.micro` is already the smallest Graviton class, and 20 GB the smallest gp3 volume.

## Decision

1. **The installation's own CloudTrail trail is a choice the install must name, with no default.** `--cloudtrail=on`
   (`FABRIKA_AWS_CLOUDTRAIL`) adds the trail and its bucket to the ceilings stack, as before; `--cloudtrail=off` leaves
   them out, and the account's own trail (or its organization's) is the record of what happened in the account. Off
   saves money only where such a trail exists. In an account with none, which the operator guide's dedicated account
   usually is, the installation's trail is the account's first and costs only its bucket, while off would leave only
   CloudTrail's event history. The operator knows which account it is; the install refuses to start until the choice
   is named.
2. **The platform's boundary protects every trail of the account, not the installation's alone**, and every CloudTrail
   Lake event data store: no platform role, the sidecar workflow's deployer included, stops, deletes or changes one.
   An installation that relies on the account's trail has it out of the platform's reach. The account trail's bucket,
   whose name the installation does not know, is the operator's to protect: in another account, or in the service
   control policy the operator guide gives.
3. **The two balancers stay.** One shared balancer would save about 27 USD a month (one balancer's hours, ~19.7, and
   its two addresses, ~7.3) and give up the boundary above; see the alternatives.
4. **A public address per task stays.** None of the ways to fewer addresses is cheaper for a small installation, or
   each needs a live account to settle first; see the alternatives.

What it costs, at the same prices:

| Item                                    |   Before | After (a new install) |
| --------------------------------------- | -------: | --------------------: |
| Two Application Load Balancers          |      ~39 |                   ~39 |
| Ten public IPv4 addresses               |      ~36 |                   ~36 |
| RDS `db.t4g.micro`, 20 GB               |      ~17 |                   ~17 |
| The installation's own CloudTrail trail |     6–10 |                     0 |
| **Total**                               | **~100** |               **~92** |

"After" is an install with `--cloudtrail=off` in an account whose own trail already records it, as the test account's
did. An installation that names `--cloudtrail=on` in an account without another trail pays only for its bucket, cents a
month, so it costs about 92 as well. Fargate, logs, S3 and traffic come on top and grow with what runs.

## Consequences

- Every install names `--cloudtrail`; an upgrade keeps the record's choice. The operator guide's install step and "Keep
  the audit trail out of reach" say when to choose which, and the run says which record it relies on.
- **What `off` gives up where no other trail records the account:** everything older than 90 days, which is the window
  for showing who touched the audit sink (ADR-0094's guarantee against IAM's own operators); the digest-validated copy
  (`aws cloudtrail validate-logs`); and one place to query, since event history is searched region by region. Where
  the account's own trail records it, `off` gives up nothing of that, except that the platform's boundary cannot keep
  the platform's roles from that trail's bucket, whose name the installation does not know.
- The ceilings change for every installation (the trail deny now names `trail/*` and `eventdatastore/*`), so the release
  that carries this stops the sidecar workflow once and is applied with the operator's own credentials, like any
  release that changes the ceilings.
- **How an existing installation converges on upgrade:**
  1. _Generated files_: the ceilings stack is rewritten by `upgrade` (the operator's run). An earlier install's record
     has no `cloudTrail`, which reads as on (every earlier release made the trail), so the template keeps the trail and
     its bucket, and only the boundary's trail deny widens. No other stack changes.
  2. _Environment variables_: none added, renamed or removed.
  3. _Provider state_: the trail and its bucket stay as they are. An upgrade with `--cloudtrail=off` deletes the trail
     (CloudFormation) and leaves the bucket, `Retain`, with every file; the operator deletes it when the files are no
     longer needed. Turning the trail on again needs that bucket gone first, since the stack creates it under the same
     name. A lost record, written back from the choices named, is checked against the ceilings template: `off` named
     over a template that holds the trail is refused.
  4. _Floating pins_: none.
- The cost floor stays well above Zerops' and above the single-EC2 shape (the AWS idea, "Running cost of one small
  installation"). What is left is the price of the boundaries that were chosen, stated here so an operator can weigh it.

## Alternatives considered

### The trail

- **Keep the trail by default (rejected).** About 6–10 USD a month in an account that already has a trail, which is
  most of them, for a second copy of the same events.
- **Off by default (rejected).** It saves the second copy where the account has a trail, but in a dedicated account
  with none it gives up everything past 90 days to save cents, silently.
- **Detect the account's trail at install time (rejected for now).** `DescribeTrails`, `GetTrailStatus` and
  `GetEventSelectors` could tell whether a multi-region trail of management events is logging, and choose for the
  operator, or only warn. It is a new client with organization and shadow trails and advanced event selectors to read,
  none of which could be checked against an account, and the answer can change after the install. A required choice
  puts the same question to the operator, who knows the account, without a new call to trust. A read-only warning
  could be added on top once a live account can check it.
- **A trail of write events only (rejected).** `ReadWriteType: WriteOnly` (or an advanced selector with
  `readOnly = false`) still records every stop, delete and policy change, and an idle installation's events are mostly
  reads (`Describe*` and `List*` polling), so a second copy would cost a fraction. But the reads are evidence too:
  `GetSecretValue`, `GetParameter` with decryption and `GetObject` on the audit buckets' configuration show who read
  what, and the installation's own trail is meant for an account with no other, where all events cost nothing. Where
  the account already has a trail, that trail holds the reads and the writes. The read and write split of the test
  installation was not measured.

### One balancer for the platform and the applications (rejected, ~27 USD a month)

- **One VPC, one balancer, host rules for both sides.** The listener itself could be held: the platform's three rules at
  priorities 1–3 match their hosts before any rule Control writes, and a deny of `ModifyRule`, `DeleteRule` and
  `SetRulePriorities` on those three rule ARNs keeps them there. The target group cannot be held. With the platform
  proxy's target group in the applications' VPC, Control's role joins an application's service to it, and ECS registers
  that application's tasks with its own role: in the Service Authorization Reference, `ecs:CreateService` and
  `ecs:UpdateService` take no condition key that names a load balancer or a target group, and `ecs:subnet`, which they
  do take, cannot tell the two sides apart in one VPC. No listener rule and no security group stops it: the balancer's group
  must reach the applications' proxies, and the targets of a group are ECS's to choose. A compromised Control, or a
  bug in its scoping, then receives sign-ins and tokens with no DNS change. It would also put the platform's security
  groups and the database in the network the task runner starts tasks in.
- **One balancer in the applications' VPC, the platform reached over peering.** A target group belongs to its
  balancer's VPC, so the platform proxy's group would still sit in the applications' VPC, open to the same join; and
  the peering is the route the split rules out. ECS registers a service's tasks only into a target group of the tasks'
  own VPC (UNVERIFIED against an account, as the AWS references read), so the platform proxy's targets would be
  registered by hand.
- **The platform behind API Gateway (HTTP API and a VPC link to Cloud Map), no second balancer.** About a dollar a
  million requests, but a 30-second integration timeout, no WebSocket and no streamed answers on an HTTP API: Control's
  run log, a long deploy request and the console's live views break.
- **No platform balancer: the platform proxy serves TLS on its own public address.** Fargate takes no Elastic IP, so the
  address changes with every task, and DNS would have to follow it.

**Migration, were it ever chosen:** two balancers become one only through a new network shape, not an in-place update:
a shared balancer's stack beside the old ones, every application's hosts stack moved to its listener, the platform's
hosts and the applications' pointed at its DNS name, then the old balancers' stack deleted. Because it means giving up
the network split, it would be its own ADR, with the boundary's loss accepted in it.

### Fewer public IPv4 addresses

The ten addresses are, as the stacks make them, two per balancer (one node in each of the two zones an Application Load
Balancer needs) and one per task: IAM, Control, Operations and the platform proxy, plus a namespace proxy and an
application.

- **A NAT gateway (rejected for a small installation).** About 0.052 USD an hour (~38 a month) and 0.052 a GB, plus its
  own address, against 3.65 a month per task address: it pays for itself from about ten tasks, more with traffic. It
  stays the answer for a larger installation or private subnets.
- **VPC interface endpoints instead of addresses (rejected).** A task without an address needs at least ECR's two
  endpoints, CloudWatch Logs and Parameter Store, each about 0.012 USD an hour in each of two zones: ~70 a month to save
  ~22, and IAM and Control still need the internet for mail, OIDC and GitHub.
- **A NAT instance (deferred).** A `t4g.nano` with its address and disk, about 7.5 USD a month, would replace every
  task address (~14 saved at six tasks, more as applications grow), but it is a machine to patch, one zone's single way
  out, and a new resource for the ceilings to keep out of Control's reach. A candidate opt-in once a live account can
  check it.
- **IPv6.** A dual-stack balancer keeps its IPv4 addresses (clients still need them), and an internet-facing balancer
  without public IPv4 loses every IPv4-only client. ECS runs IPv6-only Fargate tasks when every endpoint a task calls
  answers on IPv6; ECR, CloudWatch Logs and Parameter Store do in their dual-stack endpoints, GitHub's API does not. The
  platform proxy, the namespace proxies and Operations could lose their IPv4 addresses (~3.65 each) once a live account
  confirms image pulls, logs and secrets over IPv6 alone. Deferred to that check.
- **The platform's services in one task (rejected).** One task has one address but also one task role: IAM's audit
  export, which only IAM's role may write, and Control's wide role would be one.
- **Fewer tasks.** One task per platform service is already the default (`--platform-tasks`).
