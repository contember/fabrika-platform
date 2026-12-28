---
id: 0102
title: An e-mail signs a person in, with a link or a code, when an installation allows it
status: accepted
date: 2026-12-24
---

# 0102 — An e-mail signs a person in, with a link or a code, when an installation allows it

## Context

A person from outside the organization ([ADR-0051](0051-external-principals.md)) signs in with a password only, and
an application's invitation creates their account only where passwords are enabled. For a client who opens an
application twice a month that is the wrong credential: they reset it each time, through a link in their mailbox. The
mailbox already decides who gets in; the password adds a step and a secret to lose.

What a mailbox sign-in has to survive makes it a decision rather than a form:

- **Mail scanners open links**, some of them run the page's scripts, and some click. A link that signs in on `GET` is
  spent before the person sees it, or signs in the scanner.
- **The browser that asked is often not the one that opens the mail.** The request is made on a computer and the mail
  read on a phone; an installed web app on iOS has its own cookies, so a link opened from the mail application never
  reaches it.
- **The request form is public.** Its answer, or the time it takes, must not say who has an account.
- **A person who comes every month should stay signed in**, and one who stopped coming should not.
- `sessions.authentication_method` lists the methods in a `CHECK`. SQLite cannot change one, so every new method
  rebuilds the table that every session, handoff code and OAuth grant hangs on.

## Decision

**IAM gets a third independent sign-in method, `email`, off by default. A person who asks for it gets one message
with a link and an eight-digit code. The link signs in the browser where the person confirms it; the code signs in only
the browser that asked. Both spend the same attempt, once.**

### Who may use it

- **The installation switches it on** (`EMAIL_SIGN_IN_ENABLED`), beside OIDC and password
  ([ADR-0020](0020-compose-human-authentication-methods.md)), and says for whom: `EMAIL_SIGN_IN_FOR` is `external`
  (the default) or `everyone`. Without a mail transport IAM refuses to boot, because a method that can only fail
  should not be offered.
- **It is never the only method.** IAM refuses to boot with neither OIDC nor passwords beside it: each person's
  permission is given by somebody already signed in, so an installation's first administrator has no way in by mail.
- **Each person needs their own permission**, `principals.email_sign_in_at`. Switching the method on sets it for nobody.
  An invitation that creates its person sets it, and an administrator may, for one person or for every external one. For
  all of them at once the administrator confirms their number, and IAM gives it to exactly that many or to none.
  Taking it away ends the person's sign-ins of this method, finished or not, in the same transaction, and giving it back
  revives none.
  Accepting an invitation with an account that exists changes nothing about how that person signs in, as it never sets
  their password ([ADR-0020](0020-compose-human-authentication-methods.md)).
- Both are read when the link or the code is used, not only when the mail was asked for: a person disabled, or a
  method switched off, in between signs nobody in. They are read again at every use of the session, so narrowing the
  method to external people ends the sessions of internal ones.
