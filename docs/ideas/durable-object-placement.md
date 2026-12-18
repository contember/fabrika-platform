# Where an environment's Durable Object runs, and moving one

**TLDR.** An environment's object is created wherever its first caller happens to run. For a clone, a rehearsal
object or a fresh environment, that is often Control's cron or the application's repair tick, which Cloudflare fires
anywhere in the world. Today's serving objects that were measured all sit in Europe, 20–30 ms from where their users
enter. The cheapest fix that matters is backlog
[311](../backlog/311-the-location-hint-for-the-object-and-the-platform-d1.md)'s object half: pass the installation's
location hint on `get()`. Moving an existing object then needs no new operation, because a side restore to a moment
before now already moves an environment onto a new object. No measured object is worth moving today.

Measured 2026-12-18 with Workers Observability spans (`otel`) on two installations, three application environments:
A (a demo, one installation), B (a production application) and C (a demo), the last two on the other installation.

## Where fabrika creates the object

- `@fabrika/app`'s Worker reaches the object with `namespace.get(namespace.idFromName(name))` and no options
  (`applicationObject` in `packages/app/src/cloudflare.ts`). The name is `FABRIKA_APPLICATION_OBJECT`: `application`,
  or a side restore's clone `application-<op>`. Control's ops requests (`inspect`, `state`, `import`…) reach the
  objects listed in `FABRIKA_APPLICATION_OBJECTS` the same way, through the same Worker.
- An object is placed near the first `get()` and never moves (`docs/reference/cloudflare-platform.md`). So the first
  caller decides:
  - **A fresh environment:** whichever comes first: the deploy's own ops `inspect`, the application's `scheduled`
    repair tick, or a person's first request.
  - **The `rehearsal` object, a side restore's clone, an import's clone:** Control's maintenance pass, which runs in
    Control's `scheduled` cron (`packages/control/src/index.ts`).
- Cron triggers run anywhere. Over the last 7 days Control's cron ran in SEA, ATL, PRG and MRS, and the
  applications' repair ticks in LAX, IAD, SIN, KIX, DFW, MIA, AMS, OTP and LHR.

## Where the objects run today

The `faas.invoked_region` attribute of every span of an object is the same, whichever colo the triggering request
entered at: B's object reports `EEUR` both for requests that entered at FRA and for those that entered at VIE. So it is
the object's region. The `colo` attribute is the entry colo of the request. For an alarm, which no request triggers,
it is mostly where the object runs.

| Environment | Object               | Region | Alarm colo (7 days)                      |
| ----------- | -------------------- | ------ | ---------------------------------------- |
| A           | serving              | EEUR   | OTP ×16 (12-11 to 12-16), MXP ×1 (12-18) |
| B           | serving              | EEUR   | FRA ×246, ORD ×1                         |
| B           | second (not serving) | WEUR   | —                                        |
| C           | serving              | WEUR   | AMS                                      |
| C           | second (not serving) | APAC   | —                                        |

The spans do not name an object, so which second object is which is inferred: the only other objects an environment
has are the `rehearsal` object and clones, and Control's maintenance pass is what first reaches both. C's sits in
Asia–Pacific, B's in Western Europe. Neither serves traffic today. A side restore's clone created the
same way would serve all traffic from where it landed.

## What placement costs per request

The hop is the Worker's `durable_object_subrequest` span minus the object's own wall time.

- **A, now:** a sequential probe (400 × the lightest authenticated read from Czechia, entering at FRA): subrequest p50
  26 ms (min 17), object wall time p50 5 ms, so a hop of about **21 ms**. The proxy's total is 50 ms p50. On 12-16,
  while A's alarms still ran at OTP, the profiling run measured a hop of 55–66 ms. Whether Cloudflare moved the object
  within its region, or only its alarms run elsewhere now, the spans cannot tell.
- **B** (organic traffic, FRA and VIE): hop p50 **20 ms**, p25 16 ms.
- **Reference** (`cloudflare-platform.md`, a probe Worker in Vienna): an object hinted `eeur` 17 ms, `weur` 34 ms,
  `enam` 121 ms, `wnam` 167 ms, `apac` 241 ms.

So inside Europe a hint buys 10–20 ms at most. The cost that matters is an object on another continent: 100–220 ms on
every request, for the object's whole life.

## Options for new objects

1. **The installation's hint on `get()` (backlog 311, recommended).** The provider writes
   `FABRIKA_CLOUDFLARE_LOCATION_HINT` to the application Worker as a new `FABRIKA_*` variable, and the framework
   passes it as `get(id, { locationHint })`. Cloudflare applies a hint only when it creates the object, so passing it
   on every call is harmless. It places every object created after the application's next deploy on a framework
   release that reads it: a fresh environment, the `rehearsal` object, every clone. The change is additive platform
   protocol (ADR-0062): an older framework ignores the variable. An installation without the variable places nothing,
   and the installation measured for A has none set today, so each installation also sets it (an operator step,
   already documented for the files bucket).
2. **A jurisdiction (`namespace.jurisdiction('eu')`).** It guarantees the EU but cannot choose east or west, and it is
   a different id space, so every existing environment would need a migration to it. It solves data residency, not
   latency. Drop it until someone asks for residency.
3. **Worker placement (`placement.mode = "smart"`).** It does not apply to Durable Objects (ADR-0065). Not an option.

## Moving an existing object

An object cannot be moved. Moving one means creating a new object, copying the data and pointing traffic at it.
The side restore (ADR-0070 §9) already does that end to end: list the clone, freeze, take a consistent backup,
import it into the clone, make the clone authoritative, redeploy with the pointer. Its clone holds the data as of the
freeze, not as of the restore's target time: only the original is rewound. So:

- **Cheapest: a side restore to a minute ago, after option 1.** No new code; the clone is created at the hint. The
  costs are the restore's: writes refused (503 with `Retry-After`) from the freeze until the clone serves, measured at
  6.5 min live (2026-11-20), 2.5 of them waiting for the maintenance pass. Reads go on until the clone is promoted;
  from then on the original is `inspect` and refuses everything until the pointer deploy reaches its instance, at most
  `NEW_VERSION_DEADLINE_S` (360 s). Then one needless rewind and backup of the original, which keeps billing storage
  until it is deleted. It needs `data.manage`, a person's step.
- **A dedicated `move` operation:** the restore's steps without the rewind and its check, with the pointer deploy as
  a rollback deploy (`rollback: true`, the replaced instance gone within about 30 s, as the files relocation does).
  It saves the rewind and a few minutes of freeze. Drop it until moves are routine.

The freeze grows with the data: the export and the import (ADR-0070) copy every row. The 6.5 min above was a small
environment; a large one was not measured.

## Recommendation

- Build option 1 for objects: it removes the one real risk, a restore's clone or a new environment landing on another
  continent. Leave the D1 half of 311 to its own item.
- Move nothing now: A and B are 20–30 ms from their callers. Revisit an environment whose region (`invoked_region` on
  its spans) is on another continent than its users, and move it with a side restore once option 1 is deployed.
- Drop: a `move` operation, jurisdictions, Worker placement.
