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
3. **One balancer serves the platform and the applications** (`--platform-balancer=shared`, the default of a new
   install; `installation/balancers.ts`). It saves about 27 USD a month: one balancer's hours (~19.7) and its two
   addresses (~7.3). It keeps the two VPCs, joined by a peering that carries the balancer's traffic to the platform
   proxy and nothing else, and it gives up one part of the 2026-11-26 boundary, which a guard reports and does not
   prevent. "One balancer, two VPCs" below gives the shape, what it keeps and what it loses.
4. **A public address per task stays.** None of the ways to fewer addresses is cheaper for a small installation, or
   each needs a live account to settle first; see the alternatives.

### One balancer, two VPCs

**The network: two VPCs and a peering, not one VPC.** The shared balancer stands in the applications' VPC, where
Control's namespace rules already live. A target group belongs to its balancer's VPC, so the platform proxy's group is
there too. An ip target group still takes addresses from a peered VPC (`AvailabilityZone: all`), so the proxy's tasks
stay in the platform's VPC. Against one VPC for both, the peering keeps three parts of the boundary:

- **The database stays out of the applications' network.** Its subnets are in the platform's VPC. No route leads there
  from the applications', and its group admits the platform's groups alone.
- **The task runner cannot attach a platform group.** A task's network interface takes groups of its own VPC only. The
  runner starts tasks in the applications' subnets, so a platform group is refused there (in one VPC, `RunTask` takes no
  key on the groups).
- **An application's task reaches nothing of the platform's.** The applications' VPC has one route table for tasks and
  balancers, so its route to the platform's tasks' subnets serves both. The platform's VPC routes back to the
  applications' balancers' subnets alone, and the platform proxy's group admits those subnets alone, on the proxy's two
  ports. A packet from an application's task is dropped by that group, and even an admitted one would get no answer.
  Nothing but the balancer's nodes runs in those subnets (`network.ts`), which is also why the proxy already trusts
  them for `X-Forwarded-For`.

The other two VPCs' guarantee does not survive with either shape, because one balancer's target groups sit in one VPC.
One VPC would give up the first two parts as well, so two VPCs and a peering is chosen.

**The listener.** The platform's three rules hold priorities 1 to 3 on the applications' listener. Each names its host
alone and forwards to the platform proxy's group, and each host's certificate is added to the listener. The listener's
default certificate stays the applications' own, so the balancer never completes TLS for a platform host whose
certificate is gone. No namespace rule takes a priority from 1 to 10 (`host-rules.ts`). A namespace recorded at one
that an earlier release chose moves on its next deploy. Control's role is denied `ModifyRule`, `DeleteRule` and
`SetRulePriorities` on the three rules' ARNs, and every Elastic Load Balancing action on the proxy's group (`access.ts`).
A rule Control creates is always evaluated after the three, so it cannot take a platform host.

**What is given up (the accepted risk).** The hole the 2026-11-26 split closed is open again: Control's role creates
and updates the applications' ECS services, and ECS registers a service's tasks in whatever target group the service
names, with ECS's own role. No condition key of `ecs:CreateService` or `ecs:UpdateService` names a target group. A
Control used against its code, or a bug in its scoping, can join an application's task to the platform proxy's group.
Once that task passes the group's health check (two checks five seconds apart), the balancer sends it a share of IAM's,
Control's and Operations' requests: sign-ins, tokens, the console. Nothing prevents this. The guard **detects** it, and
detection takes at most a minute.

This relaxes an invariant of [ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md), which now names the
exception: fabrika browser credentials terminate at the proxy. A joined task receives the platform hosts' requests
unproxied, with IAM's login cookie and the console's session, for as long as it is a target. The minute bounds
detection, not exposure: the task is healthy after about ten seconds and removed at the next scheduled run, so a join
is exposed for up to about fifty seconds, and a Control used against its code can join a task again after each
removal, each time reported. The event-driven runs may shorten this, never lengthen it: ECS's own `RegisterTargets`
of the joined task is a write call the guard runs on, when a trail delivers it (in seconds to minutes, unmeasured). The
service's `CreateService` or `UpdateService` precedes the task, and the platform proxy's task changes do not include an
application's, so neither helps. With
`--platform-balancer=own` the invariant holds as before: the platform's group is in the platform's VPC, where ECS does
not place an application's task (UNVERIFIED, as the network's other platform facts).