- A confirmed second factor is asked for after the link and after the code: the mailbox is one factor. Every login opens
  its session through `issueSession`, which asks by default and names the two methods it does not ask (the local-dev
  bypass and a terminal's assertion), so a method added later is asked too.

### The link

- 32 random bytes; IAM stores their SHA-256. It carries them after the `#`, so no request, proxy log or `Referer` holds
  them.
- **Opening it changes nothing.** `GET` serves a page. The page's script reads the token and asks IAM what it is, which
  spends nothing either, and shows a button. Only the button's `POST`, from IAM's own page, spends it.
- It works in any browser, because the person's mailbox is the proof. In another browser than the one that asked, the
  page says where and when the request was made and also shows the code, for the person to type into the browser or
  installed application they came from. In a browser that is signed in already it says whose sign-in ends and who comes
  in its place.
- A link that no longer works offers a new message to the same mailbox without naming it.

### A link an administrator sends

An administrator may mail a person a link nobody asked for. It is an attempt like any other, with no browser of its own: it
carries no code, its page says nothing of who asked, and a newer one ends only the one before it. The administrator learns
the address it went to and never the link, so sending one lets nobody sign in as the person. It has a limit of its own, 5 to
one address in 15 minutes, which the person's requests do not spend.

### The code

- Eight digits, written by four, `HMAC(key, attempt id)` under a key derived from IAM's signing key for this purpose
  alone. **IAM stores it nowhere**: a hash of eight digits is found by trying them all. The message itself, link and
  code, waits in the mail transport until it goes out, where the installation's queue keeps it readable ([backlog 202](../backlog/202-relayed-mail-content-is-plaintext-at-rest.md)). Rotating the signing key ends the codes already
  sent, and no link.
- **It works only with the attempt's cookie**, which the requesting browser holds. Whoever reads a code over someone's
  shoulder, or out of a mail, has no browser to type it into. It lands where its message was asked for, like the link.
  Typed into the page of another application, it lands where that page was going, because the browser lets a form
  redirect to its own application alone (`form-action`). So the page of an application whose registered origin changes
  while it is open signs the person in without taking them there, like every other form of IAM.
- Every try is counted before it is compared, in one statement whose answer decides: 5 on an attempt, 20 a day on an
  address and 100 a day from a client address, where a code that signed in is taken back. Out of tries, the code is
  refused even when right, and the link still works: otherwise anybody who knows an address could lock its owner out.
  The installation has no count of its own, because whoever used it up would take the code from everybody. The page is
  the same for a wrong code and for one too many, or it would say that somebody else tried. The count comes before the
  comparison, so two right codes at the very moment of the day's last try end like two wrong ones: one is refused and
  the day is over.

### The message

IAM writes the link, the code, how long they last and the advice to read the code to nobody. An application words the
subject and an introduction that stands before them (`signIn` in its `mail`), with its name in it and no address but
a mailbox: the message has one link, IAM's. The contract build and IAM refuse an introduction with one, and a name that
reads as an address leaves IAM's own words.

### One attempt, spent once

The link and the code are two proofs of one row (`email_sign_in_attempts`). It is spent by one guarded `UPDATE` that a
single request can win. It lives 15 minutes. A new request ends the earlier attempts of its own browser, and never
another browser's, or typing someone's address would cancel their sign-in. (Two first requests sent at once, before the
browser holds a cookie, are two browsers to IAM, and both mails work.) A refused request ends nothing, so the message
already sent keeps working. The exception is requests at the very moment the installation reaches its own limit: that
one is charged by a message going out, after the attempt is open. A sign-in that fails once the attempt is spent,
because the session cannot be written, costs the message, and the person asks for another; they stay activated, as after
a failed sign-in at an identity provider. Disabling a person, signing them out everywhere, moving them to another
mailbox and taking the method away end their attempts in the same transaction: the open ones, and one spent moments ago,
whose sign-in is still asked for a second factor or on its way to its session.

### An invitation creates its person with one button

Where the method is on, an invitation that may create its person ([ADR-0051](0051-external-principals.md)) asks for no
password. Its page names who invites where, and "Enter" creates the person with this method's permission, accepts the
invitation and signs the browser in, in the transaction that creates a person with a password today. It wins over the
password form where both methods are on: a person who can come back by mail has nothing to choose.

- **The page reads the invitation before the button and changes nothing**, by the same rule as the sign-in link.
- **An invitation never signs in an account that exists.** It is a link that lives 7 days, and forwarded or found it
  would be a week-long key. The page offers a sign-in mail to the invited address, and the invitation goes with that
  attempt (`email_sign_in_attempts.invitation_id`): once the person is signed in, second factor included, IAM accepts
  it, with the inviter's authority as it is then. A refusal leaves them signed in and says why. A new message in place
  of one that ran out is for the same invitation.
- **An invitation that no longer works offers the same mail**, and asks for the address only where IAM no longer knows
  the link. Whoever holds the token reads whether it was used; they hold the invited mailbox's mail.
- **Asking to sign in with an invited address sends the invitation again**, with a new link in place of the old one and
  the validity it had left, so asking forever keeps no invitation alive. The old link works again when the message could
  not be sent.

### A person sees where they are signed in, and ends it

IAM's account page lists the person's own logins that still work, with the browser and system each came from, the
country where the runtime knows it, and the day it was last used, and ends one, all the others or all of them. IAM keeps
for it the label and the country, never the address or the whole `User-Agent`. The day of the last use is recorded for
every method, at most once a day; only this method's end moves with it.

### The answer says nothing

- The answer to a request is the same page, status, headers and cookies for a known address, an unknown one, a disabled
  person, a person who signs in another way and a refused request.
- **It does not depend on time either.** Before the answer IAM checks the origin, the shape and the limits, and writes
  an attempt that names nobody, whatever the address: the database gets the same statements. Finding the person, naming
  them on the attempt and sending the mail happen after the answer. A code for an attempt that names nobody is computed,
  compared and refused like a wrong one. A browser that already signed somebody in has IAM read that person first,
  whatever address is typed, so its answers say at most that the address is the one its sign-in page already offers.
- The message says what the page does not: a person who may use the method gets the link and the code; an invited one
  their invitation again; a known one who signs in another way is told which way, with no link; an unknown address and a
  disabled person get nothing.

### The limits

An address gets 5 messages in 15 minutes and 20 a day, and 5 of the 20 at most because of one client address. A client
address makes 30 requests in 15 minutes, and an installation sends 1000 messages in 15 minutes. They are charged for an
address nobody has too, or the limit would be the oracle; the installation's limit counts only messages that go out, so
made-up addresses cannot spend it. Who showed that the address is theirs spends limits of their own, 5 and 20 again: a
browser that already signed the person in (the known-device cookie), and whoever asks by an invitation's link or by a
sign-in link that arrived there in the last day. So strangers who exhaust an address' limits do not lock its owner out
of the browser they use, nor out of a new one while they have such a link.

An installation may not see its clients' addresses. All of them then share 300 requests in 15 minutes, and the counts of
one client, for an address and for codes, do not exist: one client can use up an address' 20 messages for the day, and its
20 codes.

### How long it lasts

- A session of this method ends 90 days after the person last used an application (`EMAIL_SESSION_DAYS`, 1 to 365), and
  365 days after the sign-in whatever happens. It moves at most once a day (twice with a setting of one day), when an
  application renews its token, because that is the one moment IAM regularly sees a person working. The cookie outlives
  it up to the 365 days: the row decides, not the cookie.
- **It ends with the mailbox that opened it.** When the identity provider names another mailbox for a person, over SCIM
  or at a sign-in, the permission, the sessions of this method and the open messages end: they were for whoever reads
  the old one. They end too when IAM cannot give the person the new mailbox, because another principal holds it: a
  sign-in goes on with the old address and SCIM answers 409, but the provider no longer vouches for that address. IAM
  ends the three in a transaction of their own, with an audit record when any of them was there, and a sign-in or a SCIM
  request that cannot write it fails. SCIM ends them for every refused write that names another mailbox, whatever
  refused it: a provider often sends the address as the `userName` too, and then that collides first.
- **It ends with a promotion.** Making an external person internal ([ADR-0051](0051-external-principals.md)) ends the
  same three, because an internal person may reach more. An administrator gives the permission anew where the method is
  on for everyone.
- "This is not my computer" makes a session of 8 hours that does not move, in a cookie that ends with the browser, and
  the browser is not remembered. The choice is made where the login opens: with the request in the browser that asked,
  on the link's page in any other, and on the page of an invitation that creates its person.
- The other methods keep their lengths.
- **It replaces the login its browser holds.** A link opens in the browser the person's mail client picks, which may be
  signed in already, as another person or as the same one for 90 days on a computer that is not theirs, and the
  applications would go on with the sessions of that login. It ends in the transaction that opens the new one, as a
  sign-out ends it: with its application sessions and the connections approved under it. An application may serve a token
  it already holds for up to 30 seconds more ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)).

