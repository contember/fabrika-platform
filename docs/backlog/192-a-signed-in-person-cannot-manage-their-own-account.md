---
id: 192
title: A signed-in person cannot manage their own account
blocked-by: []
---

# 192: A signed-in person cannot manage their own account

**Summary.** Let a signed-in person change their own password on IAM's account page, and link the page from the console's
account menu. Needs ADR-0020 rewritten first. The person's own sign-ins are done
([ADR-0102](../decisions/0102-an-e-mail-signs-a-person-in.md),
[reference](../reference/human-authentication.md#where-a-person-is-signed-in)).

## Problem

Everything a person can do about their own credentials today goes through someone else or through e-mail:

- **Password.** The only ways to set one are the single-use action flows (`/auth/password/enroll`,
  `/auth/password/reset`, `packages/iam/src/auth/password.ts:287-340`), reached from an administrator's issue or from
  `/auth/forgot-password` (`:199-236`), which needs an e-mail sender. A person who knows their password and wants a
  new one has to pretend they forgot it, and without mail cannot do even that.
- **No password section.** IAM's account page (`/auth/account`) lists the person's passkeys, sign-ins and OAuth grants;
  there is no page for a password. The console's account menu
  holds only sign-out, the theme and builder connections (`packages/dashboard/src/routes/_layout.tsx`).

ADR-0020 decides that a person chooses a password only through the action flow ("the same short-lived, single-use
action flow in every installation"). A change with the current password is a second path that ADR does not allow, so
the decision comes first.

## Approach / acceptance

1. **Rewrite [ADR-0020](../decisions/0020-compose-human-authentication-methods.md) in place** to admit a
   self-service change: a person signed in on IAM with a password-origin session replaces their password by proving the
   current one. State what it does to other sessions (below), that it never enables a password for a principal without
   an enabled password account (the first invariant stands), and why re-proving the password is required although the
   session already authenticates the person.
2. **The page lives on IAM's host** (`/auth/account`), which exists (`packages/iam/src/auth/account.ts`); this item adds
   the section below to it, because the password and the `__Host-px_session` cookie are
   IAM's (ADR-0023); the console only links to it. It answers `currentLogin` (`packages/iam/src/auth/sessions.ts:49`)
   and sends anyone without one to sign-in with a same-origin `redirect` back. Server-rendered like the other pages
   (`htmlPage`, `password-pages.ts:296`), every POST behind `sameOrigin` (`packages/iam/src/auth/http.ts:30`),
   `form-action 'self'`, words from the catalog in both languages, the installation's locale.
3. **Change password.** Shown only when the password method is on and the principal's account is `enabled`
   (`passwords.getAccount`, `packages/iam/src/password-db.ts:93`); an OIDC-only person sees where their password
   lives instead. Current password verified with the login hasher; a wrong one counts in its own throttle bucket,
   keyed by principal, and never in the anonymous login buckets (`password.ts:19-39`). The new one passes
   `validatePassword` (`packages/iam/src/password-policy.ts:26`). The write follows the principal-lock rule and audits
   `iam.password.change` as the person (`selfEvent`, `password.ts:348`). `upsertCredential` revokes every password
   session, the caller's included (`password-db.ts:206-209`): the change keeps this browser signed in by issuing it a
   fresh session in the same batch, and ends the others.
4. **The console** links "Account" from the account menu to IAM's `/auth/account`, the IAM origin read as for
   sign-out (`packages/dashboard/src/lib/session.ts`).

Witnesses, on SQLite and Postgres: a change with a wrong current password is refused and throttled after five tries;
a change ends the person's other password sessions and leaves an OIDC session alone (ADR-0020's invariant); the
changing browser stays signed in; a cross-site POST is refused; an OIDC-only person is offered no password form. A browser suite: change the password, sign in with the new
one on a second browser, end the first browser's session from the second.

**Open.** Whether an external principal (ADR-0051) gets the password section too.

## Touch points

`docs/decisions/0020-compose-human-authentication-methods.md`, `packages/iam/src/auth/` (`account.ts`, `password.ts`,
`sessions.ts`), `packages/iam/src/password-pages.ts`, `packages/iam/src/password-db.ts`,
`packages/iam/src/catalog/{index,en,cs}.ts`,
`packages/dashboard/src/routes/_layout.tsx`, `packages/dashboard/src/lib/session.ts`,
`docs/reference/human-authentication.md`, `tests/browser/`.
