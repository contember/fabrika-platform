# Outbound email

`@fabrika/email` is the portable outbound-email boundary for Fabrika services.
It runs on both Cloudflare Workers and Bun. The package does not know about IAM,
Operations, templates, action tokens, notification targets, or retry schedules.
Its interface is public: an adapter outside this repository implements the same
`EmailSender` and passes the same conformance kit.

## Contract

An `EmailSender` accepts one message with these fields:

- one recipient address;
- subject and plain-text body;
- an optional HTML body;
- a caller-owned idempotency key (1 to 256 visible ASCII characters; a prefix the
  caller adds must fit inside it);
- an optional reply-to address;
- an optional sender display name, which replaces the transport's own for this
  message;
- an optional one-click unsubscribe URL (`unsubscribeUrl`, an exact `https:` URL): the transport writes
  `List-Unsubscribe: <url>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058);
- optional attachments: at most 20 (`MAX_EMAIL_ATTACHMENTS`), each a name without a path separator or a quote, a
  media type and the bytes. An empty list is none;
- `broadcast`: the message is one of a send to many recipients (a newsletter, an announcement), not mail the
  recipient's own action triggered. It needs `unsubscribeUrl`. Providers keep broadcast mail apart from transactional
  mail, and one (Postmark) pauses a server whose transactional stream carries it.

The attachments, the unsubscribe URL and `broadcast` are part of the content a repeated idempotency key must match.

`send(message, signal)` takes the caller's `AbortSignal`. A successful call
returns an accepted result with a provider-neutral message ID.

Each sender reports its `capabilities`:

| field                         | meaning                                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `idempotent`                  | A repeated send under one key with the same message is not delivered again.                                                               |
| `confirmation`                | `sync`: accepted means the provider took the message. `queued`: it may still drop the request.                                            |
| `maxBatch`                    | The most messages one call carries. `send` carries one, so every built-in sender reports 1.                                               |
| `listUnsubscribe`             | Whether it writes the unsubscribe headers. Absent is no: it refuses a message with `unsubscribeUrl` as `invalid_message`.                 |
| `maxAttachmentBytes`          | The most attachment bytes of one message, every file together. Absent: it refuses a message with any attachment as `invalid_message`.     |
| `refusedAttachmentExtensions` | File extensions it refuses an attachment for, lowercase without the dot. Absent: none.                                                    |
| `attachmentExtensions`        | The only file extensions it sends an attachment with, lowercase without the dot. Absent: any.                                             |
| `minBodyLength`               | The fewest characters a text or HTML body has once trimmed. Absent: any body that is not blank.                                           |
| `broadcast`                   | Whether it sends a `broadcast` message, on its provider's channel for them where it has one. Absent: it refuses one as `invalid_message`. |

Failures use `EmailDeliveryError`. The adapter names a code; one table,
`EMAIL_DELIVERY_ERRORS`, derives `retryable` and `outcome` from it, so an adapter
cannot pair them wrongly. `outcome` is `not_sent` when the provider did not take
the message and `unknown` when it may have.

| code                    | retryable | outcome  | when                                                                |
| ----------------------- | --------- | -------- | ------------------------------------------------------------------- |
| `invalid_configuration` | no        | not_sent | the adapter or the parser refuses its configuration, before any I/O |
| `invalid_message`       | no        | not_sent | the message fails validation; no I/O                                |
| `mail_not_configured`   | no        | not_sent | the installation has no transport (`ctx.mail.available` is false)   |
| `aborted`               | yes       | unknown  | the caller's signal aborted, before or during I/O                   |
| `network_error`         | yes       | unknown  | fetch threw and no signal aborted                                   |
| `request_timeout`       | yes       | unknown  | the adapter's own timeout fired                                     |
| `request_in_progress`   | yes       | unknown  | a request under the same key is still running                       |
| `idempotency_conflict`  | no        | unknown  | a different message was already accepted under the key              |
| `provider_unauthorized` | no        | not_sent | 401/403: credentials, a suspended key, an unverified sender domain  |
| `rate_limited`          | yes       | not_sent | a burst limit                                                       |
| `quota_exceeded`        | yes       | not_sent | a daily or monthly quota                                            |
| `provider_rejected`     | no        | not_sent | any other 4xx, or a 3xx redirect (never followed)                   |
| `provider_unavailable`  | yes       | unknown  | 5xx, or a local store that cannot be written                        |
| `malformed_response`    | yes       | unknown  | a success answer that cannot be parsed                              |

`mayRetryDelivery(error, capabilities)` is the one retry rule: a retryable
error is retried when its outcome is `not_sent`, and an `unknown` outcome only
over an idempotent transport. Over a non-idempotent transport a retry after an
unknown outcome can deliver the message twice.

An error message is a fixed string plus the HTTP status. It never carries a
provider credential, a provider response body, a subject or a message body
([ADR-0019](../decisions/0019-portable-outbound-email.md)).

The package validates the recipient, reply-to and sender addresses, the display
name, the subject, the body and the idempotency key before any provider I/O.

## Configuration

A composition hands the package a provider registry, a name-to-factory map. The
registry is open: a composition can add its own provider. `@fabrika/email/providers`
exports `builtinEmailProviders` (`ahasend`, `brevo`, `cloudflare`, `lettermint`, `postmark`, `resend`, `ses`, `smartemailing`), sorted by name, the
order every help text and refusal lists them in. Memory is never
selected by a variable. Directory is a composition input of IAM, and a `directory`
provider that only a local composition registers (below).

`readEmailTransportConfig(env, registry)` parses the variables and
`emailSenderFromEnv(env, registry)` builds the sender, or answers `null` when no
provider is configured. `pickEmailEnvironment(source)` takes the `FABRIKA_EMAIL_*`
entries from Worker bindings or `process.env`. An empty value counts as absent,
because deploy tooling passes an unset variable as an empty string. A refusal is
one `invalid_configuration` error that lists every missing or invalid variable
by name, never by value. To check the values, the parser builds the provider's
sender, which does no I/O.

| variable                                        | secret | rule                                                                                                                          |
| ----------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `FABRIKA_EMAIL_PROVIDER`                        | no     | absent or `none`: no transport. Otherwise a registry key.                                                                     |
| `FABRIKA_EMAIL_FROM`                            | no     | required with a provider. A bare address, or the legacy `Name <address>`, which is split.                                     |
| `FABRIKA_EMAIL_FROM_NAME`                       | no     | optional display name; refused when `FABRIKA_EMAIL_FROM` already carries one                                                  |
| `FABRIKA_EMAIL_AHASEND_API_KEY`                 | yes    | required for `ahasend`; an API key v2 scoped to `messages:send:{domain}` at least                                             |
| `FABRIKA_EMAIL_AHASEND_ACCOUNT_ID`              | no     | required for `ahasend`; `[A-Za-z0-9-]{1,64}`                                                                                  |
| `FABRIKA_EMAIL_AHASEND_BROADCAST_FROM`          | no     | optional, the address a `broadcast` message is sent from, on the account's Marketing domain; without it, `ahasend` sends none |
| `FABRIKA_EMAIL_BREVO_API_KEY`                   | yes    | required for `brevo`; an API key (v3) of the account                                                                          |
| `FABRIKA_EMAIL_CLOUDFLARE_API_TOKEN`            | yes    | required for `cloudflare`; an account API token with only the Email Sending Write permission                                  |
| `FABRIKA_EMAIL_CLOUDFLARE_ACCOUNT_ID`           | no     | required for `cloudflare`; the account's ID, 32 hexadecimal digits                                                            |
| `FABRIKA_EMAIL_LETTERMINT_PROJECT_TOKEN`        | yes    | required for `lettermint`; a project API token                                                                                |
| `FABRIKA_EMAIL_LETTERMINT_BROADCAST_ROUTE`      | no     | optional, the project's broadcast route slug (`[A-Za-z0-9_-]{1,64}`), default `broadcast`                                     |
| `FABRIKA_EMAIL_POSTMARK_SERVER_TOKEN`           | yes    | required for `postmark`; a server token                                                                                       |
| `FABRIKA_EMAIL_POSTMARK_BROADCAST_STREAM`       | no     | optional, the server's broadcast stream ID (`[A-Za-z0-9_-]{1,64}`), default `broadcast`                                       |
| `FABRIKA_EMAIL_RESEND_API_KEY`                  | yes    | required for `resend`                                                                                                         |
| `FABRIKA_EMAIL_SES_REGION`                      | no     | required for `ses`; the region of the SES identity, `eu-central-1`                                                            |
| `FABRIKA_EMAIL_SES_CREDENTIALS`                 | no     | required for `ses`; `task-role` (the ECS task role, no key) or `keys` (the two variables below)                               |
| `FABRIKA_EMAIL_SES_ACCESS_KEY_ID`               | yes    | required for `ses` with `keys`, refused with `task-role`; an IAM user's access key id                                         |
| `FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY`           | yes    | required for `ses` with `keys`, refused with `task-role`                                                                      |
| `FABRIKA_EMAIL_SES_CONFIGURATION_SET`           | no     | optional, the configuration set every message names (`[A-Za-z0-9_-]{1,64}`)                                                   |
| `FABRIKA_EMAIL_SES_BROADCAST_CONFIGURATION_SET` | no     | optional, the configuration set a `broadcast` message names; without it, `ses` sends none                                     |
| `FABRIKA_EMAIL_SMARTEMAILING_USERNAME`          | yes    | required for `smartemailing`; visible ASCII, no `:`                                                                           |
| `FABRIKA_EMAIL_SMARTEMAILING_API_KEY`           | yes    | required for `smartemailing`; visible ASCII                                                                                   |
| `FABRIKA_EMAIL_SMARTEMAILING_TAG`               | no     | optional, `[A-Za-z0-9_-]{1,64}`, default `fabrika`                                                                            |

Each provider declares its own variables with their secret flag, so deploy
tooling knows which go to secret storage.

## Built-in providers

What each built-in provider offers, and what it has been checked against. "Live" means requests and answers were
recorded on a real account and the received messages inspected; "stubbed" means only the unit tests and the
conformance kit against a stubbed `fetch`.

| provider        | idempotent | confirmation | unsubscribe | attachments | broadcast                            | checked against                                                                                                                             |
| --------------- | ---------- | ------------ | ----------- | ----------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `ahasend`       | yes        | `sync`       | yes         | 12 MiB      | from its Marketing domain, unchecked | live, 2026-10-22                                                                                                                            |
| `brevo`         | no         | `sync`       | no          | 10 MiB      | no                                   | stubbed ([backlog 290](../backlog/290-verify-the-brevo-email-adapter-on-a-live-account.md))                                                 |
| `cloudflare`    | no         | `sync`       | yes         | 3 MiB       | no                                   | accepted answer live, 2026-10-25; refusals stubbed ([backlog 241](../backlog/241-verify-the-cloudflare-email-adapter-on-a-live-account.md)) |
| `lettermint`    | yes        | `sync`       | yes         | 15 MiB      | its broadcast route, unchecked       | live, 2026-10-22                                                                                                                            |
| `postmark`      | no         | `sync`       | yes         | 10 MiB      | its broadcast stream                 | live, 2026-10-22                                                                                                                            |
| `resend`        | yes        | `sync`       | yes         | 25 MiB      | tagged `category: broadcast`         | live, 2026-10-22                                                                                                                            |
| `ses`           | no         | `sync`       | yes         | 24 MiB      | its broadcast configuration set      | stubbed ([backlog 308](../backlog/308-verify-the-ses-email-adapter-on-a-live-account.md))                                                   |
| `smartemailing` | no         | `queued`     | no          | none        | no                                   | stubbed ([backlog 180](../backlog/180-verify-the-smartemailing-adapter-on-a-live-account.md))                                               |

A provider that is not idempotent leaves a message whose outcome is unknown (a timeout, a lost answer, a 5xx) to a
person: it is never sent again automatically (`mayRetryDelivery`). When a provider is checked live, update its row and
its section below.

## HTTP adapters

Every built-in provider extends `HttpEmailSender` (`packages/email/src/http-sender.ts`), which holds what they share:
it validates the sender identity and the timeout (ten seconds by default) when it is built; validates the message,
refuses an unsubscribe URL without `listUnsubscribe` and attachments beyond `maxAttachmentBytes` before any I/O; sends
the request through the portable Fetch surface; and classifies the answer. An adapter supplies only its provider's
mapping: the request for a message, the message ID of an accepted answer, the refusals it tells apart beyond the HTTP
status. The limits a provider sets on a valid message are capabilities (`maxAttachmentBytes`,
`refusedAttachmentExtensions`, `minBodyLength`), which `validateEmailAttachments` and `validateEmailBodies` check
before any I/O and the conformance kit exercises. An adapter checks its credentials before the base checks the sender.
Every other refusal is classified by status alone (`refusalByStatus`): 401 and 403
`provider_unauthorized`, 429 `rate_limited`, 5xx `provider_unavailable`, any other `provider_rejected`. A provider's
error text never reaches an error.

No provider request follows a redirect (`postToProvider` in `packages/email/src/http.ts` sends `redirect: 'manual'`).
A followed redirect would send the credential header and the whole message again to wherever the `Location` points:
Bun forwards custom headers such as `api-key` across origins, and Workers forwards every header, `Authorization`
included. A 3xx, or the opaque answer of a runtime that hides it, is `provider_rejected` with its status: the endpoint
answered without taking the message (`not_sent`), and the same request gets the same answer, so a retry cannot help
and a person fixes the configured URL. It is classified before an adapter's own `refusal`, so no adapter reads a
redirect's body.

A new provider is one module (its sender and its `EmailProvider` declaration), its entry in
`builtinEmailProviders` (`builtinEmailProviderVariables` lists every provider's variables from it), its release in
`builtinEmailProviderSince` (the release after the newest one published without it; the type refuses a provider
without one), its `package.json` export, a unit test and a conformance harness. Control compares a release without a
prerelease tag by its version alone, so `0.9.0` also admits the `0.9.0-dev.*` prereleases published before
`cloudflare`; a provider added between two prereleases names the first prerelease that holds it, as `brevo` names
`0.9.0-dev.17`, and Control then compares the prerelease too. One gap no floor closes: `0.9.0-dev.0` to `0.9.0-dev.4`
hold only `resend` and `smartemailing`, yet the floors `0.8.2` and `0.9.0` admit them: where Control hands the
credential directly rather than through the relay, such an application is handed `ahasend`, `lettermint`, `postmark` or
`cloudflare`, and its boot refuses the variable. The installers, the
Cloudflare workflow and its README read the registry, so neither needs an edit.

A provider that takes a shorter idempotency key than the contract's 256 characters gets one through
`providerIdempotencyKey`: a longer key is sent as `sha256:<hex>` of it, the same digest on every retry.

## Resend adapter

`ResendEmailSender` (`@fabrika/email/resend`) calls the Resend HTTP API. It sends the idempotency key in Resend's
idempotency header and quotes a display name that holds RFC 5322 specials. Capabilities: idempotent, `sync`, `listUnsubscribe`, and `maxAttachmentBytes`
of 25 MiB: it sends attachments as base64 `attachments`, which stays within Resend's 40 MB message bound. It writes the
unsubscribe URL as the two message headers.

A 409 is `request_in_progress` for `concurrent_idempotent_requests` and
`idempotency_conflict` for `invalid_idempotent_request`. A 429 is
`quota_exceeded` for `daily_quota_exceeded` and `monthly_quota_exceeded`, and
`rate_limited` otherwise. A repeated request under its key answers the first `id` and sends nothing, and the retry of a
request that lost a concurrent race gets the winner's `id`. A wrong key is a 401 and a sender on an unverified domain a
403, both `provider_unauthorized`; an invalid recipient is a 422, and a key over 256 characters or a message over
40 MB a 400, `provider_rejected`. Every refusal names its kind in `name`. Resend sends through Amazon SES: the
`Message-ID` is SES's, not the `id`.

A `broadcast` message goes through the same API, which Resend's terms allow for marketing mail sent to one recipient
at a time with consent and an unsubscribe; it carries the tag `category: broadcast`, so the account's logs and webhooks
tell it apart. Checked live: the recipient got it with the message's own unsubscribe headers.

## Postmark adapter

`PostmarkEmailSender` (`@fabrika/email/postmark`) calls `POST https://api.postmarkapp.com/email` with the server
token in `X-Postmark-Server-Token`, through the server's default transactional stream. Postmark has no idempotency
key, and a 200 with `ErrorCode: 0` means it took the message. Capabilities: not idempotent, `sync`,
`listUnsubscribe` (the two headers as `Headers` name and value pairs), and `maxAttachmentBytes` of 10 MiB less one
byte: Postmark counts the decoded bytes of every attachment together, not their base64, and refuses 10,485,760 or more
with a 422 (`ErrorCode` 300); the bodies take up to 5 MB each beside them. It refuses an attachment by its extension
(`ErrorCode` 411): `vbs`, `exe`, `bin`, `bat`, `chm`, `com`, `cpl`, `crt`, `hlp`, `hta`, `inf`, `ins`, `isp`, `jse`,
`lnk`, `mdb`, `pcd`, `pif`, `reg`, `scr`, `sct`, `shs`, `vbe`, `vba`, `wsf`, `wsh`, `wsl`, `msc`, `msi`, `msp` and
`mst`, which the adapter refuses as `invalid_message` before any request.

