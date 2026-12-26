---
id: 342
title: An administrator cannot link a person to another account of the identity provider
blocked-by: []
---

# 342 — An administrator cannot link a person to another account of the identity provider

**Summary.** IAM links a person to the provider's subject at the first sign-in (`principals.external_id`) and nothing
moves that link. A person whose account at the provider changed, but whose address did not, is refused with
`unknown_principal` until an administrator erases them and invites the address again, which gives them a new id. Effort: M.

## Problem

- It shows when an installation starts to require claims (`OIDC_REQUIRED_CLAIMS`) after people signed in: somebody who
  used a private account opened on the organization's address is refused with that account, for its missing claim, and
  with the organization's account, for its other subject.
- The same happens when an organization makes an account anew, or moves to another provider, whose subjects are others.
- Erasing loses the person's grants, keys, second factors, passkeys and the invitations they sent. What applications recorded under the old id
  (`created_by`, memberships of their own) stays with an id nobody has any more. A bootstrap administrator has to leave
  `IAM_BOOTSTRAP_ADMINS` first, and nobody can erase their own account.
- Refusing the second subject by itself is right: a new subject on a known address may be another person.

## Approach / acceptance

- An installation administrator can unlink a user's account at the provider: `external_id` becomes NULL, so the next
  sign-in with the verified address claims the row, the way it claims an invited one.
- In the same transaction every session of the user is revoked and pending password actions are spent, as on a promotion
  to internal (`promotePrincipalUseCase`), and an audit event is written. The person's keys, grants, passkeys and second
  factors stay.
- Decide how a second factor protects the claim: whoever holds the address at the provider gets the person's grants, so a
  user with a second factor should prove it before the new subject is linked.
- An unlinked user that nobody claims for some days should not stay open for ever: consider an expiry as for an invitation.
- Refused for an external user, a service and the caller's own account.
- Tests: the organization's account signs in after the unlink and keeps the id and the grants; the old account does not
  sign in again; the refusals above; the audit event.
- `docs/reference/human-authentication.md` says to use it instead of erasing.

## Touch points

`packages/iam/src/resolve.ts` (`resolveUserPrincipal`), `packages/iam/src/repositories/principals.ts`,
`packages/iam/src/admin/principals.ts`, the console's page of a person, `docs/reference/human-authentication.md`.
