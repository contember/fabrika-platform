---
id: 0104
title: An endpoint may need a live browser session
status: accepted
date: 2026-12-24
---

# 0104: An endpoint may need a live browser session

## Context

`callers: ['human']` reads as "a person does this". The proxy admits two things there: the session cookie of a person who
signed in, and the person's own `px_` key (ADR-0022, "Principal kinds"). A key lies in a script, an agent's configuration
or a CI job, for months. For most procedures that is the point of a personal key. For a few it is not: sending an e-mail
in somebody's name, approving a price, giving another person access. The platform knew the difference, since IAM signs
`session: true` only into a token it minted for a cookie, and a contract could not ask for it.

A second question had no answer at all: **which** session. A one-time value should be shown where the person asked for it
and not on their other device. Both devices carry the same principal and the same `session: true`, and `iat` and `exp`
change with every token.

A third question follows from the first two. A person loses a phone and presses "sign out on every device" in an
application. The application could end nothing: its own session is one of many, and while the login at IAM lives, the same
phone opens a new one without a password. Only an administrator ended everything, in IAM's console, and while IAM was
unreachable there was nothing to try again with.

## Decision

### 1. A procedure declares it

```ts
app.group({ callers: ['human'] }, (r) => ({
	send: r.mutation({
		session: 'live',
		input: SendInput,
		access: { action: 'mail.send', on: 'mailbox', from: 'mailboxId' },
		output: SendOutput,
	}).handle(sendMail),
}))
```

The declaration belongs to one procedure, because a group reads as well as it sends. It is `session: 'live'` on the
endpoint's row, present only where declared, so every other row keeps its digest. The row's digest covers it, so it cannot
be dropped between the approval, the proxy and the application.

The contract build takes it on a query or a mutation of a group whose one caller is `human`. Beside `machine` or `agent` it
would say two things at once; such a procedure is two groups. It refuses the field on a public procedure, a share link's,
an export's, and on one another origin calls, because a session never authenticates a request from another origin.

### 2. The proxy decides, and the framework repeats it

Right after the caller kind, and before the requirement, the proxy asks two things: that the credential was the session
cookie, and that the token states a live session. `liveSession(claims)` (`@fabrika/auth-core`) is that statement: a person,
`session: true`, a session id, and neither an agent (`act`) nor a terminal. A session an application asserted at a terminal
([ADR-0067](0067-a-terminal-signs-a-person-in-on-an-application-s-word.md)) is refused, because the application said who is
there and nobody signed in.

The framework asks `liveSession` again before the handler. An application behind an older proxy, or one exposed without a
proxy by mistake, still refuses the key.

The answer is 403 with the type `session_required` and the sentence "This operation needs a signed-in browser session".
Deny reasons are otherwise logged and never returned. This one tells the holder of a key nothing about the application's
data or grants, and without it the caller would look for a missing role. A person without a session gets what they get
today, the way to sign in, and an agent what it gets on every row that does not list `agent`: its bearer is not exchanged,
and the answer is 401 ([ADR-0090](0090-a-device-grant-reaches-an-application-as-the-person.md)).

### 3. The token names the session

IAM signs `sid` into a token it mints for a person's cookie: the id of the session's row. The parser accepts it only beside
`session: true` and `ptype: 'user'`, at most 64 characters. A key, an agent's grant, a service and a workload have none.

A handler of such a procedure reads it as `ctx.session.id`. No other handler has `ctx.session`, so a value from it cannot be
missing by surprise.

- **It is an id and not a credential.** The cookie holds a random value, and IAM keeps a digest of that. No call takes the
  id as a sign-in. It may lie in a table or in a log. There is no reason to send it to the browser.
- **It is the application's own session.** IAM keeps one sign-in and under it one session per application. The id is the
  latter: the sign-in's would let two applications join a person's movements. A token minted from the sign-in itself, which
  [ADR-0023](0023-one-session-per-host.md) leaves to IAM's local fixtures, names no session.
- **It is stable for as long as the session lives,** through every token. Another browser, another device and a new
  sign-in have another. When a browser loses the application's cookie and IAM's sign-in still lives, the application gets a
  new session, so a comparison may fail earlier than the sign-in ends and never the other way. Whoever compares offers the
  step again.
- IAM deletes the row some time after the session ends. A stored id still says that two things were done in one session,
  and no longer which device it was. The person and the time are the application's to store.

### 4. The approver sees it

Taking the field off is a widening: the endpoint "no longer needs a signed-in browser session: a person's own key calls it
too". Adding it is a narrowing. A new endpoint's line says "signed in to a browser", and the access map says so beside
each endpoint a role reaches.

