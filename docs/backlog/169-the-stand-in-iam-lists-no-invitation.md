---
id: 169
title: The stand-in IAM lists no invitation
blocked-by: []
---

# 169 — The stand-in IAM's `listMembers` lists no invitation

**Summary.** Under `app dev` and in the test kit, a screen that lists a scope value's people shows none of its open
invitations, where production shows them. Effort: S.

## Problem

The stand-in IAM's `listMembers` answers `invitations: []` (`packages/app/src/testing/membership.ts`), though the kit
keeps every invitation it opened and IAM answers the open invitations of the value to a `members.manage` holder
(`packages/auth-core/src/membership.ts`). A person clicking through a preview sees a state production never shows.

## Approach / acceptance

`listMembers` answers the value's open invitations (not accepted, not cancelled, not expired) to a caller that manages
the value's members, as IAM does. Witness: a kit test invites an address, then lists the value and finds the invitation;
after `acceptInvitation` it is gone.

## Touch points

`packages/app/src/testing/membership.ts`, `packages/app/src/__tests__/`.

<!-- Origin: framework gaps an application built on the paved road met on the 0.4.1 React stack. -->
