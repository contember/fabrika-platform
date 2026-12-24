---
id: 0019
title: Keep outbound email behind one public transport contract, for IAM and for applications
status: accepted
date: 2026-10-15
---

# 0019 — Keep outbound email behind one public transport contract, for IAM and for applications

## Context

IAM needs email for password enrollment and recovery. Operations also needs email notification targets, but that work was deferred because the imported Poplach implementation used a Cloudflare Email Routing binding that has no Bun/Zerops equivalent. Implementing delivery inside either domain would create two provider integrations, two retry classifications, and two places where credentials or message bodies might leak.

Applications send email too. An application writes an outbox row from an endpoint and sends it from a cron job
([ADR-0060](0060-a-handler-kicks-a-declared-job-after-its-commit.md)). Without a shared transport, each application
builds its own transport: a `fetch` to a provider URL from its own variables, its own error classification, its own
idempotency handling and its own test stand-in. Each one holds its own provider key, and nothing refuses a deploy that
cannot send.

`@fabrika/platform` is not the right owner. Its package boundary explicitly forbids opening sockets or performing its own I/O; it contains runtime ports and implementations written only over those ports. Outbound email is already an external service integration. It needs configuration, network I/O, provider error interpretation, and idempotency behavior.

SMTP is not an equal primitive across the supported compositions. A fetch-based provider API is available from both Cloudflare Workers and Bun, but the selected provider must not become vocabulary in IAM, Operations or an application.

The facts that shape the extension to applications:

- **Providers differ in what a failure means.** Resend takes an idempotency key, so a retry after a lost answer is
  safe. SmartEmailing has no idempotency and only queues a request: a retry after a lost answer can deliver twice,
  and an accepted request can still be dropped. A caller cannot decide whether to retry from a `retryable` flag alone.
