---
id: 0020
title: Compose OIDC and password as independent human authentication methods
status: accepted
date: 2026-08-04
---

# 0020 — Compose OIDC and password as independent human authentication methods

## Context

IAM currently assumes every production human session starts at one OIDC provider. A user is considered invited while `external_id` is null and active after an OIDC subject is attached. Sessions require that upstream subject. These shortcuts cannot represent an active password-only user or distinguish which credential created a session.

Installations need three useful configurations: OIDC only, password only, and both. In the combined configuration, password eligibility is per person; enabling password globally must not give every OIDC user an implicit password credential. Password recovery also has to work when outbound email is configured and when an isolated installation has no mail service.

A single `authMode` enum would encode the current cross-product but make each future method add more combined enum values. Coupling password availability to email availability would also make an operational integration silently change the authentication policy.

## Decision

OIDC and password will be independent, explicitly enabled human-authentication capabilities. OIDC-only, password-only, and hybrid behavior are derived from the two switches. Enabling neither is invalid and fails configuration. Existing installations that predate the switches default to OIDC enabled and password disabled; new installations write both values explicitly.

OIDC configuration and secrets are required only when OIDC is enabled. Password configuration never enables itself because an email sender exists.

An installation may name claims the provider's id_token must carry, with their exact values (`OIDC_REQUIRED_CLAIMS`). IAM checks them on every OIDC sign-in before it asks who the person is, so a known person and a bootstrap administrator are refused too: the claim says which organization vouches for the account, which neither the address nor an existing link does. The names are free, because each provider has its own (`hd`, `tid`), and a value that cannot be read stops the start. Sessions already open are left to their cap. A sign-in that waits for its second factor when the rule changes starts again.

An installation may put the provider first on the sign-in page, with the password form folded under it, and give the provider a name for its button (`OIDC_FIRST`, `OIDC_DISPLAY_NAME`). Both are presentation: they enable, disable and refuse no method. The provider first with OIDC off stops the start, because the page would fold away the only way in.

Each user has an explicit password state: disabled, pending enrollment, or enabled. Administrators may permit enrollment, issue a replacement enrollment, issue a reset, or disable password login. They never set or read the password. The user chooses it through the same short-lived, single-use action flow in every installation:

- with email, IAM sends the action URL;
- without email, IAM returns the URL once to an authorized administrator for delivery through another channel.

Only hashes of action tokens are stored. Fetching an action page does not consume its token because mail scanners may follow links; the state-changing form submission consumes it. Login and recovery responses do not disclose whether an email or password credential exists. Password attempts are rate-limited and password selection applies length and common/context password checks without composition rules.

**How long an action's link works.** One hour, with one exception: an enrollment an administrator issues for a person
who has never signed in (`activated_at` is NULL) works for 7 days, as long as an invitation's enrollment below. An
administrator invites people by handing them an enrollment link, and one hour is too short for a person who reads mail
once a day. A reset, an enrollment a public recovery request mails, and an administrator's enrollment for a person who
has signed in before (a password beside an IdP sign-in) keep one hour. The long link is safe for the same reasons the
invitation's is, and only because of these limits, each of which the store enforces at the submission:

- it sets a first password and nothing else: an enrollment is refused once the principal holds a password, whatever set
  it, so a leaked link never replaces a password in use;
- it is for a person who has not started yet: an enrollment that lives longer than one hour is refused as soon as the
  principal has signed in by any route (an IdP claim activates the row), whenever that happened, so a sign-in that
  races the issuance cannot keep it; a one-hour enrollment is refused once the principal has signed in after (or in
  the second of) its issuance. A long link therefore never reaches an account that is in use;
- one link per person and purpose: issuing a new one consumes the earlier one, so an administrator ends a link it sent
  to the wrong place by issuing another, or by disabling password login, which consumes every pending action;
- one use, consumed atomically by the submission; the page a `GET` renders consumes nothing, so a mail scanner neither
  spends nor shortens it; only the token's hash is stored, and the plaintext travels in the URL's fragment, which no
  HTTP request or access log carries;
- the issuing administrator is recorded on the action (`issued_by`) and in the audit log (`iam.password.enrollment.issue`),
  the completion as `iam.password.enrollment.complete`, and the console shows the link's issue time and expiry.