### The list of methods leaves the database

`sessions.authentication_method` keeps no list. The type `AuthenticationMethod` holds it, and `sessionUsable` answers
for each value and refuses one it does not know. What the database still checks is the shape: which methods carry an
identity provider's subject, and that only a terminal's session names a terminal. The next method needs no rebuild.

**Invariant:** a session is usable only while `sessionUsable` knows its method and the installation still allows it. A
method this release does not know opens nothing.

## Consequences

- An external person needs no password, and an installation may run with OIDC for its staff and e-mail for everybody
  else. An invitation can create an account with the password method off.
- **The mailbox is the account.** Whoever reads it signs in, as with a password reset today. A person with more to
  protect confirms a second factor.
- **Guessing codes stays possible, and rare.** 20 tries a day at one account are 1 in 5 million. 100 accounts give 1 in
  50 000 a day and take 20 client addresses; 1000 accounts give 1 in 5000 a day, about 7 % in a year, and take 200. One
  client address has 100 tries however many accounts there are, 1 in a million a day. Each guessed account gets 4
  messages a day it did not ask for, and the refusals count towards the sign-in signals, so a rise is visible. A
  confirmed second factor stops a guess that hits.
- **Somebody with 4 client addresses can use up an address' messages for the day**, and with one where IAM sees no client
  addresses. That keeps the owner out of browsers
  that do not know them, unless they hold a link of the last day, and not out of the ones that do.
