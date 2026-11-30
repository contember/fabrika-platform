---
id: 309
title: SES bounces and complaints reach the platform
blocked-by: [308]
---

# 309: SES bounces and complaints reach the platform

**Summary.** SES reports a bounce or a complaint after it accepted a message, through a configuration set's event
destination (SNS, EventBridge, Firehose, CloudWatch) or, without one, by mail to the sender's Return-Path. Fabrika reads
neither: the relay records the message as `sent`, and nothing tells the sender, the operator or an application that the
address bounced or complained. Medium; it shares its design with the other providers' suppression events (backlog 217).

## Problem

ADR-0019's contract ends at the provider's acceptance (`confirmation: 'sync'`). With SES the account's suppression list
keeps a bounced or complaining address from being sent to again (SES accepts the message and drops it), which keeps the
account's reputation, but:

- the relay's console shows such a message as `sent`, and an operator cannot see why a person never got their sign-in
  link;
- an application that withdraws consent on a complaint or an unsubscribe never learns of one, as with Postmark's managed
  unsubscribes (backlog 217);
- an account whose bounce or complaint rate climbs is paused by SES, which the adapter then reports only as
  `provider_unauthorized` (`SendingPausedException`) on the next send.

## Approach / acceptance

Decide with backlog 217 one provider-neutral event (recipient, message, kind: bounce, complaint, suppressed, unsubscribed,
when), then for SES:

1. An event destination on the configuration set, preferably EventBridge to an endpoint Control serves, or SNS with its
   signature verified; the AWS installation creates it, and an installation off AWS names a destination by hand.
2. Control maps an event back to its relay message (SES's `MessageId`, which the relay records as the provider's id) and
   records it on the message, visible in the console.
3. The event reaches an application only through the provider-neutral form of backlog 217.

## Touch points

`packages/control/src/mail-relay*`, `packages/provider-aws/src/installation/`, `packages/email/src/ses.ts`,
`docs/reference/outbound-email.md`, ADR-0019.