What a leaked long link allows, for up to 7 days: whoever holds it sets the person's first password and signs in as
them, with every grant the administrator gave that principal. That is the invitation's exposure too, whose acceptance
creates the principal with the invited role. It is bounded by the limits above: it never reaches an account the person
already uses, and the person learns of it at the latest when their own link is refused, so the administrator can
disable the account and look at its audit trail; this is the same response a leaked invitation needs. With e-mail
delivery the length adds exposure only for a link that leaks without its mailbox (a forwarded or archived mail, a
scanner's record, a shared browser history): whoever controls the mailbox can already ask public recovery for a fresh
enrollment of a pending principal, so the lifetime adds nothing for them. With manual delivery, which only an
installation administrator receives, the link waits 7 days in whatever channel carried it.

**One minimum password length per installation.** It is 15 code points unless an installation administrator
(`iam.admin`) sets another through IAM's `passwordPolicy.set`; the value is one row in IAM (`password_policy`), every
change is audited as `iam.password_policy.update`, and the console sets it under Settings → Passwords. It applies to
every principal alike, at the next enrollment, reset or invitation enrollment; a stored verifier is never judged again,
so raising it asks nobody to change a password and lowering it weakens none. The value may go down to a floor of 4 on
both runtimes, because both hash with Argon2id at OWASP's cost (below). Whatever the minimum, the whole-password blocklist refuses the 10 000 most common passwords (SecLists) and a few Czech
ones, so a short minimum does not admit `12345` or `heslo`. A row outside the runtime's range applies 15; a read that
fails fails the request, because a fallback would let through a password shorter than a raised minimum.

**Password verifiers.** IAM hashes every new password with Argon2id at OWASP's configuration of 19 MiB, two passes
and one lane (m = 19456 KiB, t = 2, p = 1, a 32-byte tag, a 16-byte random salt, Argon2 version 1.3), on a Cloudflare
Worker and in the Bun process alike. A verifier stores its algorithm and its parameters beside the salt and the tag, so
a cost can change without a migration. Both runtimes run the same WebAssembly build of the reference implementation
(`@phi-ag/argon2`, pinned exactly), which each composition root loads as its runtime allows: workerd compiles no
WebAssembly at run time, so the Worker imports the module and wrangler bundles it compiled; Bun compiles the package's
file. The verifiers older releases wrote, PBKDF2-HMAC-SHA256 (600 000 iterations on Bun, 100 000 on a Worker, whose
production WebCrypto refuses more), still verify; a login that proves one, or an Argon2id verifier of another cost,
replaces it with a current one. That includes a costlier Argon2id verifier (an imported row, or one a later release
wrote before a rollback): the current cost is the one measured to fit a Worker's CPU and memory, so verifiers converge
on it from both sides, and raising it is a release's decision, not a row's. A rehash that fails to write does not fail
the login; the next login tries again. The replacement keeps the person's sessions, because the password did not change, and
happens only while the stored verifier is still the one the login proved, so it never overwrites a password changed in
the meantime. A Worker cannot check a PBKDF2 verifier above its limit, which only a Bun installation could have written;
that person resets the password.

Principal activation becomes independent of OIDC linkage. Sessions record their authentication method. Replacing or disabling a password revokes password-origin sessions while preserving valid OIDC-origin sessions in a hybrid installation. An OIDC sign-in that names another mailbox for a known subject does what a move over SCIM does ([ADR-0091](0091-the-identity-provider-provisions-users-over-scim.md) §2): it ends the person's other sessions, spends their password actions and switches password login off. Grants and that sign-in stay. An administrator whose old and new address are both named in `IAM_BOOTSTRAP_ADMINS` keeps the password, the way in while the provider is down.

An external principal ([ADR-0051](0051-external-principals.md)), a person from outside the organization, authenticates by password or, where the installation allows it, by an e-mailed link or code ([ADR-0102](0102-an-e-mail-signs-a-person-in.md)), a third independent method that is off by default and stands only beside one of these two. OIDC never claims an external principal's row and never creates one: an IdP that presents its mailbox is refused with the fixed reason `oidc_external_principal`, and the human-admission allowlist's bypass for an already-known principal admits only an internal one. Only an installation administrator's audited promotion makes it internal, after which OIDC may claim it; the promotion ends every session and pending password action issued while it was external. Hybrid linking of an internal principal is unchanged.

An invitation may carry the first enrollment of the principal it creates. An application's invitation by e-mail to a
membership role declared external, for a mailbox no principal holds, creates nothing when it is sent. When the
mailbox's owner opens the link, IAM asks for a password instead of a sign-in, and that form's submission creates the
external principal, its enabled password account and verifier, and the membership grant, consumes the invitation and
writes their records in one transaction, then signs the browser in. This enrollment lives as long as the invitation,
7 days, like an administrator's enrollment for a person who has never signed in, because the invitation's own one-time token is the action token: it is mailed
to the mailbox and stored only as a hash, its page is scanner-safe, and only the submission consumes it. It exists only
for a principal the invitation creates. An invitation never sets, replaces or re-enables the password of an existing
principal, a disabled one or one whose password is disabled included; such a mailbox signs in and accepts. A browser already signed in on IAM, as anyone, is refused this enrollment and told
to sign out or use another browser profile, so the new account never replaces a session unnoticed. It needs
password authentication and e-mail to be enabled, and IAM never creates a mailbox the organization names (a bootstrap
admin, or one the human-admission allowlist names by address or domain; `*` names nobody) this way: the invitation is
refused when it is sent. Where the installation lets people sign in by e-mail
([ADR-0102](0102-an-e-mail-signs-a-person-in.md)), the same invitation creates the principal with that method's permission
in place of a password, and asks for none.

The existing bootstrap-admin email list grants authorization only after identity is proven, and never to an external principal. When mail is available, control of a configured bootstrap address may complete the first password enrollment. Without mail, the existing provisioning bearer authorizes the first explicit enrollment; there is no persistent bootstrap password.

**Invariant:** Enabling a human authentication method globally never provisions that credential for a principal, and disabling or resetting password authentication never revokes an independent OIDC session.

**Invariant:** An invitation sets a password only for the principal its acceptance creates, in the same transaction.

**Invariant:** A password action that lives longer than one hour is an enrollment, and it sets a password only for a
principal that holds none and has never signed in, checked when the password is submitted.

## Consequences

- A hybrid installation does not need a special mode implementation; it renders both enabled methods.
- Password-only installations no longer need placeholder OIDC configuration.
- The principal and session schemas gain durable auth-neutral state, and both D1 and Postgres need immutable migrations.
- Password enrollment and reset share one security path, which reduces special cases but makes action-token correctness and throttling load-bearing.
- Manual delivery remains operationally weaker than email delivery because the administrator must choose another secure channel, but it does not weaken token or password storage.
- Adding another human method extends the capability set rather than multiplying combined modes.
- A release that does not know `OIDC_REQUIRED_CLAIMS` ignores it, so the check is on only once IAM runs one that does. On
  Cloudflare that takes a raised `fabrika.ref` and then `platform init`, which refreshes the workflow that passes it.
- An installation that names neither `OIDC_FIRST` nor `OIDC_DISPLAY_NAME` keeps its sign-in page as it was, and an upgrade
  writes neither. On Cloudflare they take the same two steps as the claims above.
- A password login costs one Argon2id derivation, and its first login after the upgrade a second one for the rehash:
  about 45 ms of CPU each in workerd on a current laptop. A Worker on the Free plan (10 ms of CPU per request) cannot
  sign anyone in with a password; the platform already needs the Paid plan, whose default limit is 30 s
  ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). One derivation holds 19 MiB inside
  an isolate's 128 MB, once: a derivation runs synchronously to its end, so concurrent logins on one isolate wait for
  each other instead of adding memory.
