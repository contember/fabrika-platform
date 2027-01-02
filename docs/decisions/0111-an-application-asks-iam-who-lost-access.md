---
id: 0111
title: An application asks IAM who lost access to it
status: accepted
date: 2026-12-25
---

# 0111: An application asks IAM who lost access to it

## Context

When an administrator disables an account, erases it or takes a person's last role, IAM stops minting tokens for it,
and within the tokens' five minutes the person is out. The application never hears of it. Whatever it keeps for the
person stays: accounts at outside services the person connected, their refresh tokens, files shared under their name,
work assigned to them. Nobody makes a request for a person who is gone, so no request can notice it, and a member
directory read by a job does not exist: a job holds no object and has no `ctx.members`.

What the application needs is small and has to be dependable: which of its own people lost or regained access, once per
change, however long either side was down, without a copy of IAM's directory in every application.

## Decision

**The application asks; IAM pushes nothing.** One cron job of the contract declares `memberChanges: true`. For it, the
framework asks IAM once a minute with that job's own token, over the membership transport the application already has,
stores what changed in the application's database and kicks the job. An application without the declaration asks
nothing, runs no such job, and writes nothing into the two tables.

1. **The job handles changes, not events.** `ctx.memberChanges.pending({ limit })` answers the changes that wait, oldest
   first, each `{ principalId, state, changedAt }`. `state` is where the person stands now: `active`, `no_access` (holds
   no role or action of the application), `disabled` or `erased` (IAM knows the person no more). Somebody who left and
   came back between two questions is no change. Nothing but the principal id is told: no name and no address.
2. **`tx.memberChanges.done(change)` marks it in the transaction that did the work.** So the work and the mark commit
   together or not at all, and the lease that fences a job's writes fences the mark. It answers `false`, and marks
   nothing, when the person changed again since the change was read: the newer change waits, whatever an older run does.
   Delivery is at least once: work outside the database (a revoked token at a provider) must bear repeating. So may the
   same state be told again: a person without a role whose account is disabled and enabled between two questions is
   `no_access` once more.
3. **IAM records when access changed, in the transaction that changed it.** `app_access_changes` (migration 0067) holds
   one row per application and person: the last time a grant was removed, a role withdrawn, or the person disabled,
   enabled or erased. It is a table per application, not a column of the person, so an application is never told that
   something changed elsewhere. One function writes it (`accessChange`), and a test fails for a statement on grants,
   roles or people that does not go through it. A grant given and one that expires need no row: the reader finds both by
   their own times. A grant that starts to count again under an older time (an expired one extended, one moved from
   another application, one whose role is declared again) does.
4. **IAM answers one job about one application.** The transport pins the application; the token must be a job's whose
   reconciled declaration has `memberChanges`; a webhook, a public procedure, a person and an administrator are refused.
   The answer names people who hold or held a grant naming the application, or signed in to it. About anyone else it
   says nothing, not that they exist.
5. **No change is lost, by the order of the steps.** The question carries the time IAM's clock showed when the last
   complete reading began, and IAM answers from two minutes before it, as a transaction may commit after the time it
   recorded. The cursor moves only after the last page. A page is stored, and the kick written as a durable wake, in one
   transaction fenced by the reading job's lease. Once a day the framework reads everyone, which finds what a gap hid.
   IAM out or refusing leaves the cursor where it was, and the next minute asks again; after 15 minutes without a whole
   answer, the daily one included when it is due, Operations hears, and then hourly.
6. **The first reading starts no work.** It records everyone as they stand, handled, so deploying the declaration does not
   offboard every account disabled in the past year. Who leaves after the application first asked, even while that first
   reading keeps failing, is a change. The application's clock and IAM's may differ, so that starts two minutes before the
   first question: better to hear of somebody who had just left than to miss one. `pending({ includeInitial: true })` also
   answers the people as first seen, for a job that wants to clean up the past.
7. **An erased person's id is kept 30 days in IAM.** Erasure removes the person, every grant and every sign-in; the row in
   `app_access_changes` is then all that says the application had such a person, so IAM keeps it for 30 days and deletes
   it. That id alone identifies nobody: it is random, IAM has nothing left to resolve it with, and it is told only to
   the application that already stores it with its own rows. Once the job handled the erasure and IAM dropped the row,
   the next daily reading deletes the id from the application's table as well.