A refusal is read by its numeric `ErrorCode`, never its `Message`. A wrong token is a 401 (`ErrorCode` 10). A 422 is
`quota_exceeded` when the account is out of credits (405), `provider_unauthorized` for a sender without a signature
(400) or with an unconfirmed one (401) and, per Postmark's documentation, for an account pending approval (412, 413),
and `provider_rejected` otherwise: an invalid recipient (300), an inactive one (406) or a refused file type (411). A repeated request is delivered again. The
`Message-ID` is `<MessageID>@mtasv.net`. Open and click tracking are settings of the Postmark server; with click
tracking on, a one-time link goes through Postmark's redirect.

A `broadcast` message goes through the server's broadcast stream (`MessageStream`), `broadcast` unless
`FABRIKA_EMAIL_POSTMARK_BROADCAST_STREAM` names another; the stream must exist on the server. Checked live: by default
Postmark manages the stream's unsubscribes. It replaces the message's `List-Unsubscribe` with its own one-click link,
appends an unsubscribe footer to the text and the HTML, and keeps whoever uses either in its suppression list, so the
application does not learn of that unsubscribe and Postmark refuses that recipient's next broadcast (406,
`provider_rejected`). The application's own link in the body still works. Managing unsubscribes yourself (handling
`None`) takes Postmark support's approval.

