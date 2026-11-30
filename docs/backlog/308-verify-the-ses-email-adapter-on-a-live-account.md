---
id: 308
title: Verify the SES email adapter on a live account
blocked-by: []
---

# 308: Verify the SES email adapter on a live account

**Summary.** The SES adapter follows Amazon SES's API v2 reference (November 2026) and passes the conformance kit
against a stubbed `fetch` only; the installation's grant follows the Service Authorization Reference. Confirm their
unverified points on a live account before an installation relies on them. Small; needs an AWS account with a verified
SES domain identity, out of the sandbox for the bounce and complaint cases, and the AWS installation's first live run
for the task-role half.

## Problem

`SesEmailSender` (`packages/email/src/ses.ts`) sends through `POST /v2/email/outbound-emails`, signed with SigV4 by
`@fabrika/aws-signing`. It reports `idempotent: false`, `confirmation: 'sync'`, 24 MiB of attachments,
`listUnsubscribe`, and `broadcast` only with a broadcast configuration set. The documentation leaves these open, and the
adapter guesses:

- how a refusal names its type: the adapter reads `x-amzn-ErrorType`, then the body's `__type` or `code`;
- which answer a spent daily sending quota is (taken to be `LimitExceededException`, 400, `quota_exceeded`) and which a
  maximum send rate (`TooManyRequestsException`, 429, or `ThrottlingException`, 400);
- the largest request SES takes: 40 MB per message once base64-encoded, and whether the JSON request around the
  `Simple` message has a bound of its own;
- how the recipient sees an RFC 2047 encoded display name, `Reply-To`, both unsubscribe headers and an attachment's
  media type;
- that `ses:SendEmail` on the identity and `configuration-set/*`, with the region a wildcard, is what SES v2's
  `SendEmail` checks (the installation's grant, `packages/provider-aws/src/installation/mail.ts`), and that a task role
  without it answers 403 `AccessDeniedException`;
- that the task role's session token in `x-amz-security-token` is accepted, and an expired one answers 403
  `ExpiredTokenException`.

## Approach / acceptance

On an account with a verified domain identity:

1. Send a text-only message, an HTML message with an attachment, a reply-to, a non-ASCII display name and an unsubscribe
   URL, once with keys and once from an ECS task on its role; record each request and answer and the received message.
2. Provoke an unverified sender, a recipient refused in the sandbox, a configuration set that does not exist, a role
   without the grant, a bad signature, an oversized message, and a suppressed recipient (accepted and dropped).
3. Correct the adapter's mapping, its capabilities and its tests (`ses.test.ts`, the conformance harness's answers), and
   the grant if SES checks another resource, to the recorded answers.
4. Record the confirmed facts in `docs/reference/outbound-email.md` and mark the provider `live` in its table.

## Touch points

`packages/email/src/ses.ts`, `packages/email/src/__tests__/ses*.test.ts`, `packages/provider-aws/src/installation/mail.ts`,
`docs/reference/outbound-email.md`.