- An existing installation converges without a migration or a variable: each PBKDF2 verifier becomes Argon2id at its
  owner's next successful login, and a principal who never signs in keeps a PBKDF2 verifier that still verifies.
- Accepted risk: while both kinds of verifier exist, a login's timing can tell an account still on PBKDF2 from an
  address with no account. A missing account spends one Argon2id derivation (about 45 ms); a PBKDF2 verifier costs its
  own 600 000 iterations on Bun, several times longer, and 100 000 on a Worker, of the same order as Argon2id. So a
  wrong-password probe on the Bun process tells a registered account whose owner has not signed in since the upgrade
  from no account at all, for as long as that owner stays away. It reveals that the address is registered, nothing
  more, and the login throttles bound the probes. Spending the PBKDF2 cost on a missing account instead would only
  move the difference onto every account already on Argon2id, and keep the legacy cost on every probe for good.
- A rollback of IAM to a release before Argon2id refuses every Argon2id verifier, which by then means every password
  set after the upgrade and every account that signed in once since (its PBKDF2 verifier was replaced). Those people
  cannot sign in with a password until they reset it or IAM rolls forward; OIDC sign-in and existing sessions are
  unaffected.
- An installation that lowers the minimum below 15, and especially below 8, accepts a weaker credential: IAM has no second
  factor, and NIST SP 800-63B asks for 15 when a password is the only one and never fewer than 8. The throttles bound
  online guessing per account, the blocklist removes the guesses that come first, and the console warns below 15 and
  more loudly below 8; nothing protects short verifiers in a leaked database. That is the installation's choice, recorded
  in its audit log. A client whose people sign in rarely (partners, candidates) asked for it, and the alternative was
  passwords written down.

- An administrator's enrollment for a person who has never signed in carries an expiry 7 days out; an existing
  installation needs no migration or variable, because the lifetime is decided when a link is issued: links issued
  before the upgrade keep their hour. The two refusals at the submission (a password already held, a sign-in since the
  issuance, for a long link any sign-in) apply to every enrollment, short ones included, so a person who signs in through the IdP first and opens
  the administrator's older link afterwards asks for a new one.