## AhaSend adapter

`AhaSendEmailSender` (`@fabrika/email/ahasend`) calls `POST https://api.ahasend.com/v2/accounts/{account}/messages`
with a bearer API key v2 and one recipient. It sends the idempotency key in `Idempotency-Key`, which AhaSend keeps
for 24 hours and takes up to 255 characters. Capabilities: idempotent, `sync`, `listUnsubscribe`, and
`maxAttachmentBytes` of 12 MiB: AhaSend refuses a message over 20 MiB once its attachments are base64 and
MIME-wrapped.

A 202 carries one result per recipient; a result with `status: 'error'` is `provider_rejected`, without its text,
and any other status with an ID is accepted. A
409 is `request_in_progress`; a 422 whose `message` names the idempotency key (the key reused for another request) is
`idempotency_conflict`, any other 422 `provider_rejected`; and a 404 (no such
account; a key of another account answers 401) `provider_unauthorized`; a malformed request, an unverified sender
domain or a bad recipient is a 400, `provider_rejected`. A request under a key whose first request is still running
waits for it and answers its result with `Idempotent-Replayed: true`. AhaSend renders content as a template only when
the request carries substitutions, which the adapter never sends, so `{{`, `{%` and `{#` reach the recipient as
written. The `id` is the message's `Message-ID`, `<uuid@sender domain>`.

AhaSend's terms (13 October 2026) allow marketing mail through the API only from a domain the account configured as a
Marketing domain, with a `List-Unsubscribe` HTTPS header and an unsubscribe that needs no login. A `broadcast` message
is therefore sent from `FABRIKA_EMAIL_AHASEND_BROADCAST_FROM`, an address on that domain, with the message's own
unsubscribe headers; without it the sender has no `broadcast` capability and refuses one. Not checked live: the test
account has no Marketing domain.

## Lettermint adapter

`LettermintEmailSender` (`@fabrika/email/lettermint`) calls `POST https://api.lettermint.co/v1/send` with the project
token in `x-lettermint-token`, through the project's default route. It sends the idempotency key in
`Idempotency-Key`, which Lettermint keeps for 24 hours and takes up to 255 characters. Capabilities: idempotent,
`sync`, `listUnsubscribe`, and `maxAttachmentBytes` of 15 MiB: Lettermint refuses a request over 25 MB with its
attachments base64. A text or HTML body shorter than three characters, which Lettermint refuses, is `invalid_message`
before any request. An accepted answer counts by its `message_id`, whatever its status.

A repeated request under its key answers 202 with the first `message_id` and sends nothing (no `Idempotent-Replayed` header), a 256-character key is refused with a 422, and a
refusal carries only a `message` (401) or a `message` with field `errors` (422, for an unverified sender domain, an
invalid recipient or a short body). Neither 409 carries a code or a `Retry-After`: the adapter reads the text only to
find "payload", the key reused with another body, which is `idempotency_conflict`. Every other 409, a
concurrent request under the key and, per Lettermint's guide, an earlier one whose outcome is unknown, is
`request_in_progress`: a retry over an idempotent transport cannot deliver twice. As the recipient got them, the
display name was quoted, the subject RFC 2047-encoded, `Reply-To` and both unsubscribe headers written, attachments
byte for byte with their media types and UTF-8 names, and an HTML template unchanged, its links not rewritten. The
`Message-ID` is `<message_id>@lmta.net`. Open and click tracking are settings of the Lettermint project or route; with
click tracking on, a one-time link goes through Lettermint's redirect.

A `broadcast` message goes through the project's broadcast route (`route`), `broadcast` unless
`FABRIKA_EMAIL_LETTERMINT_BROADCAST_ROUTE` names another. A project has only its transactional route until one is
created; a route the project lacks is a 422 that the adapter answers as `provider_rejected`, naming the variable. Not
checked live: the test project had no broadcast route, so how Lettermint treats the unsubscribe headers there is not
known.

## Brevo adapter

`BrevoEmailSender` (`@fabrika/email/brevo`) calls Brevo's transactional email API,
`POST https://api.brevo.com/v3/smtp/email`, with the account's API key in the `api-key` header. The sender is
`sender: {email, name}`, the recipient `to: [{email}]`, the reply-to `replyTo: {email}`, the bodies `htmlContent` and
`textContent`, and an attachment `name` and base64 `content`. Brevo requires an HTML body when a request names no
template, so a text-only message, or one whose HTML is blank, carries its text, HTML-escaped with each line break a
`<br>`, as `htmlContent` too. A 201 carries the `messageId`; one without it is `malformed_response`.

Brevo dedupes an idempotency key that its guide places in the request's `headers` as `idempotencyKey`, a UUID, for 30
minutes. The adapter sends the message's key there as a UUID derived from it (the first 16 bytes of its SHA-256 with the
version 4 bits), the same UUID on every retry. A retry after the window could deliver twice
([ADR-0019](../decisions/0019-portable-outbound-email.md)), so the adapter is **not idempotent**, and an unknown outcome
over it (a timeout, a lost answer, a 5xx) waits for a person, as over Postmark. The key still stops a repeat inside the
window. A repeated key (`duplicate_parameter`), an identical request too soon (`duplicate_request`) or
`Request already processed` is `idempotency_conflict`: Brevo took a request under the key and does not say whether its
content matched, so the outcome is unknown and a person decides.

Capabilities: not idempotent, `sync`, and `maxAttachmentBytes` of 10 MiB: Brevo bounds a message at 20 MB with its
attachments base64. Brevo takes no media type for an attachment and derives it from the file name, and it takes only the
extensions its API reference lists (its `attachmentExtensions`), so the adapter refuses any other file, and a message's
sender name over Brevo's 70 characters, as `invalid_message` before the request. A configured sender name (`FABRIKA_EMAIL_FROM_NAME`, or the display
name in `FABRIKA_EMAIL_FROM`) over 70 characters is refused earlier, as an invalid configuration when IAM, Control or an
installer reads the transport. Through Control's relay the allowlist and the size cap are capabilities, so the relay
refuses a job's attachment of another type (`.json`, `.svg`, `.webp`) when it receives the message, and the job sees
`invalid_message`. Brevo's `headers` take no standard header, so the adapter writes no `List-Unsubscribe`
and has neither `listUnsubscribe` nor `broadcast`: it sends transactional mail only.

