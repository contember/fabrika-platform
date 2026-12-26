---
id: 0112
title: People in a room see each other
status: proposed
date: 2026-12-25
---

# 0112 — People in a room see each other

## Context

People who work on the same record cannot see each other, so two of them answer the same message. An application with
`realtime` already holds a live connection for every open page
([ADR-0105](0105-an-open-page-learns-of-a-change-over-a-live-connection.md)), but nothing on it says who else is there.

**Presence is content, unlike a change.** ADR-0105 and [ADR-0106](0106-a-change-is-told-only-to-whoever-reads-all-of-it.md)
rest on a hub that says that something changed and never what. Who has a record open is itself the answer, so nobody asks a
query afterwards that would check the reader. The check has to come before, and the hub has to hold it.

**It says more to somebody from outside than to a colleague.** A client who sees that three people of a supplier have their
thread open, and that nobody answers, learns what the supplier did not say. That holds for a frame that names nobody, for
the time at which it comes, and for its size.

**It is worth nothing a minute later.** Rows and an audit of who looked at what, and when, would be a record of how people
work that nobody asked for.

## Decision

**A contract declares rooms. The application lets a person into one as it lets them read the object, the hub keeps who is
there beside the socket alone, and it decides whom each of them is shown where it sends the frame.**

```ts
rooms: {
	thread: {
		on: 'thread',
		action: 'talk.read',
		state: z.strictObject({ typing: z.boolean() }),
		expires: { typing: 5 },
		showToExternal: 'active',
	},
},
online: { action: 'people.list' },
```

### The way in

- `POST /__fabrika/live/join`, a row of the framework that exists only beside `rooms` or `online`, takes `{ room, key }` or
  `{ online: true }`. The application resolves the object with the room's action exactly as an endpoint with
  `{ action, on }` does. An object that does not exist, one the person may not see and a room that is not declared are the
  same 404.
- The answer is a grant in the body, for this room and this person: five minutes at most, and no longer than the token or
  the row that gives the person the access. It is encrypted under a key of its own purpose, so it is no grant of ADR-0106
  and says nothing to whoever reads it. The page sends it over its connection (`join`) and asks for the next one before it ends.
- `online` is a global grant of its action, and never for an external person.
- The hub takes a grant only for the person and the affiliation of the connection, and only one decided later than the last
  end of that person's access by the difference that two clocks may have. When a grant runs out the hub puts the page out.

### What is kept

- The state of a person in a room is an object of booleans, enums, literals, numbers and bounded strings, so that the hub
  can check it from the artifact without running the application. 512 bytes, eight rooms for a connection.
- It lives in what the adapter keeps beside the socket, and nowhere else: no table, no log, no audit. An object that slept
  wakes with the same people in its rooms.
- A field named in `expires` turns off by itself so many seconds after it was last said.
- A person with several windows is one entry: there since the first, in the state they said last.

### Who is shown whom

- `showToExternal` is `'never'` unless declared. An external person then gets no frame about a room at all.
- `'active'` shows them whoever has a field of `expires` on, with only those fields that are on, and since when that is, not
  since when the person is there.
- A frame goes to a page only when what that page may see differs from what it was shown last. So neither the number, the
  time nor the size of the frames an external person gets depends on anybody they may not see. The hub used to ask for
  renewals up to a second early, together with others that were due; an external connection's is asked when it is due.
- Whether somebody is external is what the proxy said of the connection, and a missing affiliation is external. When a
  renewal says otherwise than before, the person is out of every room and comes in anew.
- `hidden: true` joins without being shown to anybody, also not among those online.

### When somebody is gone

- A closed page is gone at once. For one that lost its network the page pings every 5 s while it is in a room and looked at,
  which the platform answers without waking an object, and the hub reads the time of the last one only while somebody else is
  in the room. After 15 s without one the person is not shown. Their connection is not closed for it: that it was would
  tell an external person that somebody else is in the room.
- A page whose pings nobody answers for 15 s shows nobody either, and joins again once the hub answers.
- The end of somebody's access ends their connections (ADR-0106), and with them their places. Somebody who loses the right
  to one object by what no row of the application says, such as a role taken away in IAM, and may still open the
  application, sees the others in its room until their grant ends, five minutes at most. `ctx.live.close(person)` shortens
  that: the connection ends at once, and the way back in is the 404 of anybody without the right.
- Who is online stays so for 60 s after closing the last page, unless their access was taken away. The last 40 who closed
  it are kept beside three sockets of colleagues, so an object that slept knows them for as long as one of those is open.

### More than one process

Processes on Bun tell each other over the line of ADR-0105, sealed, who of a room is at theirs: the whole list of a room
each time, so a repeated or a lost message leaves nothing behind. A process that falls silent is forgotten after 35 s.

A job asks `ctx.live.visible(principals)` who of them looks at the application now, for a reminder that need not be sent. A
hub that does not answer within a second has nobody: a message too many is better than one that was not sent.

## Consequences

- An application without `rooms` and `online` keeps its artifact, digest, rows and generated entrypoint. Its page grows by
  less than 300 bytes minified, the place in the live client where presence attaches.
- On Cloudflare the object takes the rooms of the contract from the generated entrypoint, so a deploy that changes them
  changes the object's code.
- The bytes beside a socket are shared by what a page hears of and its rooms: a page in eight rooms with full states hears
  of fewer topics, and one that hears of so many that no byte is left is not let into a room, or keeps the
  state it had.
- Whoever may read an object can find out who else has it open, as often as they like. A room is therefore declared, not
  implied by a table, and the approval shows its action and whom it shows to external people.
- A page in the background is not pinged for and leaves with its connection, within about 40 s of losing the network.

## Alternatives considered

- **Rows in the database.** Every process could read them, but a closed laptop leaves its row, a typing flag writes once a
  second for each person, and the table is the record that nobody asked for.
- **The hub asks the application who may be in a room.** It would need a call for each join from an object that otherwise
  calls nobody, and the caller's token, which the hub never has.
- **The page hides what an external person may not see.** The frame has arrived by then.
- **An empty frame to external people, so that all pages get the same number.** Its time still says that something
  happened, and in a room of two it says who.
- **Closing a silent connection.** It is simpler, and it tells an external person that the hub had a reason to look.