- **One installation serves many applications.** An installation's provider account is shared. Resend scopes
  idempotency keys to the account (Resend's documentation; not tested here), so two applications that both send
  under `welcome-1` collide.
- **Adapters may live outside this repository.** A client may need a provider fabrika does not build in. The
  interface an adapter implements is therefore public, and so is the test that proves an adapter follows it.
- **A Worker is one bundle.** A Worker cannot load an adapter by package name at runtime. An adapter reaches a
  service through its composition, at build time.
- **Secrets stay service-level** ([ADR-0004](0004-secrets-live-in-the-platform.md)): each service that sends holds the
  configuration itself.
- **An application that holds the credential is ungated.** When every mailer application held the installation's
  provider credential, the platform kept no record of what it sent. It could not hold a new application's mail while
  an operator read it, drop mail to a domain, or show what left.

## Decision

We will publish a separate `@fabrika/email` package with one runtime-neutral `EmailSender` contract. Domain services own recipients, templates, action tokens, durable outboxes, and retry scheduling. The email package owns message validation, provider request translation, credential-safe errors, and the classification of delivery failures.

**Invariant:** Provider credentials, provider response bodies, and email bodies never appear in delivery errors or logs.

Email availability is an explicit optional service capability. A missing sender never silently drops a message and never changes whether an authentication or notification feature is enabled. The consuming domain must select a defined non-email flow or report that delivery is unavailable. An application
that declares a mailer has no such flow, so it does not start without a sender (§3).

Installation mail from an application on framework 0.7 and from IAM goes through Control's relay (§8). The
relay records every message. A `drop` rule sends nothing, but the message stays recorded and visible in the console
as `dropped`: an operator's decision, never a silent loss.

### 1. The public contract

`EmailSender` is a public interface. Another package can implement it.

- `send(message, signal)` takes one message and the caller's `AbortSignal`. A message has one recipient, a subject, a
  plain text, an optional HTML body, a required idempotency key, an optional `replyTo` address, an optional
  `fromName` that replaces the transport's display name, optional `attachments` (name, media type, bytes; at most 20)
  and an optional `unsubscribeUrl`. The attachments and the URL are part of the content a repeated idempotency key must
  match. There are no free headers.
- A sender states its **capabilities**: `idempotent` (a repeated send under one key with the same message is not
  delivered again), `confirmation` (`'sync'`: the provider took the message; `'queued'`: it queued the request and
  may still drop it), `maxBatch`, `maxAttachmentBytes` (the bytes of all attachments together; absent: none) and
  `listUnsubscribe` (it writes `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, RFC 8058).
  A sender without one refuses a message that needs it as invalid, on the send. A mailer job attaches stored files by
  their references ([ADR-0061](0061-a-file-is-a-value-in-a-table-column.md)): only a `live` file the attempt holds.
- A failure is an `EmailDeliveryError` with a code. One table maps each code to `retryable` and to an `outcome`:
  `not_sent` (the message did not leave) or `unknown` (it may have). An adapter chooses the code; it cannot pair the
  flags wrongly. Authentication failures, quota, rate limits, an idempotency conflict and the caller's abort each
  have a code of their own.
- No adapter exposes provider response types in its result or error.
- **A provider request never follows a redirect.** A followed redirect would send the credential header and the message
  to another origin. A 3xx is `provider_rejected`: the endpoint did not take the message, and the same request gets
  the same answer. The same holds for the sender to Control's relay.
- **The one retry rule:** a retryable failure with an `unknown` outcome is retried only over an idempotent transport
  (`mayRetryDelivery`). Over a non-idempotent transport, an unknown outcome stays unknown for a person to resolve.

### 2. Adapters and an open registry

- A service gets its providers from its composition, as a name-to-factory map (`EmailProviderRegistry`), not from a
  closed switch. Each provider declares its variables and parses them; the common ones are `FABRIKA_EMAIL_PROVIDER`,
  `FABRIKA_EMAIL_FROM` and `FABRIKA_EMAIL_FROM_NAME`.
- The built-in, env-selectable providers are **AhaSend**, **Brevo**, **Cloudflare** (Email Service's Email Sending),
  **Lettermint**, **Postmark**, **Resend**, **SES** (Amazon SES's API v2) and **SmartEmailing**, all over `fetch` and
  all on one HTTP adapter base, so a provider is its own mapping and nothing more. Resend, AhaSend and Lettermint are
  idempotent and synchronous. Postmark, Cloudflare and SES are synchronous with no idempotency key. Brevo is synchronous and keeps a key for 30 minutes
  only, so it counts as not idempotent. SmartEmailing is neither. What each offers and what it has been checked against
  is the [reference's table](../reference/outbound-email.md#built-in-providers).
- **Broadcast mail is marked, not inferred.** A message of a send to many recipients carries `broadcast: true` and
  needs an unsubscribe URL. Providers keep broadcast mail apart from transactional mail: Postmark has a broadcast
  stream and pauses a server whose transactional stream carries it, Lettermint a broadcast route on separate
  infrastructure, and AhaSend's terms allow it through the API only from a domain the account configured as a Marketing
  domain. The capability `broadcast` says whether a
  transport sends one, on its provider's channel for them; one without it refuses the message before any I/O, and the
  relay refuses it at the handoff while Control's own transport sends none, as it refuses attachments that transport
  does not send. Rejected: one transport per kind for the
  installation, which doubles every operator step for a distinction one field carries; and inferring the kind from the
  unsubscribe URL, which a transactional message may carry too.
- Two more senders deliver nothing: **Directory** writes each message to a directory for a local composition, and
  **Memory** keeps them in memory for tests and `fabrika app dev`, with controls that inject each kind of failure.
  No variable selects Memory: the test kit and `fabrika app dev` pass it as a boot option (§3). IAM takes a Directory
  sender only as a composition input, and only with `ENVIRONMENT=local`.
- The local stack's Control and applications run their production entrypoints, which take only their environment,
  so they select Directory with `FABRIKA_EMAIL_PROVIDER=directory` and `FABRIKA_EMAIL_DIRECTORY`. Three layers keep
  that local. `directory` is not a built-in provider: only the local compositions register it, the local stack's
  Control server and the Bun adapter's local-only providers of an application. Only Control writes `FABRIKA_EMAIL_*`
  into an application (§4). An application's boot adds its local-only providers only under a loopback
  `FABRIKA_IAM_ISSUER` (§3). Anywhere else the name is an unknown provider, and the boot refuses it.
- A **conformance kit** (`@fabrika/email/conformance`) is the public test every adapter passes, built in or not: the
  message fields reach the provider, invalid messages do no I/O, an abort answers `aborted`, each provider answer maps
  to its code, and no secret, response body or message text appears in an error or in a log line.

### 3. Applications send from a declared job, through `ctx.mail`

- A cron job declares `mailer: 'installation' | 'own'`. Only then does its context have `ctx.mail`: `send`, the
  transport's capabilities and `mayRetry`, bound to the declared transport and to the attempt, so a send outside a live
  attempt is refused. An endpoint never gets `ctx.mail`: an endpoint writes an outbox row, and a job sends it
  ([ADR-0012](0012-fabrika-app-runtime.md) §7: the external call comes after the data work). Only a kit contract
  declares it; `defineContract` has no `mailer`.
- A send error the handler does not catch fails the attempt with the fixed code `mail_failed` and the error's code as
  its reason. The runner retries that attempt only where the one retry rule allows it.
- `mailer` is declared reach in the artifact, so the approver sees it ([ADR-0050](0050-approved-access.md) §3: each
  site's declared reach is shown). Control's approval diff classifies it.
- `ctx.mail` prefixes every idempotency key with a digest of the installation's IAM origin and the application
  environment (`FABRIKA_IAM_ISSUER` and `FABRIKA_IAM_APP_ID`), so two applications, or one application in two
  installations, on one provider account never share a key. An application key is 1 to 200 visible ASCII characters;
  with the 41-character prefix it stays within the contract's 256.
- An application sets `replyTo` and `fromName` per message. The sending address is the transport's.
- On framework 0.7, `FABRIKA_EMAIL_PROVIDER=platform` makes the `installation` transport a `PlatformEmailSender` to
  Control's relay (§8), built from `FABRIKA_PLATFORM_MAIL_URL` and `FABRIKA_PLATFORM_MAIL_KEY`
  ([ADR-0064](0064-applications-reach-the-platform-over-a-receiver-verified-transport-key.md)), not from the provider
  registry. It needs no `FABRIKA_EMAIL_FROM`, and a missing URL or key refuses the boot. Its capabilities are the
  relay's: idempotent and `queued`, because the relay records the message and dispatches it later, perhaps after a
  person releases it. An accepted send means "the platform took it", not "the provider took it".
- **No mail is a state, a misconfiguration fails closed.** An installation may have no transport. Control then hands
  a job that declares `installation` the explicit `FABRIKA_EMAIL_PROVIDER=none` (§4), and the application boots. Its
  `ctx.mail.available` is false, and every send fails `mail_not_configured`, outcome `not_sent`, without I/O. An
  outbox leaves its rows queued while mail is not available, and spends no attempt on them; they leave on the first
  run after the operator adds a transport and the application is deployed again. Everything else fails closed: an
  invalid configuration refuses the boot everywhere, an absent `FABRIKA_EMAIL_PROVIDER` refuses it (no deploy wrote
  the variable), and a job that declares `own` refuses it without its own transport. A local installation, one whose
  `FABRIKA_IAM_ISSUER` is a loopback origin, treats an absent transport as `none`, and the boot logs it once per job. A
  deployed IAM never signs under a loopback issuer, so an application that took the exception would verify no token of
  a deployed installation. `FABRIKA_ENVIRONMENT` is a free label, so its value never relaxes the check.
- The test kit and `fabrika app dev` pass a Memory sender as a boot option for every mailer job; the boot then reads
  neither the installation's variables nor the application's own transport. The kit's `mail: 'none'` models an
  installation without a transport.

### 4. The installation's transport

- An installation has one provider configuration: the provider, its credentials, a `from` address and optionally a
  display name. The installer takes it once, from one input, on each cloud. The provider's own variables come from the
  environment only, because an open registry cannot have a flag per variable and most of them are credentials.
- On Zerops, `platform install` writes the same `FABRIKA_EMAIL_*` set on the `iam` and `control` services,
  service-level, the credentials sensitive ([ADR-0004](0004-secrets-live-in-the-platform.md)). The installer writes
  IAM's copy, not Control: Control does not deploy IAM, and a sensitive value cannot be read back, so Control could only
  rewrite IAM and restart it blind. On Cloudflare the installation's GitHub Environment holds the set, and the workflow
  passes it to IAM's deploy and to Control's. Control's deploy writes the provider, the sender and the provider's
  non-secret variables as Worker vars and the credentials as Worker secrets, as IAM's does: an application on framework
  0.9 runs its jobs in its Durable Object ([ADR-0065](0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)),
  and Control is where a deploy reads the transport from on every cloud.
- Control is the source for applications. A deploy of an environment whose approved contract has a job that declares
  `mailer: 'installation'` hands it one of two things:
  - **the relay**, when the approved snapshot records framework 0.7.0 or newer and the environment reaches it: on
    Zerops behind a namespace proxy, and on Cloudflare whenever Control's Worker runs the relay (§8):
    `FABRIKA_EMAIL_PROVIDER=platform`, the platform transport's URL and key, and nothing of the provider (ADR-0064).
    Control hands it whether or not its own transport is valid, because the relay holds what it cannot send;
  - **the set**, for an older release or a snapshot that records no release: every `FABRIKA_EMAIL_*` Control holds,
    service-level and always sensitive ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). Only
    an environment whose published version already held it keeps it; Control refuses such a version anywhere else
    ([ADR-0064](0064-applications-reach-the-platform-over-a-receiver-verified-transport-key.md) §5);
  - **the set** on Cloudflare when Control's Worker runs no relay (it lacks the `fabrika-mail` queue or the `fabrika-mail-content` bucket), whatever the release.
    The deploy writes every name as a Worker secret, and the provider refuses it to a release before 0.9, whose
    stateless Worker runs no job.

  Once the contract stops declaring it, the deploy hands nothing and Zerops removes the stale variables with the rest
  of the framework's families. The names are framework variables
  ([ADR-0043](0043-validate-and-render-one-zerops-descriptor-meaning.md)), so no application sets them itself.
- As framework variables, the `FABRIKA_EMAIL_*` values are secrets to the error-report scrubber of
  [ADR-0059](0059-application-server-errors-carry-their-stack-and-message.md): it removes each value of eight or more
  characters from an application's reports.
- An installation without a transport deploys such a contract: Control hands `FABRIKA_EMAIL_PROVIDER=none` and no
  other mail variable, so the application tells "this installation has no mail" from "no deploy wrote the variable".
- Control starts with an invalid transport. It logs one line that names the variables, never a value, and refuses
  only the deploys that hand the set, before any effect, naming the jobs and the operator step. One mistyped
  variable must not stop the whole Delivery plane. It refuses at deploy, not at approval: the transport is installation
  state that can change after a contract was approved. IAM still refuses to start on an invalid transport: it has no
  deploy to refuse instead.
- IAM and Control read the transport when they start. An application gets a changed transport at its next deploy;
  nothing fans a change out yet ([backlog 187](../backlog/187-set-or-rotate-the-installation-mail-transport.md)).

### 5. An application's own transport

An application that brings its own provider passes `serve(app, { mail: (env) => sender })`: a function of its own
variables, called once at boot, that answers an `EmailSender` or `null` when the variables configure none. The sender
can be a built-in adapter with the application's own secrets, or an adapter from another package. The installation's
configuration is not involved, and the application's variables never take a `FABRIKA_EMAIL_` name. A `mail` that no
job declaring `mailer: 'own'` uses refuses the boot.

### 6. Local development and tests

- The test kit passes a Memory sender as a boot option, so a test needs no mail variable. A test reads what was
  accepted and what was handed off, and injects refusals, outages and lost answers.
- `fabrika app dev` shows one structured mail view for IAM's and the application's messages: recipient, subject,
  text, the HTML body in a sandboxed frame, the key and the outcome. A seed reads the same list.
- The local stack captures the applications' mail in the same directory as IAM's. Its Control holds a `directory`
  transport. It hands it to an older application like any installation transport, and its relay dispatches a 0.7
  application's mail to it. There is no SMTP catcher.

### 7. Applications word IAM's e-mails

An application may word IAM's e-mails (`mail` in its contract): a subject, a plain text and optionally an HTML body per
message and language, with placeholders from a closed set. The HTML body is a closed subset that `mailHtmlTokens`
(`@fabrika/auth-core`) admits: text structure only, no attribute but a link's `href`, and a link only to
`{{actionUrl}}`, `{{appUrl}}` or a `mailto:` address. The build, the checker and IAM's reconcile refuse anything else,
and IAM renders the body from its tokens, never from its source, with every value escaped. `{{appUrl}}` is the
application's first registered return origin, built when IAM sends the message; a template that names it while no
origin is registered is sent in IAM's own wording.

An application's e-mail text places the action link on its own and names no address but `{{appUrl}}` and an e-mail
address (`mailTemplateProblems`), in the text, the subject and the words of the HTML body: a mail client makes links of
plain words too, so the words follow the rule of the links. The build and the checker refuse a template that breaks it.
A reader of a published contract, Control and IAM's reconcile, checks only the template's form
(`mailTemplateFormProblems`), because a platform upgrade never forces an application to change
([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). IAM checks the whole rule when it sends and
uses its own wording for a template that breaks it, so an existing installation converges without a migration.

### 8. Control relays installation mail

Control owns the relay. It already holds the installation's transport, the console, and the deploy that hands an
application its variables. The relay runs in Control's Bun process, on Zerops and in the local stack, and in Control's
Worker on Cloudflare when the Worker has its dispatch queue (`<env>-fabrika-mail`, consumed by the Worker's `queue()`
next to the deploy queue) and its content bucket (`<env>-fabrika-mail-content`); a Worker without them answers the row
with 404. Its senders reach it over the platform transport
([ADR-0064](0064-applications-reach-the-platform-over-a-receiver-verified-transport-key.md)).

- **Senders.** An application environment on framework 0.7 (`<app>@<env>`, by its transport key), and IAM
  (`installation:iam`, by its derived key) on both clouds. IAM sends through the relay when it has an email provider
  configured and `FABRIKA_CONTROL_URL` is set (on Cloudflare also its provisioning key, which its key derives from);
  otherwise it sends as before. When the relay refuses a message for good (no such key, no transport, no relay, or
  IAM's own relay settings unusable), IAM sends that message with its own provider, so sign-in mail survives IAM
  deploying ahead of Control and a rotated secret reaching IAM first. It never falls back on an answer that may mean
  the relay took the message. Each fallback is an audit event (`iam.mail.relay_fallback`, its refusal's code and status),
  so a relay that stays unused past a rollout shows in the console's audit log, not only in IAM's log. Its manual action-link flow without a provider is unchanged.
- **Every message is a row.** The relay records the canonical request, its fingerprint, the sender, the recipient's
  domain, the rule that decided it and its state, with or without a provider. A repeat under the same key answers the
  first message id; other content under the key is `idempotency_conflict`. On the Worker the canonical request lives in
  an R2 object the row names, written before the row: a D1 row holds at most 2,000,000 bytes, and the relay accepts
  10 MiB of attachments. Postgres keeps it in the row.
- **The gate decides once, at acceptance.** An installation sender always passes: IAM's sign-in links do not wait for
  a person. A Control without a valid transport holds every application message. Otherwise the most specific rule by
  sender scope and recipient domain decides: the exact environment with the exact domain, then the environment with
  `*`, then `*` with the domain, then `*` with `*`. `pass` queues the message, `hold` holds it, `drop` records it as
  `dropped` and sends nothing. No rule passes. A rule changed later does not touch a message already decided.
- **The application's send answers accepted for every decision.** `held` and `dropped` are the platform's business,
  not the application's: its outbox row is done once the relay took the message.
- **A person decides a held message.** In the console an operator releases it (`held` → `queued`) or drops it. A
  queued message on a Control without a transport waits, spending no attempt, until Control has one.
- **The dispatcher** sends each queued message through Control's own transport, under a key of its own
  (`relay:<sender>:<key>`), so two senders' keys never meet at the provider. It claims each attempt before the send
  (`queued` → `sending`, guarded on the state and the attempts it read), so of two jobs or two consumers exactly one
  sends. A claim that never recorded an outcome (the consumer stopped) goes again under the same key only over an
  idempotent transport; over any other the message is `unknown`. A retryable failure that
  `mayRetryDelivery` allows is retried on the schedule an application's outbox had before the relay took its mail
  over: ten attempts, one minute apart and doubled each time, about 8.5 hours in all. A shorter horizon would lose in a
  provider outage mail that the application's outbox already counted as done. Then the message is `failed` (it did
  not leave) or `unknown` (it may have). Over a non-idempotent provider an `unknown` message stays for a person, as
  §1 says.
- **A person sends a final message again.** An operator with `mail.manage` requeues a `failed` message, or an
  `unknown` one over an idempotent transport, whose content is kept (`failed`/`unknown` → `queued`, its attempts
  spent anew). The console records who did it, as for a release or a drop.
- **Bodies are secrets.** Reading a message's metadata (`mail.read`) is scoped like runs: an application's messages
  at its application or environment, an installation sender's only globally. Reading the recipient, the subject and
  the bodies is a permission of its own (`mail.content.read`, global), and so is deciding (`mail.manage`, global).
  Only `admin` holds them by default. An installation sender's content is withheld from every caller, whatever the
  message's state: it carries one-time links (enrollment, password reset, invitation), and a console reader without
  IAM rights must not take over an account through one, not even while the message waits for a retry.
- **Content has a retention.** An installation message's content is purged as soon as the dispatcher makes it final
  (`sent`, `failed` or `unknown`), because it carries a one-time link. Until then the relay keeps it for its retries,
  and the console withholds it from every caller. Every other final message keeps its content for 30 days. A held
  message keeps it until a person decides.

## Consequences

- IAM, Operations, applications and future services share one set of adapters without sharing templates or lifecycle state.
- Adding another HTTP provider does not change IAM, Operations or any application contract.
- An application on the installation transport has no transport code, no provider variables and no test stand-in of
  its own.
- Operations still needs its own notification-target, outbox, retry, and operator-UI work; this decision supplies the transport but does not complete that feature.
- A caller must choose stable idempotency keys and decide when to retry a retryable failure. An outbox retries after a
  backoff ([ADR-0060](0060-a-handler-kicks-a-declared-job-after-its-commit.md)), and an `unknown` outcome over a
  non-idempotent transport is not retried at all.
- IAM keeps an invitation whose email outcome is `unknown`: the link may have arrived. Over the relay, IAM's send is
  idempotent and only queued, so `unknown` means only that the relay was unreachable.
- An application on framework 0.7 holds no provider credential, only a key to the relay. An application on an older
  release inside the ADR-0062 window still holds the credential and sends directly: it could send as the
  installation's address to anyone, and the gate does not cover it until the release leaves the window.
- With the relay, Control is on the path of every installation mail. An outage delays mail; the sender retries the
  idempotent send, and the dispatcher's queue survives a restart.
- An `unknown` or `failed` message is final for the dispatcher. A person can requeue a `failed` one, and an `unknown`
  one only over an idempotent transport; over SmartEmailing an `unknown` message is never sent again. An installation
  message cannot be requeued: its content is purged once it is final.
- An installation transport can use only a built-in provider. Another provider needs a relay outside the repository
  ([backlog 178](../backlog/178-an-installation-transport-through-an-outside-relay.md)) or a platform distribution that
  bundles it ([backlog 179](../backlog/179-build-a-platform-distribution-that-bundles-extra-email-adapters.md)).
- A changed installation transport reaches an application only at its next deploy. Until then the application sends
  with the old one, and a provider key that was revoked fails its mail with `provider_unauthorized`
  ([backlog 187](../backlog/187-set-or-rotate-the-installation-mail-transport.md)). The same holds for a transport
  added to an installation that had none: its queued mail leaves after the redeploy.
- **Rollout.** An installation from before the transport has no `FABRIKA_EMAIL_*` on `control`, which reads as no
  transport: its next deploy of a mailer contract writes `FABRIKA_EMAIL_PROVIDER=none`, with no operator step.
  `platform upgrade` and `platform deploy` write no mail variable and remove none, so a transport an operator set by
  hand survives an upgrade. Adding a transport later is a manual operator step (the Zerops guide, "Set or rotate the
  mail transport"). An application variable or secret an older release accepted under `FABRIKA_EMAIL_` is refused at
  its next deploy, and the refusal says how to delete it.
- **Rollout of the relay.** An existing installation has no rules, so every application message passes and nothing
  changes until an operator adds a `hold`. A Control without a transport holds application messages instead of
  handing `none`. An application environment moves to the relay at its first deploy on framework 0.7, which replaces
  its `FABRIKA_EMAIL_*` with the platform variables. IAM keeps its `FABRIKA_EMAIL_*`: it still reads them to decide
  whether it sends mail at all, and Control dispatches with its own copy. ADR-0064 answers the rest of the rollout.
- On Zerops, every `FABRIKA_EMAIL_*` an application gets is sensitive, its provider name and address too, so the
  console cannot show them; the provider contract has no way to mark only some of a family secret.
- Renaming the installation's IAM origin changes the key prefix of every application. A message whose send was in
  doubt across the rename goes out again under a new key, and the provider can deliver it twice.
- A Cloudflare installation cannot drop a mail setting by re-running `platform init`: it writes the values it is given
  and deletes none, so an old provider's variables, a display name or a tag stay in the GitHub Environment until the
  operator deletes them.
- On Cloudflare the gate of §8 covers an application once Control's Worker runs the relay, and IAM once the workflow
  hands IAM's deploy `FABRIKA_CONTROL_URL`. IAM's Worker holds no RPC key, so its mail key derives from the provisioning
  key, which both Workers hold as a secret ([ADR-0064](0064-applications-reach-the-platform-over-a-receiver-verified-transport-key.md)
  §3). A Worker without the queue or the bucket hands the set, and its applications send directly, as an older release on
  Zerops does. Such a Worker answers IAM 404, and IAM sends with its own provider until the Control stage of the same
  workflow run creates them.
- **Rollout on Cloudflare.** A `fabrika.ref` bump does not rewrite the generated workflow. The operator bumps
  `fabrika.ref` to a release that holds Control's copy, then re-runs `fabrika platform init --provider=cloudflare` with
  that release's CLI, which refreshes `.github/workflows/platform.yml`; an older CLI writes the old workflow. Until
  then the workflow passes Control no `FABRIKA_EMAIL_*`: Control's deploy writes `FABRIKA_EMAIL_PROVIDER=none`, and
  applications see no mail, as before. After that workflow run the operator redeploys each environment that declares
  `mailer: 'installation'` (`fabrika control deploy --app=<id> --env=<name>`, or Deploy in the console); until its
  redeploy an environment keeps `none`. A switched provider leaves its credential as a Worker secret of IAM and Control
  that neither reads.
- On Cloudflare an invalid set fails Control's own deploy, so Control keeps running with the transport it had. A
  Worker secret missing later (a secret deleted by hand) makes Control refuse each deploy that hands the set, naming
  the Cloudflare operator step: correct the GitHub Environment and re-run the platform workflow. Control's deploy
  uploads its secrets with the Worker version that names the provider, so no version names it without its credential,
  and a rotated credential serves from the version that brings it.
- **Postmark has no idempotency either**, so an unknown outcome over it is never retried automatically and needs a
  person, as over SmartEmailing.
- **SmartEmailing's limits.** It has no idempotency, so an unknown outcome is never retried automatically and needs a
  person. It confirms only that it queued a request. The status codes for a forbidden request, a server error and
  disabled sending, a text-only body, the format of `tag` and the wording of a daily-limit 429 are not verified.
- **Cloudflare's limits.** It has no idempotency either, so an unknown outcome over it needs a person. It takes
  transactional mail only, so it has no `broadcast` capability and refuses a broadcast message before any I/O; an
  installation on it sends no newsletters. Its 5 MiB message bound leaves 3 MiB of attachments. Only its accepted
  answer is checked live ([backlog 241](../backlog/241-verify-the-cloudflare-email-adapter-on-a-live-account.md)).
- **Brevo's limits.** It dedupes a key for 30 minutes, while the relay's dispatcher retries for about 8.5 hours, so it
  reports itself not idempotent: an unknown outcome over it needs a person, and a repeated key answers
  `idempotency_conflict` without saying whether the content matched. It writes no unsubscribe header (Brevo's `headers`
  take no standard one), so it sends no broadcast mail. It is checked only against a stubbed `fetch`
  ([backlog 290](../backlog/290-verify-the-brevo-email-adapter-on-a-live-account.md)). A capability that states how long a
  transport keeps a key, so that a retry inside the window may go, was not added for one provider.
- **SES's limits.** It has no idempotency either, so an unknown outcome over it needs a person. It signs every request
  with SigV4 through `@fabrika/aws-signing`, the AWS provider's signer made a public package of its own because
  `@fabrika/email` is public ([ADR-0081](0081-the-aws-provider-calls-aws-without-the-sdk.md)): no AWS SDK. On AWS it
  signs with the ECS task role (`FABRIKA_EMAIL_SES_CREDENTIALS=task-role`), so no key is stored; the role's credentials
  are found at the first send, and a send that finds none fails `provider_unauthorized`, which a person requeues, since
  the contract has no retryable code for a missing credential. Off AWS it takes an IAM user's keys. It sends broadcast
  mail only through a configuration set of its own. SES accepts and drops a message to a suppressed address, and its
  bounces and complaints reach nothing of Fabrika's yet
  ([backlog 309](../backlog/309-ses-bounces-and-complaints-reach-the-platform.md)). It is checked only against a stubbed
  `fetch` ([backlog 308](../backlog/308-verify-the-ses-email-adapter-on-a-live-account.md)).
- Every adapter sends one message per call (`maxBatch: 1`); batches are
  [backlog 186](../backlog/186-send-email-in-batches.md).
- SMTP-only installations need a future adapter or an HTTP mail gateway. SMTP is not emulated through runtime-specific code in IAM.
- No provider is a permanent platform contract. The registry and the conformance kit are.

## Alternatives considered

### Put `EmailSender` in `@fabrika/platform`

Rejected because a working sender performs external I/O, while the platform package's established boundary forbids I/O of its own. A type-only port there would split one small capability across packages without removing the provider integration.

### IAM relays application email

IAM already holds the configuration, so applications could post their messages to it. That makes IAM, the identity
service, carry every application's content, its volume and its failures. IAM would need an outbox and retries for
mail it does not own. Control relays it instead (§8): it already holds the transport, the console and the deploy.

### A relay service of its own

A new installation service would hold the transport and the queue. Rejected because it adds a service to deploy,
upgrade and secure, while Control already has the transport, a job queue, the console and the deploy that hands an
application its key.

### Keep Control on Cloudflare without a transport

Cloudflare applications ran no jobs before framework 0.9, so Control's Worker held no transport and handed `none`.
Since an application runs its jobs in its Durable Object, that leaves every installation mailer on Cloudflare without
mail while IAM holds a working provider. Rejected: the installation configures one transport for IAM and its
applications on every cloud.

### Run the relay on Control's Worker

Cloudflare applications get the relay's URL and key instead of the credential, as on Zerops. First deferred; adopted
once an installation needed to hold one application's mail while another kept sending (an imported application whose
old installation still sent the same notifications). The relay's tables were already in Control's D1 schema; the Worker
gained the `fabrika-mail` Cloudflare Queue, a consumer in its `queue()` that runs the same dispatcher, the
`fabrika-mail-content` R2 bucket that holds each message's content (a D1 row holds at most 2,000,000 bytes, the relay
accepts 10 MiB of attachments), and the relay in its `Env`, so the console's release and requeue and the maintenance
re-enqueue work there unchanged. The application needed no change, because it reads either from
`FABRIKA_EMAIL_PROVIDER`. The content bucket is its own: the run-logs bucket is bound by the runner Worker too, which
would then read every message. Splitting content across D1 rows, and lowering the Worker's attachment limit below what
applications advertise, were rejected.

### IAM's Worker reaches the relay over a service binding

A binding from IAM's Worker to Control's would keep IAM's relay key off the internet and need neither an https check nor
`FABRIKA_CONTROL_URL`. Rejected because the platform workflow deploys IAM first, before Operations and Control: on a
fresh installation Control's Worker does not exist yet when IAM deploys, and Control already binds IAM, so the binding
would be circular. IAM's Worker posts to Control's public origin instead, which is a Custom Domain, so a fetch from the
same zone reaches Control's Worker. Its key is derived from the provisioning key, whose holder administers IAM already,
and the deploy refuses an origin that is not https.

### Drop a message without a record

A `drop` rule that discards the message on arrival would be cheaper. Rejected because a mail an operator cannot see
would contradict the rule that a message is never silently lost. A dropped message keeps its row, its rule and, for
the retention, its content.

### IAM loads adapters by package name

An installation would name an npm package, and IAM would import it at start. A Worker is one bundle and cannot do
that, and on Bun it would run code at start that no build reviewed or locked. Adapters enter through the composition
instead.

### Each application keeps its own transport

Every application would implement the provider call, the error classification, the
idempotency handling and a test stand-in, and hold its own key. Each copy would drift, and none would fail closed. An
application that wants its own provider still has one, through `serve(app, { mail })`.

### Refuse a mailer contract on an installation without a transport

Control would refuse the deploy, and the application would refuse to boot. An installation without a mail provider
could then not run an application that sends any mail, even one whose mail is optional or can wait, and every
upgraded installation would need a provider before such an application deploys. The explicit `none` keeps that state
valid and visible to the job, while a misconfigured transport still fails closed.

### `ctx.mail` on endpoints

A send is external I/O that never rolls back. An endpoint that sends and then fails its commit has sent mail for data
that does not exist, and a lost answer has no record to retry from. The outbox row and the job keep a record.

### An SMTP catcher (Mailpit) for local development

Every adapter is HTTP, so a catcher would need an SMTP adapter that nothing else uses. It would also not show the
idempotency key or the outcome, which are what a developer checks.

### Check an application's links against its registered origins at the reconcile

Rejected because a deploy reconciles the schema before it registers the return origins, so the check would refuse the
first deploy of every application whose e-mail links to itself. `{{appUrl}}`, filled at send time from the registered
origin, links to the application without the application naming an origin at all.

### Check an application's links at send time

Rejected because a message that fails the check could then only be dropped or sent in other words, at the moment a
person waits for it, while the reconcile can refuse every other problem before the deploy completes.

### Keep separate IAM and Operations senders

Rejected because both compositions need the same credential handling, validation, idempotency header, and provider error classification. Duplicating those security-sensitive mechanics creates drift without giving either domain useful independence.

### Use SMTP as the common transport

Rejected for the first adapter because it is not an equally supported, operationally simple primitive in Workers and Bun. An HTTP API uses the portable Fetch surface already used throughout the platform.

### Send through Cloudflare's Workers `send_email` binding

Cloudflare's Email Sending also has a Workers binding, which needs no API token. Rejected for the built-in provider:
a binding exists only inside a Worker that declares it, so IAM's Worker, Control on Cloudflare and on Zerops, and an
application on either cloud could not share one transport configured through `FABRIKA_EMAIL_*`. The REST API is one
`fetch` from every runtime, behind the same registry and the same variables. A binding-backed sender stays possible as
a composition input of a Worker-only composition, the way Directory is one.

## Amended 2026-12-21: Cloudflare compositions may select `cloudflare-binding`

The two Cloudflare compositions, Control's Worker and IAM's Worker, may select `FABRIKA_EMAIL_PROVIDER=cloudflare-binding`
(`@fabrika/email/cloudflare-binding`). Each adds the provider to its registry only while its Worker holds the
`send_email` binding `FABRIKA_EMAIL`, which the deploy declares, restricted to the `FABRIKA_EMAIL_FROM` address, only
for that provider. The provider has no variables beyond the sender. Why: it removes the long-lived Email Sending API token
from the platform Workers. The cost: one more provider name that exists on one runtime only. It is in no other
registry, so every other composition refuses it as an unknown provider, and Control refuses to copy it into a deploy
that does not reach the relay (an application pinned before 0.7.0), because there is no credential to copy.
Everything else keeps one REST transport, the alternative above included.