A refusal carries a documented `code`, read only to classify it: a 402, `not_enough_credits` or `Insufficient credits`
is `quota_exceeded`; `unauthorized`, `Authentication failed`, `api-key not found`, `permission_denied` and
`account_under_validation` are `provider_unauthorized`; every other answer by its status (401 and 403
`provider_unauthorized`, 429 `rate_limited`, 5xx `provider_unavailable`, any other 4xx `provider_rejected`). An account
that limits its API keys to authorised IP addresses refuses a request from any other with a 401: Workers and Zerops send
from addresses that change, so turn the restriction off for the key's account, or the mail fails
`provider_unauthorized`. Not checked live
([backlog 290](../backlog/290-verify-the-brevo-email-adapter-on-a-live-account.md)).

## Cloudflare adapter

`CloudflareEmailSender` (`@fabrika/email/cloudflare`) calls Cloudflare Email Service's Email Sending REST API,
`POST https://api.cloudflare.com/client/v4/accounts/{account}/email/sending/send`, with a bearer API token. Create
the token on the account with the Email Sending Write permission and nothing else; the account needs Workers Paid and
an onboarded sending domain to send to any recipient. It sends the REST API, so IAM's Worker, Control on either cloud
and an application read one set of `FABRIKA_EMAIL_*`; only the Cloudflare compositions may send through the Workers
binding instead (below). The sender is
`from: {address, name}`, the reply-to `reply_to`, the unsubscribe URL the two message headers, and an attachment
`content` (base64), `filename`, `type` and `disposition: attachment`.

Cloudflare has no idempotency key. Capabilities: not idempotent, `sync`, `listUnsubscribe`, and `maxAttachmentBytes`
of 3 MiB: Cloudflare counts the whole message, attachments included, against 5 MiB, and 3 MiB of files become about
4.1 MiB once base64 and MIME-wrapped, which leaves about 0.9 MiB for the bodies and the headers. A message over the
bound anyway is a 400, a clean `provider_rejected`. Cloudflare bounds a header value at 2,048 bytes, so an unsubscribe
URL longer than 2,046 bytes (the value is `<url>`) is `invalid_message` before any request. It takes transactional
mail only, so it has no `broadcast` capability and refuses a broadcast message before any request.

A 200 groups the recipients into `delivered`, `queued`, `permanent_bounces` and `suppressed_recipients`. A message
whose recipient is a permanent bounce or suppressed is `provider_rejected`, without the address. Otherwise
`result.message_id` is the message ID when the answer carries one. Checked live (2026-10-25, one recipient): a fresh
send answers 200 with `message_id`, an RFC 5322 `Message-ID` in angle brackets on the sender's domain, and the
recipient in `queued`, not `delivered`. The REST guide's example answers only the recipients' status, so the adapter
also takes that shape: without `message_id`, a recipient in
`delivered` or `queued` is accepted under `cloudflare:<idempotency key>`, which names the send and is the same on a
retry of it. A 200 that names neither a message ID nor the recipient is `malformed_response`. A refusal carries numeric codes
in `errors`, which the adapter does not read: per the documentation a malformed request, an invalid or oversized
message is a 400, `provider_rejected`; a bad token a 401, and a token without the permission, an account not entitled
to Email Sending, or sending disabled or paused a 403, `provider_unauthorized`; a 404 (no such account under the path)
`provider_unauthorized`; a 429 `rate_limited`; a 500 or 503 `provider_unavailable`. A repeated request is delivered
again. Only the accepted answer is checked live; the refusals follow the documentation
([backlog 241](../backlog/241-verify-the-cloudflare-email-adapter-on-a-live-account.md)).

### The `send_email` binding on a Cloudflare installation

`FABRIKA_EMAIL_PROVIDER=cloudflare-binding` sends through Cloudflare Email Service's Workers binding
(`CloudflareBindingEmailSender`, `@fabrika/email/cloudflare-binding`), so the platform Workers hold no Email Sending
token (Control keeps its deploy credentials) ([ADR-0019](../decisions/0019-portable-outbound-email.md), amended 2026-12-21). It needs only `FABRIKA_EMAIL_FROM`
(and optionally `FABRIKA_EMAIL_FROM_NAME`) and the same onboarded sending domain as the REST API. Control's and IAM's
deploys declare the binding `FABRIKA_EMAIL` with `allowed_sender_addresses` set to the sender's address, only for this
provider, so an installation on another provider deploys exactly as before. Only those two Workers register it, and
only while they hold the binding; every other composition, and a Worker without the binding, refuses the name as an
unknown provider. An application reaches it through Control's relay alone: Control refuses a deploy that would get the
installation's transport copied in (a job with `mailer: 'installation'` pinned before 0.7.0), naming the pin to raise.

The sender maps the message onto the binding's builder: `from` (the address, or `{email, name}` with a display name),
`to`, `subject`, `text`, `html`, `replyTo`, the unsubscribe URL as the two allowlisted headers, and each attachment as
base64 `content`, `filename`, `type` and `disposition: attachment`. The binding takes no idempotency key and no signal:
an abort answers `aborted` with an unknown outcome and the call is left to finish. Capabilities: not idempotent,
`sync`, `listUnsubscribe`, and `maxAttachmentBytes` of 18 MiB: the binding bounds a message at 25 MiB, and 18 MiB of
files are 24 MiB as base64, which leaves a mebibyte for the bodies and the headers. An unsubscribe URL over the 2,048-byte
header bound is `invalid_message` before the call. A `{ messageId }` answer is accepted; any other answer is
`malformed_response`. A thrown `Error` is classified by its `code`, and the refusal names the code, never the message:

| Binding error                                                                                                              | Code                                       |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `E_VALIDATION_ERROR`, `E_FIELD_MISSING`, `E_TOO_MANY_*`, `E_CONTENT_TOO_LARGE`, `E_HEADER_*`, a `TypeError` without a code | `invalid_message`                          |
| `E_SENDER_NOT_VERIFIED`, `E_SENDER_DOMAIN_*`, `E_EMAIL_SENDING_NOT_READY`                                                  | `invalid_configuration`                    |
| `E_RECIPIENT_*`                                                                                                            | `provider_rejected`                        |
| `E_ACCOUNT_SUSPENDED`                                                                                                      | `provider_unauthorized`                    |
| `E_RATE_LIMIT_EXCEEDED`                                                                                                    | `rate_limited`                             |
| `E_DAILY_LIMIT_EXCEEDED`                                                                                                   | `quota_exceeded`                           |
| `E_DELIVERY_FAILED`, `E_INTERNAL_SERVER_ERROR`, any other code or error                                                    | `provider_unavailable` (outcome `unknown`) |

Switching an existing installation: set `FABRIKA_EMAIL_PROVIDER=cloudflare-binding` in its GitHub Environment, keep
`FABRIKA_EMAIL_FROM` and `FABRIKA_EMAIL_FROM_NAME`, and re-run the platform workflow. A deploy does not remove an
existing Worker secret, so the operator then deletes `FABRIKA_EMAIL_CLOUDFLARE_API_TOKEN` from the IAM and Control
Workers and from the GitHub Environment, and revokes the token. Before revoking it, check that no application on the
installation is pinned before 0.7.0 with a `mailer: 'installation'` job: such a deploy holds a copy of the token, and
its mail stops when the token is revoked, until the application raises its `@fabrika/*` pin and deploys.

## SES adapter

`SesEmailSender` (`@fabrika/email/ses`) calls Amazon SES's API v2, `POST https://email.<region>.amazonaws.com/v2/email/outbound-emails`
(`SendEmail`), with a `Simple` message: the sender `FromEmailAddress` (`Name <address>`; a name outside ASCII as RFC
2047 encoded words, which SES asks for), the recipient `Destination.ToAddresses`, `ReplyToAddresses`, the subject and
both bodies as UTF-8 `Data`, the unsubscribe URL as the two `Headers`, and an attachment `FileName`, `ContentType`,
`ContentDisposition: ATTACHMENT`, `ContentTransferEncoding: BASE64` and base64 `RawContent`. Every request is signed
with Signature Version 4 for the service `ses` by `@fabrika/aws-signing`, the AWS provider's own signer
([ADR-0081](../decisions/0081-the-aws-provider-calls-aws-without-the-sdk.md)): there is no AWS SDK. It signs the very
text it sends, so the body's digest matches.