**The guard** (`installation/balancer-guard.ts`) is a Lambda function of the platform's, beside the services. It runs
every minute, on every task state change of the platform proxy's service, and on every write call to the balancers'
rules and targets or to an ECS service. Each run reads the state:

- It registers the platform proxy's running tasks, and removes every other target.
- It reports a removed target from outside the platform's tasks' subnets.
- It reports a platform rule that is moved, changed or gone, and any other rule that forwards to the proxy's group.

Independently of the function, two EventBridge rules send the calls that open either hole straight to the alert topic
(`fabrika-platform-alerts`, which the operator subscribes to):

- a `CreateService` or `UpdateService` naming the proxy's group;
- a `RegisterTargets` on it by anyone but the guard;
- a `ModifyRule`, `DeleteRule` or `SetRulePriorities` on a platform rule;
- a `CreateRule` naming a platform host.

EventBridge's documentation ("AWS service events delivered via AWS CloudTrail") says it receives the
`AWS API Call via CloudTrail` events only while a trail logs the region. So the direct reports and the guard's runs on
write calls need a trail: the installation's own (`--cloudtrail=on`) or the account's, which is what `off` assumes.
Without one, the minute's schedule alone detects, since it reads the state and depends on no event. The guard's own
failure is reported too: a CloudWatch alarm on the function's errors, and one on five minutes without a run, notify the
same topic. None of the guard's resources is reached by a grant of Control's role: no Lambda write, no EventBridge, no
CloudWatch alarm, no SNS. Their stack is under `fabrika-platform-`.

**What the guard costs in availability.** ECS does not register the proxy's tasks in a group of another VPC, so the
guard does, and ECS does not wait for that group when it replaces a task. During every platform proxy deployment on the
shared balancer (each platform release), requests can fail for about ten seconds, plus the delivery of the task's
state change event and the guard's run: the new task is not yet healthy, and the one it replaces is already stopping.
A proxy that keeps serving for a few seconds after `SIGTERM`, with a matching `stopTimeout`, would close that gap
([backlog 319](../backlog/319-the-aws-platform-proxy-stops-without-draining.md)). The guard's Lambda runs about 45,000 times a month, and its two
alarms cost cents. One balancer also carries the console and every application, so an incident on it, or on its
listener, takes away the console that would be used to repair it; `own` keeps them apart.

**Migration of an installation with two balancers** takes two upgrades, with the operator's DNS move between them. The
move itself costs nothing, since both balancers serve then; step 3 redeploys the platform proxy on the shared balancer,
with the gap of every proxy deployment described above:

1. **`--platform-balancer=both`.** The network stacks output their route tables. The balancers' stack adds the peering,
   the routes, the shared group and the three rules, and keeps the platform's own balancer. The runtime admits the shared
   balancer's subnets to the platform proxy, and the platform proxy's image trusts both balancers' subnets. The services
   add the guard while ECS still fills the old group. Both balancers serve the platform's hosts.
2. The operator points the platform's three hosts at the applications' balancer and waits out the old record's TTL.
3. **`--platform-balancer=shared`.** The run applies the balancers' and the runtime's stacks unchanged (still `both`),
   so the platform proxy keeps passing the old target group's health checks. The services drop the proxy service's
   `LoadBalancers`. Only then does the runtime drop the old balancer's ingress, and then the balancers' stack is applied
   as `shared`, which deletes the platform's balancer, its group and its target group, once nothing names them.

`own` to `shared` in one step is refused, since the hosts would still point at a balancer about to go, and so is
`shared` to `own`, the same the other way. `both` to `own` goes back while the hosts still point at the platform's own
balancer. A namespace whose rule an earlier release put at priority 1, 2 or 3 makes step 1 fail (CloudFormation
answers that the priority is in use, and rolls the stack back). Redeploying that namespace with this release moves its
rule. In step 1 the three platform rules exist on the applications' listener for the few minutes before the access
stack adds Control's deny on them (it needs their ARNs, which the balancers' stack answers). The platform's hosts still
point at its own balancer then, so a rule changed in that window serves nobody, and the guard, which starts with the
services, reports it.