- A person talked into reading their code to someone who asked for it signs that someone in; the message asks them never
  to, and the link's page says which browser asked and when.
- Without JavaScript the link's page cannot read what follows the `#`, so the person types the code.
- Mail becomes a condition of signing in: an outage of the transport keeps new sign-ins of this method out, and running
  sessions in.

**Existing installations.** The method is off, and the sign-in page, the invitation pages and session lengths stay as they
are. The account page gains the list of sign-ins, where one from before this release says neither its browser nor its last
use. An application may name the invited person (`recipientName`) only once its installation's IAM runs this release: an
older one refuses the option. The release brings three migrations, which run before its code does. `0058` only adds,
`0062` adds an index. `0059` changes `sessions`:

- On Postgres it replaces two constraints and adds four columns.
- On D1 it rebuilds the table. Dropping it would delete, by cascade, the rows of the five tables that hang on it
  (`auth_codes`, `oauth_grants`, `oauth_codes`, `oauth_refresh_tokens`, `oauth_device_authorizations`), so the file
  keeps them aside and restores them. A test derives that list from the schema and compares every row. A sign-in
  opened while the file runs may be lost, and the person signs in again. An operator rehearses it on a copy first
  ([the procedure](../reference/cloudflare-platform.md#rehearse-a-table-rebuild-on-a-copy-of-iams-d1)).
- **Going back to the release before** needs no migration back. It inserts sessions with its own list of columns, which
  the new ones do not disturb, and refuses a session of a method it does not know: those people sign in again once the
  newer release is back, and password and OIDC keep working.

An application's proxy from before this release does not know that a session ends with the browser, and keeps the
application's cookie of a "not my computer" sign-in for its 8 hours. An application may word the message (`signIn` in its
`mail`) only once its installation's IAM runs this release: an older one refuses the kind it does not know.

Switching the method on takes the new variables. A new installation names `email` in `--auth-methods`, beside OIDC or
passwords. On an existing one the variables go where its provider's next upgrade keeps them
([the reference](../reference/human-authentication.md#turning-it-on) has the steps):

- **Cloudflare:** `platform init` runs again with `email` among the methods. It writes them to the GitHub Environment and
  brings a workflow that passes them.
- **Zerops:** they are set on the `iam` service, which no deploy or upgrade writes them to.
- **Azure:** they are added to the installation's record, which every upgrade writes over the container app's own.
- **Google Cloud:** `platform install` runs again with `email` among the methods. It keeps them in the installation's
  secret, which every upgrade applies.
- **AWS:** they are written as parameters of the `iam` task, and `platform upgrade` starts IAM with them.

The people it is for are then allowed in the console.

## Alternatives considered

### A link alone

Rejected. It cannot sign in an installed web app, or the computer beside the phone that holds the mail.

### An invitation that signs in whoever holds it

Rejected. It is the shorter way for a person with an account, and makes every invitation in every mailbox a login for a
week. Creating a person gives away only what the invitation itself gives.

### Send an invited person a sign-in mail too

Rejected. There is nobody to sign in before the invitation is accepted, and a mail that says so would tell a stranger's
mailbox what the page may not.

### A code alone

Rejected. It is typed on every sign-in, and a person can be talked into reading it to someone. With the link beside it,
most people never use it.

### A link that signs in as it opens

Rejected. A scanner spends it, and a page that posts by itself is no better: some scanners run scripts.

### A link that works only in the browser that asked

Rejected. It fails for everybody who reads mail on another device, and in-app browsers of mail applications make it fail
on the same one. It would stop the person who was sent somebody else's request; the page names the request instead.

### Tell the person that an address is not known

Rejected. It is the friendlier page and a list of an application's clients for whoever asks.

### A salted hash of the code in the database

Rejected. The salt sits beside it, and a million hashes take a second.

### Slide the session on IAM's sign-in page

Rejected. The page is passed only when an application's own session ends, so a person who works every day would not be
seen for a month at a time.

### Keep the list of methods in a CHECK

Rejected. It catches a typo the type already catches, and each new method costs a rebuild of the most referenced table
in IAM.