- Accepted risk: the console's link metadata still shows such a refused link open until it expires or a new one
  replaces it; the store, not the metadata, decides.
- Accepted risk: a link handed to a principal that holds broad grants (an administrator-to-be) is worth as much as
  those grants for 7 days. The administrator who issues it chooses the channel, and ends it by issuing another.
- A public recovery request for a pending principal issues a one-hour enrollment, which replaces the administrator's
  7-day link. Anyone who knows the address can do that, as before; the new link goes to the same mailbox, and the
  recovery throttles bound how often.

## Alternatives considered

### Keep every action at one hour

Rejected for an administrator's first enrollment: people who read mail once a day miss it, the administrator reissues,
and each reissue is one more link in the mailbox. The invitation, which carries the same enrollment, already lives 7
days under the same threat model.

### 72 hours

Not taken. It covers a person who reads mail once a day, but not one away over a long weekend, and a second lifetime
for the same enrollment, beside the invitation's, would be a rule to explain without a threat it answers: the limits
above, not the length, are what keep a leaked link from reaching an account in use.

### A configurable lifetime

Rejected. IAM configures no other link's lifetime (the invitation's and a handoff code's are constants too), and a
value an installation can raise without a ceiling turns the bound above into a setting.

### 7 days for every administrator's action

Rejected. A reset, or an enrollment for a person who already signs in through the IdP, would let a leaked link take
over an account in use; those keep one hour.

### Spend pending enrollments when an IdP claims the principal

Not taken: the claim would need to know about password actions, and an enrollment issued after a sign-in (a password
beside the IdP) must still work. The submission decides instead: a link longer than an hour is refused once the
principal is activated at all, so the check never depends on which of the issuance and a racing first sign-in came
first, and a one-hour link once the activation is not older than its issuance.

### Set the minimum through an environment variable

Rejected because it would record no actor and no time, need a redeploy (and on Cloudflare a change of the generated
workflow) to answer a client's request, and could not be shown or changed in the console. The installation's other
presentation of IAM, its logo ([ADR-0066](0066-the-installation-shows-its-clients-logo.md)), is kept the same way.

### A minimum per application or per kind of principal

Rejected because a password belongs to the principal, which spans applications: one person would meet different rules
for the same credential. A lower minimum for external principals only was considered and left out; the installation
asked for one rule for everybody.

### A hard floor of 8

Rejected for the same client: 8 is NIST's minimum only beside a second factor, which IAM does not have either, so it
draws no line the installation's own risk decision does not. The floor of 4 keeps a password from becoming a PIN.

### PBKDF2 at each runtime's own cost

Rejected. Production Workers refuse PBKDF2 above 100 000 iterations, a sixth of OWASP's 600 000, so a Worker's
verifiers were six times cheaper to attack offline than the same installation's on Zerops, and a Worker had to keep 15
as its floor. Argon2id is memory-hard as well, which takes away most of the advantage of a GPU, and the same cost runs
on both runtimes.

### Bun's native Argon2id on the Bun process

Not taken for now. Bun's `node:crypto` and `Bun.password` derive Argon2id natively, off the event loop, and the tags
are the same, so a verifier would not change. The WebAssembly build runs synchronously and holds the process's event
loop for one derivation (about 45 ms on a current laptop); one build on both runtimes keeps one code path and one set
of tests. Moving the Bun root to the native engine is local to `src/node/password-hashing.ts`.

### Another WebAssembly Argon2id

`hash-wasm` compiles its embedded WebAssembly at run time, which workerd refuses. `argon2id` (OpenPGP.js) has had no
release since 2023. A pure-JavaScript Argon2id (`@noble/hashes`) runs everywhere but several times slower, which a
Worker pays in CPU time on every login.

### Use `authMode: 'oidc' | 'password' | 'hybrid'`

Rejected because hybrid is only the presence of both methods. An enum duplicates that fact and grows combinatorially when another method is added.

### Let administrators assign temporary passwords

Rejected because administrators would learn user credentials and IAM would need a second forced-change lifecycle. A one-time enrollment link gives the user sole knowledge of the password in both email and manual-delivery installations.

### Require email for password authentication

Rejected because some single-tenant installations intentionally have no mail service. Manual delivery can reuse the same one-time action securely; only self-service recovery is unavailable until a sender is configured.

### Store a password bootstrap secret in deployment configuration

Rejected because it creates a long-lived authentication bypass whose consumption and rotation require more durable state. The existing provisioning bearer already defines the machine bootstrap trust boundary.