What it costs, at the same prices:

| Item                                    |   Before | After the trail choice | After one balancer (a new install) |
| --------------------------------------- | -------: | ---------------------: | ---------------------------------: |
| Application Load Balancers              |  ~39 (2) |                ~39 (2) |                            ~20 (1) |
| Public IPv4 addresses                   | ~36 (10) |               ~36 (10) |                            ~29 (8) |
| RDS `db.t4g.micro`, 20 GB               |      ~17 |                    ~17 |                                ~17 |
| The installation's own CloudTrail trail |     6–10 |                      0 |                                  0 |
| The guard (Lambda, EventBridge, SNS)    |        – |                      – |                         under 0.10 |
| **Total**                               | **~100** |                **~92** |                            **~65** |

"After" is an install with `--cloudtrail=off` in an account whose own trail already records it, as the test account's
did. An installation that names `--cloudtrail=on` in an account without another trail pays only for its bucket, cents
a month, which changes neither total. The peering itself costs nothing; traffic over it between zones costs as any
traffic between zones does. An installation that keeps two balancers (`own`) stays at about 92. Fargate, logs, S3 and
traffic come on top and grow with what runs.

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
- **How an existing installation converges on the shared balancer:**
  1. _Generated files_: an earlier record has no `platformBalancer`, which reads as `own`, so an upgrade changes no
     balancer. Each network stack gains a `PublicRouteTableId` output, and nothing else. Every later step is the
     operator's, named: `--platform-balancer=both`, then the DNS move, then `--platform-balancer=shared` (the migration
     above). Neither step changes the ceilings, so the sidecar workflow can apply them.
  2. _Environment variables_: none. Control's `FABRIKA_AWS_BALANCER_*` name the applications' balancer, which stays.
  3. _Provider state_: a namespace whose rule holds a priority from 1 to 10 keeps it until it is deployed again with
     this release, which moves the rule (an in-place `SetRulePriorities`). Only a rule at 1, 2 or 3 blocks the `both`
     step. A lost record is checked against the balancers' template: the mode named must be the one the template holds.
  4. _Floating pins_: the guard runs on the same Lambda runtime as the certificate broker.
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
  `GetSecretValue`, `GetParameter` with decryption and `GetBucketPolicy` on the audit buckets show who read
  what, and the installation's own trail is meant for an account with no other, where all events cost nothing. Where
  the account already has a trail, that trail holds the reads and the writes. The read and write split of the test
  installation was not measured.

### The balancers

- **Keep two balancers (rejected, ~27 USD a month).** It is the only shape in which no Control role used against its
  code can join an application's task to the platform proxy's group. The operator chose to pay that with detection
  instead of prevention: the guard reports a join and removes it at its next minute, so each join is exposed for up to
  about fifty seconds, and ADR-0022's credential invariant holds on AWS only with `own`. `--platform-balancer=own` keeps two
  balancers for an installation that weighs it the other way.
- **`own` as the default, `shared` as an opt-in (rejected).** Proposed in review once that exposure window was stated.
  The operator, knowing that window, kept `shared` as the default and the guard as it is. A guard that runs every few
  seconds and on the applications' task changes (about 10 to 15 seconds of exposure, a few USD a month) was not chosen
  either; it can be added later without changing the decision.
- **One VPC, one balancer, host rules for both sides (rejected).** The same listener and the same open target group as
  the shape chosen, and the platform's security groups and the database also in the network where the task runner
  starts tasks: `RunTask` takes no key on the groups, and `ecs:subnet` cannot tell the two sides apart in one VPC.
- **ECS registering the platform proxy's tasks in the shared group (not possible as read).** ECS registers a service's
  tasks only in a target group of the tasks' own VPC (UNVERIFIED against an account, as the AWS references read), so
  the guard registers them.
- **The platform behind API Gateway (HTTP API and a VPC link to Cloud Map), no second balancer.** About a dollar a
  million requests, but a 30-second integration timeout, no WebSocket and no streamed answers on an HTTP API: Control's
  run log, a long deploy request and the console's live views break.
- **No platform balancer: the platform proxy serves TLS on its own public address.** Fargate takes no Elastic IP, so the
  address changes with every task, and DNS would have to follow it.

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