This is an additive protocol change ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). Control
publishes the field only to an application pinned to a framework release that enforces it (`LIVE_SESSION_SINCE`), and only
once the installation's IAM says that its tokens name a session (`features` of `me`, read before the run's snapshot is
published). An older IAM, or one that does not answer, fails the deploy and the running version serves. The strict
manifest parser of an older proxy refuses the row and with it the whole namespace's manifest, so Control refuses the
deploy, also before publishing, while the namespace's proxy is pinned to an older source. Where a proxy or an IAM is rolled
back later, the procedure refuses everybody instead of admitting a key.

A proxy holds a session's token for up to five minutes. One minted before IAM was upgraded has no `sid`; the proxy asks IAM
for a new one when such a row meets it, so nobody is refused for the age of a cached token. An upgraded IAM is asked once,
because the new token has the id. While IAM signs none (it was rolled back, or the id does not fit), every request to such a
row asks again and is refused. The cached token serves the other rows until IAM answers: a new token replaces it, a refusal
drops it, and an IAM that does not answer leaves it.

### 5. The test kit covers it

The kit's person signs in by default and their token carries a session of their own; two callers of one person are that
person on two devices. `fabrika app dev` keeps one caller for each person it offers, so every browser that chose the person
there shares one session, and choosing the person again after a sign-out opens the
next one. The leak sweep asks every procedure
that declares the field with the own key of a person who holds its actions, and fails unless the answer is
`session_required`.

### 6. An application signs one of its people out everywhere

```ts
members: { manage: 'people.manage', list: 'people.read', signOut: 'people.manage' },   // the vocabulary

signOutEverywhere: r.mutation({ session: 'live', signsOut: 'self', access: { action: 'account.use', app: true }, … })
	.handle(({ ctx }) => ctx.signOuts.start()),
signOut: r.mutation({ session: 'live', signsOut: 'members', access: { action: 'people.manage', app: true }, … })
	.handle(({ input, ctx }) => ctx.signOuts.start({ principalId: input.personId })),

export const signOuts = app.cron('* * * * *', { actions: [ … ], signsOut: 'finish' })
	.handle(({ ctx }) => ctx.signOuts.finish(requestId))
```

**What ends.** Every session of the person in the installation: the login at IAM, the session of every application, and with
them the agents that work for the person and an application's sign-in that is under way. Every open sign-in by mail
([ADR-0102](0102-an-e-mail-signs-a-person-in.md)) ends too: a link or a code already sent, a request whose mail is not out
yet, and one just used whose login waits for the second factor or for its session. A mail the person asks for afterwards
works. A token that is already out lives on in a proxy for the 30 seconds between two reads of the revocation feed
(ADR-0022).

**What stays, and why:**

- Their own `px_` keys. Revoking one breaks a script nobody lost. So does an approval on the device page that a command line
  has not traded for its key yet: it is for a key.
- The password, the passkeys, the second factor and the permission to sign in by mail. A person who is signed out signs in
  again, and whoever knows the password still does.
- A sign-in by password or at an identity provider that waits for its second factor, for at most five minutes. IAM keeps no
  row of it, it has opened nothing, and it opens nothing without the code. It counts as a new sign-in.
- A link to set or reset a password: an hour, or a week for somebody's first password. It signs in whoever completes it,
  after the second factor where there is one. "Sign out everywhere" on IAM's account page and in its console leaves it too.
  Whoever reads the mailbox can ask for another one, so ending this one would keep nobody out.
- An open invitation. It signs in only the person it creates; one who has an account signs in first.

So the lost phone comes back in where it still holds a way to sign in: its browser is signed in at the identity provider, or
it reads the mailbox. A sign-out does not reach either. That needs the provider's own sign-out, or the mailbox's.

**Who may ask.** A mutation with `session: 'live'`, so never a key, an agent or a terminal. `'self'` ends the caller's own
sessions. `'members'` ends another person's and stands under the one action the vocabulary names in `members.signOut`, held
in the whole application. That person must hold a role of the application, in any scope. Anybody else is 404, whether or
not the account exists.

**IAM decides, once per request.** The framework writes the request to its own table in the handler's transaction: whose
sessions, who asked and when. Then it asks IAM (`signOut` on the membership transport) under that request's id. IAM ends
the sessions and the open sign-ins by mail, records the id and writes the audit row in one batch, and answers the time
it did so, which is never before the sessions ended. The same id asked again answers the same time and ends nothing. So
a repeat that arrives after the person signed in again leaves the new session alone. So does another request that comes
late: where a job asks and the person was signed out this way at or after the time it was asked, by any application, IAM
answers that time, ends nothing and writes no audit row. A click is not judged so. IAM sees it itself, and the session
it comes from opened after whatever ended the ones before. The time a job's request was asked is by the application's
clock: one that runs a minute behind lets a sign-out of the minute before answer for the request.

Two limits stand against a loop. A request lives a week. And one application signs the same person out at most ten times an
hour other than on that person's own click: for somebody else, or through its job, also where the job says the person asked
for themselves. Above that the answer is `pending`. The person who clicks is never held up.