Credentials (`FABRIKA_EMAIL_SES_CREDENTIALS`):

- **`task-role`**: the ECS task role's short-lived credentials, from the container credentials endpoint ECS names in
  `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, refreshed before they expire, the session token sent as
  `x-amz-security-token`. No key is stored anywhere. The ECS variable is read at the first send, not when the transport
  is configured, because the installers check the configuration on the operator's machine, where no task runs. A send
  without it (no task role, or not on ECS), or one whose credentials cannot be read, is `provider_unauthorized`,
  `not_sent`, before any request to SES: the contract has no retryable code for a missing credential, so a person
  requeues the message. The AWS installation grants the role `ses:SendEmail` on one identity
  ([its guide](../../packages/provider-aws/src/installation/guide.md#send-mail-through-amazon-ses)).
- **`keys`**: an IAM user's access key pair, for an installation off AWS (Zerops, Cloudflare). Give the user only
  `ses:SendEmail` on the sending identity.

SES has no idempotency key. Capabilities: not idempotent, `sync`, `listUnsubscribe`, and `maxAttachmentBytes` of
24 MiB: SES bounds a message at 40 MB once base64-encoded, attachments included, and 24 MiB of files are about 33.6 MB
of base64. SES bounds a header's name and value together at 996 characters, so an unsubscribe URL longer than 978
(the value is `<url>`) is `invalid_message` before any request. A `broadcast` message names
`FABRIKA_EMAIL_SES_BROADCAST_CONFIGURATION_SET` instead of `FABRIKA_EMAIL_SES_CONFIGURATION_SET`, which keeps its
events and reputation apart; without it the sender has no `broadcast` capability.

A 200 carries `MessageId`. A refusal's type is read from `x-amzn-ErrorType` (its part before `:`), else the body's
`__type` (its part after `#`) or `code`, and repeated only in AWS's form: `AccountSuspendedException`,
`SendingPausedException` and `MailFromDomainNotVerifiedException` (400) are `provider_unauthorized`,
`LimitExceededException` (400) `quota_exceeded`, `ThrottlingException` (400) `rate_limited`; every other answer by its
status: 403 (`AccessDeniedException`, a bad signature, an expired token) `provider_unauthorized`, 429
(`TooManyRequestsException`) `rate_limited`, 5xx `provider_unavailable`, and any other 4xx (`MessageRejected`,
`BadRequestException`, a configuration set that does not exist) `provider_rejected`. A repeated request is delivered
again.

SES accepts a message to an address on the account's suppression list and drops it, so `accepted` does not mean
delivered. A new account is in SES's sandbox, which sends only to verified addresses. Bounces and complaints reach SES's
event destinations or, without one, the sender's Return-Path address; the adapter reads neither
([backlog 309](../backlog/309-ses-bounces-and-complaints-reach-the-platform.md)). Not checked live: the request and
every answer follow AWS's API reference, and how SES carries an error's type, which error a spent daily quota answers,
and how large a request it takes are unverified
([backlog 308](../backlog/308-verify-the-ses-email-adapter-on-a-live-account.md)).

## SmartEmailing adapter

`SmartEmailingEmailSender` (`@fabrika/email/smartemailing`) calls
`POST /api/v3/send/transactional-emails-bulk` with HTTP Basic credentials and one
task per request. It sends the content in `message_contents`, so no stored
template is needed. The API has no idempotency key and a 201 only queues the
request. Capabilities: not idempotent, `queued`, no `listUnsubscribe` and no `maxAttachmentBytes`: its API
documents no message headers, so it refuses a message with an unsubscribe URL or an attachment. The API takes up to
five tasks per request; `send` carries one.

The adapter follows the official OpenAPI document. Not verified: the status codes for 403, 5xx and an account whose
sending is still disabled; whether a message without `html_body` is accepted
(the adapter omits it when the message has no HTML); the format rules for `tag`.
The `from` and reply-to addresses must be confirmed in the SmartEmailing account.

## Directory capture

`DirectoryEmailSender` (`@fabrika/email/directory`, Bun and Node only) delivers
nothing: it writes each message as a JSON file in an existing directory, one file
per idempotency key. A repeated send of the same message answers the same message
ID; a different message under the key is `idempotency_conflict`.
`readCapturedEmails` reads them back, oldest first, with the key, reply-to and
sender name. It keeps an unsubscribe URL and attachments within the same 25 MiB bound as Resend. It exists for a local composition and its tests; the files hold the
bodies and their one-time links.

`directoryEmailProvider` (same module) selects it with `FABRIKA_EMAIL_PROVIDER=directory`
and `FABRIKA_EMAIL_DIRECTORY`, an absolute path. `FABRIKA_EMAIL_FROM` is required as for every provider, but the capture does not record it.
It is not in `builtinEmailProviders`. The local stack's Control server registers it,
and `@fabrika/app/bun` passes it to an application's boot as a local-only provider,
which boot adds only under a loopback `FABRIKA_IAM_ISSUER`. Anywhere else the name is
an unknown provider.

## Memory stand-in

`MemoryEmailSender` (`@fabrika/email/memory`, runtime-neutral) keeps what it
accepted in memory, for tests and local development. Its capabilities can be set
to model any transport; by default it keeps an unsubscribe URL and attachments within 25 MiB. A test can make it refuse, be unavailable or unreachable,
lose the answer after it took the message, or run a hook during the call.
`handoffs` lists every call that reached it, with the answer it gave.

## Conformance kit

`describeEmailSenderConformance(name, harness)` (`@fabrika/email/conformance`,
under `bun:test`) registers the cases every sender passes: the capabilities, the
accepted result, field fidelity, refusal of each invalid message without I/O, the
caller's abort, the error table, idempotency, and that no credential, response
body, subject or body appears in an error or a log line. An HTTP adapter's
harness supplies a stubbed fetch and its provider's answers; a local sender's
harness says where it stored what it took. Each built-in sender runs it.

The cases that abort or time out while I/O is in flight, during the request or
while the answer body arrives, run for HTTP harnesses only: nothing outside a
local sender can hold its write open. A local harness gets the already-aborted
case.

`parseProviderVariables(schema, env)` (from the package root) parses a provider's
own variables and refuses in the same form as the built-in providers, so
`readEmailTransportConfig` lists an external provider's invalid variables in its
one refusal.

## IAM composition

IAM selects email independently from its authentication methods. It reads the
`FABRIKA_EMAIL_*` variables above (`EMAIL_CONFIG`) against a provider registry
(`EMAIL_PROVIDERS`): the Worker passes `builtinEmailProviders`, and the Bun
composition takes `createRuntime(source, { emailProviders })`, defaulting to the
same. The Bun composition builds the sender at boot, so a bad configuration
refuses to start.

Cloudflare materialization writes `FABRIKA_EMAIL_PROVIDER`, the sender split into
`FABRIKA_EMAIL_FROM` and `FABRIKA_EMAIL_FROM_NAME`, and the provider's non-secret
variables as Worker vars. The provider's secret variables are Worker secrets under
the same names; they never enter plaintext vars.

The Bun composition also takes a sender as a composition input
(`createRuntime(source, { emailSender })`, the `EMAIL_SENDER` port). IAM refuses it
outside `ENVIRONMENT=local` and beside a configured provider. The local stack passes
a `DirectoryEmailSender` this way; no environment variable selects it.

IAM retries no e-mail automatically: each manual resend issues a new action or
rotates the invitation, so it sends under a new key. Each send carries a 30-second
deadline. When an invitation's first e-mail fails with outcome `unknown`, the
link may have arrived, so the invitation stays open. Any other failure deletes
it. Both answer `delivery_failed`. When the message cannot be rendered, nothing
was sent: IAM deletes the new invitation and the call fails.

When IAM has a provider configured and `FABRIKA_CONTROL_URL` is set, its sender is a
`PlatformEmailSender` to Control's relay with an installation key ([the relay](#the-relay)):

- On Zerops `FABRIKA_CONTROL_URL` is `http://control:3000`, in IAM's setup of the
  generated `zerops.yaml`, and the key is `installationMailKey(FABRIKA_IAM_RPC_KEY)`.