8. **Absence never makes a person erased.** Only IAM's own word does. A daily reading that leaves out a person the
   application knows, whom IAM never called erased, contradicts what IAM said before, and one such person is enough to
   doubt it. The person keeps its last state, the job hears nothing of it, the rest is read and handled as always, and
   Operations hears with each daily reading (`MemberListingDoubted`). The doubt does not end with time. Whoever is
   missing because the application asked another IAM, or one restored from an old backup, looks exactly like whoever was
   erased while the application asked nobody for more than 30 days, and waiting does not tell them apart: after a month
   the wrong IAM would still be the wrong one, and the job that hears `erased` deletes what nobody can bring back. An
   administrator can tell. The application's log names the people by id. Either the application is given its own IAM
   again, and the next daily reading is whole; or the people were erased, and the administrator removes their data by
   hand and ignores the issue. Its fingerprint is the set of the missing people, so another one who goes missing opens a
   new issue. The price is that such a late erasure waits for a human, which the 30 days keep rare: the application has
   to go without an answer for that long.
9. **A gap longer than 30 days is told.** Somebody given access and erased, both within such a gap, is known to neither
   side any more, unless the application's own rows name the person. Operations shows the gap once it ends
   (`MemberChangesGap`), beside the hourly report while it lasts; the job is not told. The administrator then compares
   the people the application keeps data for with the people IAM lists, and removes the data of whoever IAM does not
   know.
10. **The declaration is reach.** The approval diff shows it as a widening, and dropping it as a narrowing. One job may
    declare it, since each change is handled once. Dropping it, moving it to another job or removing the job reaches IAM
    with the whole schema, once the new version is live, and not with the part that goes ahead of the publish: IAM would
    refuse the question of the version that still runs.

The delay is at most about two minutes: one for the question, and the kick. Offboarding that has to be faster than a
minute is IAM's own: it mints no token from the moment of the change.

## Consequences

- An existing installation upgrades without a step. IAM's migration 0067 creates an empty table and two indexes; nothing
  asks until a job declares `memberChanges`. People who left before the upgrade have no recorded time, and the first
  reading takes them as they stand.
- An application gets the two framework tables (`fabrika_member_states`, `fabrika_member_cursor`) with its next framework
  release, empty until it declares the option. The contract of an application that does not declare it, and its digest,
  stay as they were.
- The declaration needs a platform that reads it. An older one refuses the build, since its contract reader is strict
  ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). So does the framework of an older application:
  `0.9.0-dev.116` refuses `memberChanges` when it compiles the contract and when it reads its source, and enforces nothing
  less in silence. Control therefore holds the option to no minimum framework release (`approval/floors.ts`). A newer application against an IAM without the
  question (an installation in the middle of an upgrade) gets no answer, keeps its cursor and asks again.
- An application whose job declares it needs the membership transport key, which Control issues for it, and does not boot
  without one. On Cloudflare the transport is the IAM service binding.
- The question costs IAM three index reads a minute per declaring application, and the daily one reads every person of it
  in pages of 500.
- A person with a role at every application (an installation administrator) and none at this one is `no_access` here from
  the start: the application is told about its own roles only.
- A job that keeps failing keeps its change waiting, is not started again by the reading, and runs on its own schedule. It
  must therefore have one, daily at least.

## Alternatives considered

- **IAM calls a webhook of the application.** IAM would need the address of every application, a queue with retries and a
  secret per receiver, and a receiver down for a day would still need a question to catch up. The question alone does
  both.
- **An event log in IAM, read by a position.** It keeps the history of people's access for as long as the slowest
  application needs it, and an erased person's in it. The application needs where the person stands, not the way there.
- **A column on the person (`access_changed_at`).** One write per change instead of one per application, but every
  application would be told of a change at any other.
- **A scan of all people every minute.** No table in IAM, but the whole directory of each application read 1,440 times a
  day, and an erased person only noticed by absence.
- **Taking a missing person for erased, at once or after 30 days of doubt.** No erasure would wait for a human. But an
  application pointed at another IAM, or an IAM restored from an old backup and left so for a month, would have the job
  delete what living people own.
- **Marking the change on read.** Simpler for the job, and a crash between the read and the work loses the departure for
  good.