**It reaches people the console would not.** A user administrator cannot act in IAM's console on somebody who holds access
outside the applications they administer. A holder of `members.signOut` can sign such a person out, an installation
administrator included, as long as they hold a role of the application. That is meant: whose phone was lost does not depend
on what else they may do, and the worst it does to them is a new sign-in. The action gives nothing else over them.

**IAM may be away.** `start` waits two seconds and answers `pending`, and the mutation commits. A cron job with
`signsOut: 'finish'` asks again until IAM answers. The build refuses a contract that signs people out and has no such job,
because the request would stay pending for good, and IAM refuses the same. The job names a request, never a person: whose
sessions end is read from the row the mutation wrote, and application code cannot write that table through the framework.

IAM sees none of that. It has only the application's word for who asked, so code that takes the application over can have
the job sign any of its people out, as if they had asked themselves. IAM holds it to what it can judge: the job is declared
now, the person who is said to have asked holds a permission of the application, and `members.signOut` for anybody else,
**now**, and the ten an hour above. The build also refuses such a job in a contract where nothing starts a sign-out. The
audit names the person who is said to have asked, with the job beside them.

Because rights are judged when IAM decides, a request about somebody whose last role is gone answers `not_a_member` and
they stay signed in elsewhere. IAM deletes a grant and keeps no history of it to judge by, so an application that takes
access away waits for `confirmed` before it removes the role.

One request takes at most ten seconds of a run, so an IAM that never answers does not hold the others up. An outage that
outlasts the job's own token, which lives five minutes, fails its runs with `iam_unavailable` before the handler, as those
of every job. The request waits, and the first run after IAM is back asks again.

An IAM of an earlier release takes the schema and drops the two fields it does not know. So Control asks for `sign-outs`
among the features of IAM's `me` before it publishes such a contract (§4).

**The approver sees it.** A mutation that signs its own caller out widens. One that signs others out widens for closer
review, and so does the action in `members.signOut`, because the effect reaches past the application: it signs a person out
of applications whose administrators never saw this one. The job that finishes widens for closer review too, in words that
say it acts on the application's word.

Nothing changes for an application that declares none of it: no column of its schema at IAM, no row and no digest.

## Consequences

- It proves that the request carries the session of a person who signed in at IAM. **It does not prove that a person sits
  at the browser.** An agent that drives a signed-in browser passes, and so does a script with a stolen cookie. It closes
  keys, machines, agent grants and terminals.
- **"Live" is what the proxy last heard from IAM, not a question on every request.** A session that ended still passes for at
  most 30 s, the age of the revocation feed a cached token is served under (ADR-0022), and stops at once where the
  sign-out went through the same proxy process. A token somebody hands to the application directly, past the proxy, is good
  until it expires, at most 300 s after its mint.
- A person who automates their own work with a key meets 403 at these procedures. That is the intent, and the application
  decides it by declaring the field, so the author should put it only where a person must decide.
- The token grows by about 70 bytes. Where they do not fit under the bound of a request header, IAM signs the token as it
  was before, without the id, and logs it. The person works on, and the procedures of this decision refuse them. Signing
  such a token in the compact layout to keep the id would take the global grants from every reader older than that layout,
  for the sake of endpoints it does not have (ADR-0062).
- An application that signs people out can sign its own out of every other application of the installation, with
  `members.signOut` or through its job. It reads and changes nothing there, and a person signs in again.
- A handler that fails after `start` rolls its request back, but not what IAM already did. The person is signed out and the
  application has no record of it. IAM's audit does.

## Alternatives considered

- **`callers: ['session']`, a caller of its own.** The caller kind is who calls, and the person's key is the person. Every
  row that lists `human` today would need both, and the matrix of share links, connectors and requirements doubles.
- **The handler asks** (`ctx.principal.session`). The rule would live in code the approver does not see, and the proxy would
  let the request through.
- **A maximum age of the sign-in** (`session: { maxAgeMinutes: 15 }`). It needs another claim, it makes a person with a long
  session sign in before every approval, and an unlocked computer somebody signed in to a minute ago passes it. The field
  leaves room: an object can join `'live'` later without a change to a contract that uses it.
- **A confirmation by passkey for each step.** The platform has one for its own sensitive steps
  ([Passkeys](../reference/human-authentication.md#passkeys)). It answers a stronger question at the cost of an
  interruption for every step.
- **An application ends its own session only.** It needs no request to IAM and does not do what the button says: the lost
  phone opens a new session from IAM's login.
- **The application's job names the person**, with no table of the framework's. A faulty query in a job would sign the whole
  company out, and the audit would name a job instead of the person who asked.
- **IAM keeps the request and does it later by itself.** It cannot: it was unreachable when the request was made.