- On Cloudflare the platform workflow passes IAM's deploy
  `https://<FABRIKA_CONTROL_DOMAIN>`, which `packages/iam/fabrika.config.ts` writes as a
  Worker var after checking that it is an origin and that the provisioning key is set.
  The Worker (`iamEnv`, `packages/iam/src/index.ts`) keys it
  `installationMailKey(FABRIKA_IAM_PROVISIONING_KEY)`, derived at the first send: Control
  reaches IAM over a service binding, so neither Worker holds an RPC key. Without the URL
  or the key, IAM sends with its own provider.

The relay always passes IAM's mail and dispatches it with Control's copy of the
transport. An `unknown` outcome then means only that the relay was unreachable. When
the relay refuses a message for good, IAM sends it with its own provider
([rollout](#rollout-of-an-existing-installation)); on the Worker an `http:` URL counts
as such a refusal, so the key never crosses the internet in cleartext. Without a
provider, IAM keeps its manual action-link flow.

IAM owns its enrollment and reset templates, one-time action state, and delivery
behavior. An installation without a sender uses an explicit manual action-link
flow; it does not silently drop an email. Operations still owns its notification
targets, outbox, retry schedule, and operator interface when email alert delivery
is added.

Only an installation administrator (`iam.admin`) receives a manual enrollment or
reset URL. A user administrator's request answers 403 without a sender
([ADR-0058](../decisions/0058-user-administration-is-grantable-on-its-own.md) section 5).
An older release gave a user administrator the enrollment URL of an invited
person. On an existing installation that ran without a sender, the operator
checks for passwords set that way:

1. Through `audit.list` with `action: 'iam.password.enrollment.issue'`, list the
   events whose metadata is `delivery: manual`.
2. Keep each event whose actor does not hold `iam.admin` (neither the built-in
   `admin` role nor a bootstrap mailbox).
3. For each such target, disable the password (`passwords.disable`), which also
   ends its password sessions. Then an installation administrator issues a new
   enrollment, or the person signs in through OIDC.

## The installation's transport

An installation configures at most one transport, for IAM and for the applications
whose jobs declare `mailer: 'installation'`.

- **Zerops.** `fabrika platform install` takes `--email-provider` (`none` by
  default), `--email-from` and `--email-from-name`, or the variables beside them,
  and each variable of the selected provider from the environment only
  (`readInstallationEmail`, `@fabrika/installation-init`). It validates the set and
  writes it on the `iam` and `control` services, service-level, the credentials
  sensitive; it does not copy them into the secrets file. IAM and Control each read
  it at boot. IAM refuses to start on an invalid one; Control starts, logs one line
  naming the variables, and refuses only the deploys that hand the transport.
- **Adding or rotating a transport later.** No command writes it after `install`:
  `platform upgrade` and `platform deploy` write no `FABRIKA_EMAIL_*` and remove
  none, and `install` cannot be re-run. The operator picks a provider the running
  release accepts, sets the variables on `control` and restarts it until it logs no
  invalid transport, then does the same on `iam`, and redeploys the environments that
  use it (`platform guide --provider=zerops`, "Set or rotate the mail transport"). One
  command for it is [backlog 187](../backlog/187-set-or-rotate-the-installation-mail-transport.md).
- **Cloudflare.** `fabrika platform init` requires `--email-provider` (`none` or a
  built-in provider). It writes the provider's secret variables as GitHub Environment
  secrets and the rest as variables, and the workflow passes every built-in
  provider's variables to IAM's deploy and to the control plane's; an unset one
  arrives empty and counts as absent. A re-run writes the values it is given and
  deletes none, so an old provider's variables, a display name or a tag stay until
  the operator deletes them.
- **Control's Worker.** Control's deploy (`packages/control/fabrika.config.ts`) reads
  the set with `readInstallationMail` and writes the provider, the sender and the
  provider's non-secret variables as Worker vars, or `FABRIKA_EMAIL_PROVIDER=none`, and
  the provider's credentials as Worker secrets (`pipeline.secrets`), never as vars. An
  invalid set fails that deploy, naming the variables; IAM's stage refuses the same set
  first. A local Worker gets no transport. The Worker reads its `FABRIKA_EMAIL_*` per
  invocation (`controlEnv`, `src/platform-cf.ts`): none, a transport, or invalid,
  as the Bun process does at boot. An invalid one makes Control refuse each deploy that
  hands the set, and the refusal names the Cloudflare operator step
  (`CLOUDFLARE_MAIL_REMEDY`). A provider no longer selected leaves its credentials as
  Worker secrets of IAM (`prod-fabrika-iam`, or `prod-propustka-worker` on an installation created with the legacy
  names) and of Control (`prod-fabrika-control`, or `prod-vozka`); neither
  reads them, and `wrangler secret delete <NAME> --name <worker>` removes each one
  (`CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` name the account).
- **The deploy's order.** Control's deploy uploads the provider's credentials with
  the Worker version that carries its vars (`deploy-worker`), so no version holds one
  without the other, and a rotated credential serves from the version that brings it.
- **Adding or rotating it on Cloudflare.** Re-run `fabrika platform init` with the new
  values: the workflow redeploys IAM and Control. The environments that use it get the
  new set at their next deploy: `fabrika control deploy --app=<id> --env=<name>`, or
  **Deploy** on the environment in the console. `fabrika control deploy` runs with a key,
  so on a protected environment (`prod` by default) it is a request a person approves at
  the link it prints, or a push to its trigger ref deploys it.
- **Rollout on Cloudflare.** A `fabrika.ref` bump does not rewrite the workflow, and an
  older release's `init` writes the workflow without Control's copy. Bump `fabrika.ref`
  to a release that holds it, then re-run `fabrika platform init --provider=cloudflare`
  with that release's CLI ([release process](release-process.md)), which refreshes
  `.github/workflows/platform.yml` and dispatches it. Until then Control's deploy gets no
  `FABRIKA_EMAIL_*` and writes `FABRIKA_EMAIL_PROVIDER=none`, and an application's mailer
  jobs see no mail, as before. After that workflow run, redeploy each environment whose
  contract has a `mailer: 'installation'` job, as above.

## Applications

An application sends from a cron job that declares `mailer`, through `ctx.mail`
([application runtime](application-runtime.md#e-mail-from-a-job)); an endpoint
never sends. `mailer: 'own'` takes the application's own `EmailSender` from
`serve(contract, { mail })`. `mailer: 'installation'` takes the installation's:

- Control reads its transport from its own `FABRIKA_EMAIL_*` at boot
  (`readInstallationMail`, `packages/control/src/mail-transport.ts`): none, a
  transport, or invalid.
- A Zerops deploy whose approved snapshot records framework 0.7.0 or newer (a
  prerelease compares as its release) hands the relay (`relaysInstallationMail`,
  `platformMailEnvironment`): `FABRIKA_EMAIL_PROVIDER=platform`,
  `FABRIKA_PLATFORM_MAIL_URL` (Control's public origin, from `FABRIKA_CONTROL_DOMAIN`)
  and the environment's `FABRIKA_PLATFORM_MAIL_KEY`, and no provider variable. The
  application's project has no private network to Control's, so the platform proxy
  carries the call to the relay's `protocol` row. Control hands them whatever
  its own transport is: the relay holds what it cannot send. A dry run hands the
  provider and the URL without a key. A Control without a vault
  (`FABRIKA_CONTROL_VAULT_KEY`) cannot issue the key, and a Control without a public
  origin has no address to hand: each refuses the deploy.
- Any other deploy whose approved contract has such a job hands the application the
  whole set (`installationMailEnvironment`), its credentials among the values the
  run's logs redact. Zerops writes every name service-level and sensitive. The
  application builds its sender from its own release's registry, so Control refuses
  the deploy before any effect when the installation's provider is newer than the
  release the approved snapshot records (`builtinEmailProviderSince`, `@fabrika/email/providers`),
  naming the provider, the pinned release and the one it needs. The running version
  keeps running.
- A version on a release before 0.7.0, or one whose snapshot records no release, takes
  the set only where the environment's published version, or the version it runs,
  did too: an application keeps the credential it already held, and gains it nowhere
  else. Control refuses any other such version before it publishes or parks
  (`mailCustodyRefusal`): a new environment, the first mailer job of an environment on
  an older release, a version that moves back from the relay (so a framework upgrade
  across 0.7 cannot be rolled back; the author fixes forward). The line names the
  pinned release and asks to raise the `@fabrika/*` pin to 0.7.0 or newer; the running
  version keeps running. An installation without a transport refuses them too: the
  publication would count as holding the credential once the operator adds one
  ([ADR-0062](../decisions/0062-a-platform-release-serves-older-framework-releases.md) rule 10).
- A Cloudflare deploy hands the set: the Worker runs no relay. An application on
  framework 0.9 or newer runs its jobs in its Durable Object (ADR-0065) and reads the
  set from its Worker's vars and secrets; the provider refuses the set to an older
  release, whose stateless Worker runs no job (`assertStatelessEnvironment`).
- Zerops removes the variables a deploy no longer hands, so an environment that moves
  to framework 0.7 loses the provider's credential at that deploy. A Cloudflare deploy
  writes every `FABRIKA_EMAIL_*` and `FABRIKA_PLATFORM_*` it hands, but a platform URL, as
  a Worker secret, so a credential never lands in a plain Worker variable, and deletes
  the ones it no longer hands.
- Without a transport, a deploy that hands the set hands
  `FABRIKA_EMAIL_PROVIDER=none` and nothing else. The application boots, its mailer
  jobs see `ctx.mail.available` false, and every send fails `mail_not_configured`. An
  installation from before the transport has no `FABRIKA_EMAIL_*` on `control`, and a
  Cloudflare installation whose workflow predates Control's copy hands Control none, so
  each lands here with no operator step.
- With an invalid transport, Control refuses a deploy that hands the set before any
  effect, naming the jobs and the operator step. It does not refuse the approval: the
  transport can change after it.
- `FABRIKA_EMAIL_` and `FABRIKA_PLATFORM_` are framework-only families
  (`isEmailTransportVariable`, `isPlatformTransportVariable`, `@fabrika/auth-core`): an
  application's own variable or secret under one is refused at deploy, and the
  refusal says how to delete it.
- A changed transport reaches IAM and Control when they restart, and an application
  that holds the set at its next deploy. The relay dispatches with Control's transport,
  so a relayed application gets the change when Control restarts.

`ctx.mail` puts a prefix of the installation and the application environment in
front of each key, so applications on one provider account never share one. Over a
transport that is not idempotent, an outbox never resends a message whose outcome
is `unknown`.

## The platform transport key

The key an application environment calls the relay with
([ADR-0064](../decisions/0064-applications-reach-the-platform-over-a-receiver-verified-transport-key.md),
`packages/control/src/platform-transport.ts`):

- one per `<app>@<env>` and receiver (`mail`): `px_` and 160 random bits, which Control
  generates;
- stored as its SHA-256 hash in `platform_transport_keys`; the value is sealed in the
  vault under `platform:platform-key:<app>@<env>:mail`;
- 30 days of life. A deploy reuses the newest key while more than 15 days are left and
  issues a new one otherwise. A replaced key stays valid by its hash until it expires;
  its vault value is deleted at once. Issuing a key also deletes every expired key row
  of the installation.
- A deploy that no longer needs the key deletes its rows and vault values once the run
  succeeds; until then the running version keeps sending with it. A failed, interrupted
  or dry run deletes nothing. Deleting the application environment deletes its rows.

On Zerops the URL is a plain service variable and the key a sensitive one
(`isManagedCredential`, `packages/auth-core/src/managed-environment.ts`). The error-report scrubber keeps the
URL and `FABRIKA_EMAIL_PROVIDER` and redacts the key.

## The relay

Control's mail relay receives installation mail from applications on framework 0.7
and from IAM, records it, gates it and dispatches it through Control's own transport
(`packages/control/src/mail-relay/`). Control's Bun process runs it (Zerops and the
local stack), and so does Control's Worker when it binds its mail queue and content
bucket (`fabrika-mail` and `fabrika-mail-content`, or `fabrika-control-mail` and
`fabrika-control-mail-content` on an installation with the `fabrika` resource names,
[ADR-0024](../decisions/0024-canonical-environment-names.md)); a Worker without them
answers the row with 404.

### The wire

`@fabrika/email/platform` holds both sides of the wire (`platform-wire.ts`):

- `POST <url>/platform/mail/send`, `Authorization: Bearer <key>`,
  `Content-Type: application/json`. Control serves it on the `protocol` row
  `mail-relay` (`POST /platform/mail/*`); any other path under it answers 404.
- An application calls it on Control's public host: the platform proxy serves the
  row there, makes no decision and passes `Authorization` on to the relay. IAM calls
  Control's private origin from the installation's project.
- The body is the `EmailMessage` fields, `broadcast` only when true (so a transactional message encodes as it did
  before the field); each attachment is
  `{ filename, contentType, contentBase64 }` (standard padded base64).
  `encodePlatformMailRequest` writes it in a fixed field order, so the same message
  is the same text. `parsePlatformMailRequest` is the one parser: strict (an unknown
  field is refused) and ending in the package's own message validation.
- The relay reads at most the base64 of 10 MiB of attachments plus 4 MiB. A larger
  body, invalid JSON, and a message that fails validation answer 400
  `invalid_message`. So does a message Control's own sender would refuse: a `broadcast` message while it sends none,
  and attachments it does not send (any, over its `maxAttachmentBytes`, or a file type its `refusedAttachmentExtensions`
  or `attachmentExtensions` refuses). It is refused before it is recorded, unless its key names a message already
  recorded (before the transport changed), which gets that message's answer as any repeated key does; without a sender
  yet, it is held like any message, and the transport decides at dispatch, which checks the same rules again. The
  application's `PlatformEmailSender` reports `broadcast` and its own 10 MiB of attachments whatever Control's
  transport is, because the wire carries no capabilities: it learns otherwise from that first refusal.
- A stored message holding `broadcast` does not parse in a Control older than the field, so rolling Control back
  past it settles those queued or held messages `failed`.
- The answer is `200 { status: 'accepted', messageId }` or `{ error: { code } }`:

  | status | code                    | when                                          |
  | ------ | ----------------------- | --------------------------------------------- |
  | 400    | `invalid_message`       | the body is too large, malformed or invalid   |
  | 401    | `provider_unauthorized` | no bearer, or a key the relay does not know   |
  | 409    | `idempotency_conflict`  | another message was accepted under the key    |
  | 503    | `provider_unavailable`  | the relay cannot look up the key or record it |

`PlatformEmailSender({ url, key, fetch?, timeoutMs? })` (`@fabrika/email/platform`)
is the sender's side. `url` is exactly an http(s) origin. It reads any
`EmailDeliveryErrorCode` from an answer, so the relay's `retryable` and `outcome`
reach the caller unchanged; an answer it cannot read is `malformed_response`, and a
redirect is never followed but refused as `provider_rejected`, as from any provider. So
`url` must be the origin the relay answers on: an `http:` origin is supported where it
is reached directly (Zerops' private `http://control:3000`, the local stack), and an
`http:` origin that only redirects to `https:` fails every send instead of relying on
the upgrade. It
passes the conformance kit. Its capabilities (`PLATFORM_MAIL_CAPABILITIES`):
idempotent, `queued`, `maxBatch` 1, `listUnsubscribe`, and `maxAttachmentBytes` of
10 MiB.

### Acceptance and the gate

- The bearer is an application environment's transport key (hash lookup, unexpired,
  receiver `mail`), recorded as the sender `<app>@<env>`, or IAM's installation key,
  `px_` and the hex of `HMAC-SHA256(<secret>, 'fabrika-platform-mail')`
  (`installationMailKey`), compared in constant time and recorded as
  `installation:iam`. The secret is `FABRIKA_IAM_RPC_KEY` in the Bun process and
  `FABRIKA_IAM_PROVISIONING_KEY` on the Worker (`mailRelay`, `src/platform-cf.ts`);
  without it the relay knows no IAM key.
- The relay records the message in `mail_messages` under
  `UNIQUE (sender, idempotency_key)`, with the SHA-256 of the canonical body as its
  fingerprint. A repeat with the same fingerprint answers the first `messageId`; a
  different one answers `idempotency_conflict`. The recipient, the subject, the bodies
  and the attachments live only in the canonical request: on Postgres in the row's
  `content`, on the Worker in an R2 object of the content bucket that the
  row's `content_ref` names (`messages/<id>.json`), because a D1 row holds at most
  2,000,000 bytes and the relay accepts 10 MiB of attachments. The row also keeps the
  recipient's domain, lowercase.
- On the Worker the object is written before its row, and a `mail_content_uploads`
  record of it before the object. The batch that inserts the row deletes the record
  only once the row names the object. A repeated key discards the new object; an object
  whose row never committed is collected by maintenance an hour later, and only when no
  row names it.
- The gate decides once, when the message is first recorded:
  1. an installation sender: `queued`;
  2. Control has no valid transport (`MAIL_TRANSPORT` none or invalid): `held`;
  3. otherwise the most specific rule of `mail_rules`: the sender's scope with the
     exact domain, then that scope with `*`, then `*` with the domain, then `*`/`*`.
     `pass` → `queued`, `hold` → `held`, `drop` → `dropped`. No rule: `queued`. The
     rule's id is recorded on the message.
- Every decision answers `accepted`. A `queued` message gets one dispatch job.

| state     | meaning                                                |
| --------- | ------------------------------------------------------ |
| `held`    | waits for a person in the console                      |
| `queued`  | waits for the dispatcher                               |
| `sending` | a dispatcher claimed one attempt and sends it          |
| `sent`    | the provider took it; final                            |
| `failed`  | it did not leave; final, a person may requeue it       |
| `unknown` | it may have left; final, for a person                  |
| `dropped` | a rule or a person dropped it; nothing was sent; final |

### Dispatch and maintenance

- The dispatcher consumes the `vozka-mail` queue (`PostgresJobQueue`, in Control's jobs
  table) on its own loop beside `vozka-deploy`, so a long deploy never delays a sign-in
  link. On the Worker it consumes the mail Cloudflare Queue (`<env>-…-mail`) in `queue()`,
  and runs only with that queue and the content bucket both bound. One job sends one
  `queued`, due message.
- A message can have more than one job (a retry, a release, maintenance), and Control can
  run two consumers. Before the send, a job claims the attempt: one guarded update moves
  the message `queued` → `sending` and counts the attempt, only while the message is due
  and its attempts are the value the job read. A job that loses the claim does nothing. The
  outcome is recorded against that claim; a write that finds the claim gone is logged.
- A claim older than 10 minutes (`MAIL_STALE_CLAIM_S`) belongs to a consumer that stopped
  before it recorded the outcome, so the provider may have taken the message. Over an
  idempotent transport the next job claims one more attempt and sends again under the same
  key. Over any other transport, or when the attempts are spent, the message ends `unknown`
  with `dispatch_interrupted`: it is never sent twice automatically.
- It sends through `emailSenderFromEnv` of Control's own `FABRIKA_EMAIL_*`, with a
  30-second deadline, under the key `relay:<sender>:<key>`; a key longer than 256
  characters becomes `relay:` and the SHA-256 hex of `<sender>:<key>`.
- Success marks the message `sent` with the provider's message id. A retryable error
  that `mayRetryDelivery` allows (a retryable `not_sent`, and an `unknown` outcome only
  over an idempotent transport) is retried after one minute, doubled per attempt, at most
  30 days apart, for ten attempts: the last one some 8.5 hours after the first. This is the
  schedule of an application's queue table with its default one-minute tick
  (`@fabrika/db`), which a 0.6 application's outbox retried its mail on; the relay took
  that retry over when the application moved to 0.7. Any other error, and the tenth, makes
  the message `failed` (outcome `not_sent`) or `unknown`. Without a transport a queued
  message waits, spending no attempt, and maintenance enqueues it again until Control has
  one; content that no longer parses fails as
  `invalid_message`.
- An installation message's content is purged as soon as the dispatcher makes it final
  (`sent`, `failed` or `unknown`): it holds a one-time link. Until then the relay keeps
  it for its retries, and the console withholds it from every caller.
- Control's maintenance pass (cron) re-enqueues `queued` messages unchanged for 10
  minutes whose retry is due, and `sending` messages whose claim is stale, at most 100 a
  pass. It purges the content of final messages 30 days after their last change (on the
  Worker at most 100 objects a pass, each object before its row lets go of it, so an
  interrupted purge leaves a row naming a missing object, which reads as purged). It
  collects content objects recorded more than an hour ago that no row names. A held
  message keeps its content.

### The console

The Delivery section's **Mail** page lists messages by state, held first, with a
filter by state and sender. A message's detail shows its metadata and, with
`mail.content.read` and for an application's message only, the recipient, subject,
text, the HTML body in a sandboxed frame that runs no script, and each attachment's
name, type and size. A held message has
**Release** and **Drop**, each with a confirmation. A message the relay would send again
has **Requeue**, with a confirmation. The rules section sets and removes rules,
one change at a time: a change that waits about 15 seconds for another one answers 409.

| action              | grants                                              | scope                                                                |
| ------------------- | --------------------------------------------------- | -------------------------------------------------------------------- |
| `mail.read`         | the list and a message's metadata                   | an application's messages at its app or environment; others globally |
| `mail.content.read` | the recipient, subject, bodies and attachment names | global; never an installation sender's                               |
| `mail.manage`       | release, drop, requeue, and the rules               | global                                                               |

Only `admin` holds them by default. The procedures (`controlRpc.mail`):

- `messages.list({ state?, scope?, cursor? })`: without `scope` it needs a global
  `mail.read`, with one the grant that reads that sender (as `runs.list`); 50 a page.
- `messages.get({ id })`: the content is `withheld` without `mail.content.read`, and
  always for an installation sender, whose mail carries one-time links;
  `purged` once it is gone. `requeueable` says whether a requeue would act now.
- `messages.release({ id })` and `messages.drop({ id })`: act on a `held` message only,
  else 409; record who decided. A release enqueues the dispatch, so on the Worker it
  answers 503.
- `messages.requeue({ id })`: acts on a `failed` message, and on an `unknown` one only
  over an idempotent transport, whose content is kept, else 409. It moves the message to
  `queued` with its attempts spent anew, records who decided, and enqueues the dispatch;
  on the Worker it answers 503. An installation message's content is purged once it is
  final, so it cannot be requeued.
- `rules.list()`, `rules.set({ scope, domain, action })` (one rule per scope and
  domain; `scope` is `*` or an existing `<app>@<env>`, `domain` is `*` or a lowercase
  domain) and `rules.remove({ id })`.

### Rollout of an existing installation

- Migration `0013_mail_relay.sql` adds `platform_transport_keys`, `mail_messages` and
  `mail_rules`. The `mail-relay` row changes the console table, so `platform deploy`
  rewrites `FABRIKA_SERVICE_TABLE_DIGEST`.
- An installation starts with no rules: every application message passes.
- An application environment moves to the relay at its first deploy on framework 0.7.
  The deploy hands Control's public origin, which every installation already sets
  (`FABRIKA_CONTROL_DOMAIN`).
  An older release keeps the set and sends directly; the gate does not cover it.
- IAM moves to the relay with the release whose `zerops.yaml` gives it
  `FABRIKA_CONTROL_URL`. Its `FABRIKA_EMAIL_*` stay.
- On Cloudflare, IAM moves with the workflow that passes its deploy
  `FABRIKA_CONTROL_URL`. A `fabrika.ref` bump keeps the old workflow, and IAM keeps
  sending with its own provider. Re-running `fabrika platform init --provider=cloudflare`
  with the release's CLI rewrites the workflow and dispatches it; IAM's
  `FABRIKA_EMAIL_*` stay.
- Before the upgrade, give Control the same `FABRIKA_EMAIL_*` as IAM. Without a
  transport, Control refuses IAM's messages with `mail_not_configured`, and IAM sends
  each one with its own provider.
- IAM deploys before Control. Until Control runs the new release (a 404, or no key it
  knows), and after the secret IAM's key derives from is rotated until Control holds
  it too, IAM sends with its own provider, logs a warning and writes an audit event
  `iam.mail.relay_fallback` per message (`relayWithFallback`,
  `packages/iam/src/relay-mail.ts`). Fallbacks that continue after the rollout mean the
  relay is misconfigured: its gate and Control's Mail page do not see IAM's mail. It falls back only on such a
  definite refusal, on a redirect from `FABRIKA_CONTROL_URL` (never followed, so the relay
  never saw the message), or on its own relay settings being unusable; a timeout, a network
  failure or another answer may have reached the relay, and fails the send as before:
  an administrator's enrollment, reset or invitation answers 502
  `password action email delivery failed`.
- A provider's refusal of a relayed message shows in Control's Mail page, not in
  IAM's log.

See [ADR-0019](../decisions/0019-portable-outbound-email.md) for the package
boundary and rejected alternatives.
