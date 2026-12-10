# Workload-key rotation without an issuance race (T3118)

**TLDR**

- **Problem 1, the issuance race.** IAM gives every workload key a per-workload sequence number from a counter it
  increments in the issuing transaction. An issuance that names `keep` then revokes only keys that provably can never be
  recorded: keys issued before `keep`, and keys issued on top of a key older than `keep`. No clock, no time window and
  no refusal. Control's existing compare-and-set on its record stays the arbiter of which key wins. This is a per-workload
  version, as the direction asked, but **not** "refuse when keep is not current". That rule deadlocks a workload after
  any failed record (§1.3). The literal direction is option B in Q1.
- **Problem 2, the running contract.** Control stores on each run the variable names the run handed. At the provider
  deploy's success point (before the IAM schema step that can still fail the run), Control points the environment's
  `app_env_running_versions` row at that run. Renewal writes keys under that run's names. When a deploy fails and the
  provider cannot say it left the running version untouched, renewal writes under both runs' names.
- **Rollout.** Additive migrations in IAM and Control, both dialects, with no SQL backfill. The two halves work in
  either upgrade order. No generated file, environment variable, provider resource or floating pin changes.
- **The user decides** the six questions in §6. The recommended answers add about 8–10 h of agent time in two PRs.

Status: design draft, no code. Base: `origin/main` at `74ac71024` (the merge of #698).

## 0. What exists today (verified on `74ac71024`)

- **IAM** `WorkloadRepository.issueKey` (`packages/iam/src/repositories/workloads.ts:52`). In one batch it:
  1. creates the principal on first use;
  2. `UPDATE credentials SET revoked_at = now WHERE principal_id = P AND revoked_at IS NULL AND id <> :keep`;
  3. inserts the new key;
  4. writes the audit row.

  With `keep = null` it revokes every other key. `created_at` is `unixNow()`, the IAM process's clock in whole seconds.
- **Control** `VaultWorkloadCredentials.#issue` (`packages/control/src/workload-credentials.ts:274`). It:
  1. calls `assertHeld()`, a local lease check;
  2. calls IAM with `keep = row.credential_id`;
  3. puts the key in the vault;
  4. records it with `WorkloadCredentialRepository.put(next, replaces)`, a compare-and-set on `credential_id`. A loser
     deletes its vault copy and throws.

  The record put is **not** fenced on the lease in SQL, unlike the run writes (`invocation.write(fence)`).
- **Who issues.** Deploys reconcile keys (`run-lifecycle.ts:1219`). The maintenance pass renews them
  (`workload-key-rotation.ts`). Both run under the `<app>:<env>` lease. A pass that loses its lease during the IAM
  call keeps going until its next local check. That is how two issuers read the same `K0`.
- **Renewal's contract.** Renewal uses the contract from `approvedProviderAccess(row)`. That is the approved snapshot,
  which a deploy publishes **before** its provider call (`run-lifecycle.ts:1141`).
- **When a key counts as held.** A key counts as held only when the run that handed it ends `succeeded`
  (`confirmHanded`, `markHandedBy`, `listExpiring` in `db/workload-credentials.ts`). A run whose provider deploy
  succeeded can still end `failed`: `applyApprovedSchema` refuses it at `run-lifecycle.ts:1419`, and the async settle
  path does the same at `:2180`.
- **Lifetimes.** `MAX_KEY_LIFETIME_SECONDS` is 30 days, and renewal starts below 15 days. A key is re-issued only once
  the recorded key itself is below the threshold, so the key it replaced (the held one) has already expired. Every
  design below keeps this invariant. It is the reason that revoking the replaced key on the next issuance is safe.
- **Who writes without a deploy.** Only Cloudflare declares `managedCredentials`. Its write (`worker-secrets.ts:55`)
  takes the running Worker's bindings and replaces only the names it is given. **An extra secret name is harmless,
  and a missing one is left as it was.**

## 1. Problem 1: the issuance race

### 1.1 The design (option A, recommended)

**State in IAM**

- `workload_principals.key_seq INTEGER NOT NULL DEFAULT 0`: the workload's counter.
- `credentials.workload_seq INTEGER NULL`: the key's number. `NULL` means it was issued before sequencing, and it
  counts as 0.
- `credentials.workload_parent_seq INTEGER NULL`: the number of the `keep` the key was issued on top of. It is `0` when
  `keep` was null (the caller had no record), and `NULL` when it is unknown.
- `CREATE UNIQUE INDEX … ON credentials (principal_id, workload_seq) WHERE workload_seq > 0`: a guard. The counter
  already makes numbers unique, and the index makes a duplicate fail loudly.

**`issueKey(keep)`, one transaction (one `batch`)**

1. The identity inserts, as today.
2. `UPDATE workload_principals SET key_seq = key_seq + 1 WHERE principal_id = P`. On Postgres this takes the row lock,
   so two issuances of one workload run one after the other. A second transaction waits, then increments the
   committed value; under READ COMMITTED, Postgres re-reads the updated row. D1 runs batches one at a time.
3. Insert the key with `workload_seq = key_seq` and `workload_parent_seq = k`, where:
   - `k = COALESCE(workload_seq, 0)` of `keep` when `keep` is a credential of `P`;
   - `0` when `keep` is null;
   - `NULL` when `keep` is unknown.
4. Only when `keep` is a credential of `P` (k is known), revoke the orphans:
   ```sql
   UPDATE credentials SET revoked_at = :now
   WHERE principal_id = P AND revoked_at IS NULL AND id NOT IN (:keep, :new)
     AND (COALESCE(workload_seq, 0) < :k OR workload_parent_seq < :k)   -- a NULL parent never matches
   ```
   With `keep = null`, or an unknown `keep`, **nothing is revoked.**
5. The audit row. It now counts the keys this statement revoked, not a list read beforehand.

The request and response shapes of `workloads.issueKey` stay the same. Only what `keep` revokes narrows.

**Control: no change is required for problem 1.** Its compare-and-set on the record is what decides the winner. One
small addition is recommended in Q6: fence the record put in SQL on the lease, the way run writes already are.

### 1.2 Why it is safe

The claim: **IAM never revokes a key that is recorded now or that can be recorded later.**

1. **Control's record is a chain.** It moves from `K` to `K'` only through `put(K', replaces = K)`. `K'` was issued by
   a request whose `keep` was `K`, taken from the same `row` variable in `#issue`. So `parent(K') = seq(K)`, and
   because `K` existed before `K'` was issued, `seq(K') > seq(K)`. Recorded keys therefore have strictly increasing
   numbers.
2. **A key `X` can only be recorded while the record names `X`'s parent**, or while the record is absent, when the
   parent is 0.
3. **The caller read `K` as the recorded key** before it called IAM. From then on the record is `K` or a successor of
   `K`, and every successor has a number above `seq(K)`. So:
   - a key `X` with `seq(X) < seq(K)` is neither `K` nor a successor. It is not recorded and never will be;
   - a key `X` with `parent(X) < seq(K)` needs the record to go back to a key older than `K`, or to absent. The chain
     never goes back, so `X` can never be recorded;
   - a key with `parent(X) = seq(K)` is a live contender on `K` (the concurrent issuer, or the caller's own retry). It
     is kept, and Control's compare-and-set decides between the contenders.
4. **A late caller is harmless.** A stale `keep` has a lower `k`, so its request revokes a subset of what a current
   caller's would. It cannot revoke anything newer than its `keep`.
5. **No clock is read.** `created_at` stays an audit stamp. Order comes from a counter in the same transaction.

**Residual edge (closed by Q6).** If a record row is **deleted** (the contract drops the workload), the chain restarts
from absent. An issuer that stalled with `keep = null` across a drop could then insert a key that a later issuance had
already revoked as a parent-0 orphan. Fencing the record put on the lease in SQL rules this out. Today the same stall
can record a key that the drop revoked, so this edge is not new.

### 1.3 Why not "refuse when keep is not current" (the literal direction)

Suppose IAM keeps a `current` pointer, moves it at issuance, and refuses unless `keep = current`:

| step | issuer A                                                     | IAM `current` | Control record | issuer B                                                    |
| ---- | ------------------------------------------------------------ | ------------- | -------------- | ----------------------------------------------------------- |
| 1    | reads `K0`, `issue(keep=K0)` → `K1`                          | `K1`          | `K0`           |                                                             |
| 2    | crashes, or loses the lease before `put` (vault or DB error) | `K1`          | `K0`           |                                                             |
| 3    |                                                              | `K1`          | `K0`           | reads `K0`, `issue(keep=K0)` → **refused** (`K0 ≠ current`) |
| 4    |                                                              | `K1`          | `K0`           | every later pass is refused until `K0` expires: outage      |

To get out, B must make IAM drop `K1`. IAM cannot tell a dead `K1` from one a concurrent issuer C recorded a moment
ago. If B "replaces the current key it was shown", a slow B revokes C's recorded key: the original bug again.

Making the refusal correct needs one of two things:

- **a commit step.** IAM's pointer moves only when Control, after recording, calls `workloads.commitKey(K1,
  expected = K0)`, and a recovery re-commits after a crash between record and commit. This is option B in Q1;
- **a fencing token from Control's row**, passed to IAM. This is option C.

Both add an RPC or state that has to survive deleted rows. Neither is safer than option A: in all three, safety rests
on Control's compare-and-set and on a number that only grows. What option A gives up is the refusal itself. A late
issuer still gets a key (an orphan), which its own failed record drops and the next issuance revokes. That orphan is
also what round 1 finding 3 (a 409 on retry treated as terminal) came from, so option A cannot regress it.

### 1.4 The interleavings that broke the earlier attempts

`seq/parent` is written next to each key. `K0` is the recorded key, with `seq 5`.

**I1: two issuers with `keep = K0`, the late one after more than 120 s** (round 1 finding 1, on SQLite and Postgres)

| step | event                                     | main             | attempt 1 (120 s window)                 | option A                                            |
| ---- | ----------------------------------------- | ---------------- | ---------------------------------------- | --------------------------------------------------- |
| 1    | A and B read `K0`; A stalls (lease lost)  |                  |                                          |                                                     |
| 2    | B: `issue(keep=K0)` → `K1`; record; write | `K1` live        | `K1` live                                | `K1` 6/5 live                                       |
| 3    | ≥ 120 s pass; A: `issue(keep=K0)` → `K2`  | **`K1` revoked** | **`K1` revoked** (older than the window) | k=5: revokes seq<5 or parent<5. `K1` kept. `K2` 7/5 |
| 4    | A: `put(K2, replaces K0)`                 | fails            | fails                                    | fails; A deletes its vault copy and throws          |
| 5    | next issuance, `keep=K1`                  |                  |                                          | k=6: revokes `K0` (5<6) and `K2` (parent 5<6)       |

The running version holds `K1` throughout.

**I2: clock skew between IAM instances** (round 2 finding 1a)

| step | event                                                                  | attempt 2 (revoke `created_at` < keep's) | option A                            |
| ---- | ---------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------- |
| 1    | `K0` issued on instance X, `created_at = 1000`                         |                                          | `K0` 5                              |
| 2    | B issues `K1` on instance Y, its clock 10 s behind: `created_at = 995` |                                          | `K1` 6/5                            |
| 3    | late A: `issue(keep=K0)`                                               | revokes `created_at < 1000`: **`K1`**    | k=5: `K1` (6/5) not below. **Kept** |

**I3: two keys in the same second** (round 2 finding 1b)

| step | event                                                                       | attempt 2                                                                  | option A                                     |
| ---- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------- |
| 1    | `K0` recorded at second `t`                                                 |                                                                            | `K0` 5                                       |
| 2    | issuer O: `issue(keep=K0)` → `O` at `t`; O crashes before `put`             |                                                                            | `O` 6/5                                      |
| 3    | B: `issue(keep=K0)` → `K1` at `t`; record                                   | nothing revoked, both live                                                 | `K1` 7/5; nothing revoked (`O`'s parent = k) |
| 4    | next issuance `keep=K1` at `t+…`                                            | revokes `created_at < t`: **`O` leaks** (same second as `K1`)              | k=7: `O` (parent 5<7) revoked; `K0` revoked  |
| 5    | variant: B's `K1` stamped in the same second as `K0`, then a late `keep=K0` | `created_at < t` misses `K1`, which survives by luck rather than by design | ordered by number, not by time               |

**I4: `keep = null`, the first issuance** (round 1 finding 5)

| step | event                                       | main / attempt 1 | option A                              |
| ---- | ------------------------------------------- | ---------------- | ------------------------------------- |
| 1    | A and B read "no record"                    |                  |                                       |
| 2    | B: `issue(keep=null)` → `K1`; insert; write |                  | `K1` 1/0                              |
| 3    | late A: `issue(keep=null)` → `K2`           | **revokes `K1`** | `keep=null` revokes nothing. `K2` 2/0 |
| 4    | A: insert-if-absent fails                   |                  | A deletes its vault copy and throws   |
| 5    | next issuance `keep=K1`                     |                  | k=1: `K2` (parent 0<1) revoked        |

**I5: Postgres, issuance transactions that overlap**

Attempt 1 needed an extra guard because a concurrent issuance could commit between its statements. In option A the
counter `UPDATE` serialises the two transactions. The second one's revocation does see the first one's key, but that
key's parent equals k, so it is kept.

**I6: a retry after a failed record** (round 1 finding 3)

Option A has no refusal, so a deploy never meets a 409. The retry issues on top of the same `K0`. Its predecessor's
orphan is a contender with parent = k: kept until the next issuance, then revoked.

### 1.5 Orphans: what is left and who cleans it up

- **A losing issuer** (its record compare-and-set failed) deletes its vault copy and throws, as today. The next pass or
  deploy retries. Its key's parent is older than the winner, so **the next issuance on top of the winner revokes it.**
  Today that is the issuance about 15 days later.
- **A crashed issuer** never recorded its key, so its key's parent is the recorded key. The issuance after the next
  successful record revokes it, or the key expires at 30 days.
- **The value of an orphan was never stored.** Control deleted or never wrote the vault row, so the value existed only
  in one IAM response and in the memory of the process that dropped it. Whether to revoke it sooner is Q2.
- **The held key** (the one a pending record replaced) is revoked by the next issuance on top of the recorded key,
  exactly as today. By the invariant in §0 it has already expired by then.

## 2. Problem 2: the variables the running version reads

### 2.1 The design

**State in Control**

- `runs.handed_workload_variables TEXT NULL`: the JSON list `[{ kind, name, variables: [...] }]` of every key slot the
  run handed. These are names only, never a key. A deploy writes it, fenced, right after `reconcileWorkloadKeys` and
  before the provider call. It is derived by the same `credentialSlots(approvedContract)` that chose the names.
- `runs.deployed_at INTEGER NULL`: when Control saw the run's provider deploy succeed, in Control's seconds. It is a
  stamp only and nothing orders by it.
- `app_env_running_versions`, keyed by `(app_id, env)` with `ON DELETE CASCADE` from `app_envs`:
  - `run_id TEXT NOT NULL`: the run whose provider deploy last succeeded;
  - `candidate_run_id TEXT NULL`: a later run that failed without the provider saying `untouched`, which may be the
    one that runs;
  - `recorded_at INTEGER NOT NULL`.

**When it is written**

The write is fenced (`invocation.write`) in one batch: `deployed_at` on the run, and the pointer with `candidate =
null`. It happens wherever Control first learns that the provider deploy succeeded, before anything that can still fail
the run:

| path                                                                  | where                                                                                                |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| synchronous outcome                                                   | `deployRun`, `outcome.state === 'succeeded'`, before `applyApprovedSchema` (`run-lifecycle.ts:1412`) |
| asynchronous outcome                                                  | `settleUnfinishedRun`, after `reconcile` answers `succeeded`, before `applyApprovedSchema` (`:2179`) |
| migration run settled from its operation (`migration.deployed === 1`) | `settleUnfinishedRun:2140`, if `deployed_at` is still null                                           |
| rollback and relocation deploys                                       | the same points. They record the older contract they redeploy, which is what then runs               |

- **A failed run.** A run that ends `failed` with `failure_cause <> 'untouched'` after it handed keys sets
  `candidate_run_id` (Q3).
- **Not recorded.** Dry runs and dev-sandbox deploys write nothing. They are not the environment's running version.
- **A crash in between.** If Control crashes between the provider's success and the pointer write, the run stays
  `running` with its external id. `settleUnfinishedRun` asks the provider again and writes the pointer then.

**How renewal uses it** (`rotateEnvironment`, `renew`)

1. Read the pointer. The slots are the union of `run_id`'s `handed_workload_variables` and, when it is set,
   `candidate_run_id`'s. A record row whose slot no running version names is skipped, as today.
2. Renew and write each key under the slot's variable names. A slot in both runs is written under the names of both.
3. If there is no pointer, or the pointed run's column is null (an environment not deployed since the upgrade), fall
   back as Q5 decides.
4. **"Handed" means "handed by a run whose provider deploy succeeded"**: `deployed_at IS NOT NULL` replaces
   `status = 'succeeded'` in `confirmHanded`, `markHandedBy` and `listExpiring`, and in the renewal's own check of
   `handedBy`. A key handed by the run at `:1419` is then confirmed instead of written again under another name.

### 2.2 The interleavings

`R1` runs and reads `FABRIKA_CONNECT_FOO_KEY`. `R2` renames the import `FOO → BAR` for the same owner, so one record
row has two variable names.

| case                                                                                | main (approved contract)                                                | attempt 2 (newest succeeded run)                  | this design                                                                                                         |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| P1: R2 publishes, its provider fails `untouched` (round 1 finding 2)                | writes `BAR`. `FOO` expires; the record is confirmed, so **no warning** | writes `FOO` ✓                                    | pointer `R1` → `FOO` ✓                                                                                              |
| P2: R2's provider succeeds, `reconcile-schema` fails at `:1419` (round 2 finding 2) | writes `BAR` ✓ (by luck)                                                | writes **`FOO`**. `BAR`'s key expires; no warning | pointer `R2`, written before the schema step → `BAR` ✓. The key handed by R2 counts as held, so it is not rewritten |
| P3: R2 fails without `untouched` (the Worker may already be the new one)            | `BAR` only                                                              | `FOO` only                                        | candidate `R2` → writes `FOO` **and** `BAR` ✓ (Cloudflare keeps the extra one harmlessly)                           |
| P4: R2 is asynchronous and settles later as succeeded                               | `BAR`                                                                   | `BAR` once it settles; `FOO` while R2 is running  | pointer moves at the settle point. The pass skips an environment with a `running` run, as today                     |
| P5: a rollback to R1 after R2                                                       | the approved row is R1's again ✓                                        | ✓                                                 | pointer → the rollback run, with R1's names ✓                                                                       |

**A related gap, not in #698 (Q4).** A non-additive `reconcile` drops the records the new contract no longer names, and
revokes a dropped import's connector key at the owner (`workload-credentials.ts:204`). It does this **before** the
provider call. A deploy that removes an import and then fails therefore leaves the running version with a revoked
connector key. With the running pointer in place, that drop can move to the success point: drop what neither the
running version nor the candidate names.

The same pointer would also give `applyNarrowing` (`run-lifecycle.ts:1786`) the right running schema; today it uses the
"last succeeded run". That change is out of scope here, but it is a natural next consumer.

## 3. Schema, migrations and backfill

Each bundle gets one new file per dialect, and the two dialects state the same outcome (ADR-0017;
`packages/control/DATABASE.md`). Every column a row shape types `number` is `INTEGER` (int4) on Postgres. The file
numbers are whatever comes next when each PR lands.

**IAM** (`packages/iam/migrations{,-postgres}/00NN_workload_key_sequence.sql`)

```sql
ALTER TABLE workload_principals ADD COLUMN key_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE credentials ADD COLUMN workload_seq INTEGER;
ALTER TABLE credentials ADD COLUMN workload_parent_seq INTEGER;
CREATE UNIQUE INDEX idx_credentials_workload_seq ON credentials (principal_id, workload_seq) WHERE workload_seq > 0;
```

- **Backfill: none.** Existing keys keep `NULL`, which counts as number 0 with an unknown parent. The first issuance
  after the upgrade (`keep` = an existing key, k = 0) revokes nothing. The second (`keep` = the first sequenced key,
  k ≥ 1) revokes every pre-upgrade key except `keep`. That matches today's rule shifted by one rotation, and by the
  invariant in §0 those keys have expired by then.
- **Why no numbering by `created_at`.** That would reintroduce the clock order that was refuted: a contender in
  flight during the upgrade, stamped in the same second, could get a lower number than the recorded key.
- **Both runtimes.** SQLite (D1, and the IAM test database) supports partial indexes. Postgres supports them too.

**Control** (`packages/control/migrations{,-postgres}/00NN_running_version.sql`)

```sql
ALTER TABLE runs ADD COLUMN handed_workload_variables TEXT;
ALTER TABLE runs ADD COLUMN deployed_at INTEGER;
CREATE TABLE app_env_running_versions (
	app_id           TEXT NOT NULL,
	env              TEXT NOT NULL,
	run_id           TEXT NOT NULL,
	candidate_run_id TEXT,
	recorded_at      INTEGER NOT NULL,
	PRIMARY KEY (app_id, env),
	FOREIGN KEY (app_id, env) REFERENCES app_envs (app_id, env) ON DELETE CASCADE
);
```

- **No foreign key to `runs`**, so no rebuild of a referenced table on SQLite.
- **The JSON column is parsed once**, at the repository, into the slot list (the rule on stored records). A malformed
  value is treated as "unknown", and the Q5 fallback applies.
- **Backfill: none in SQL.** The contract lives in the snapshot document, which SQL cannot read. An environment gets
  its pointer at its first provider success after the upgrade. Until then Q5 decides.

## 4. Rollout across IAM, Control and the provider

**Order: none required.** Each half is safe on its own and in either mixed state.

| state during an upgrade                                      | behaviour                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| new IAM, old Control                                         | old Control sends `keep` as before. The new IAM revokes a subset of what the old one did, which is safer. `keep = null` now revokes nothing, so first-issuance orphans live until a later issuance or until they expire. |
| old IAM, new Control                                         | problem 1 is as today, because only IAM changes. Problem 2 needs nothing from IAM.                                                                                                                                       |
| an old IAM instance after the IAM migration (Zerops rolling) | it inserts keys with `NULL` numbers, which count as 0. That is safe, by the backfill argument above.                                                                                                                     |
| Control migrated, old code running                           | the new columns and table are ignored.                                                                                                                                                                                   |

- **The provider is unchanged.** `ProviderManagedCredentials.write` already takes any set of names.
- **The protocol (ADR-0062) is unchanged.** The application↔platform protocol does not move: no row, header, claim or
  `FABRIKA_*` name changes, and applications are not redeployed. `workloads.issueKey` between Control and IAM keeps
  its shapes. Its doc comment on `keep` changes (`iam-contract/src/index.ts:792`).
- **The local composition** (`provider-cloudflare/src/local-workload-keys.ts:48`) relied on `keep = null` revoking the
  earlier keys. It calls `workloads.revokeKeys` before it issues, so a recomposed local application still revokes the
  previous set. That path is local only and has no race.

**The root CLAUDE.md rollout questions**

1. **Generated files.** None changes: no sidecar workflow, `zerops.yaml`, import YAML or `wrangler.jsonc` change. The
   new tables need no binding or Durable Object. `upgrade` has nothing to rewrite.
2. **Environment variables.** None is added, renamed or removed on any service. What changes is which managed
   workload-key names the Cloudflare renewal writes to an application Worker: the running version's, plus the
   candidate's. Names it did not write stay as they were (`worker-secrets.ts:62`).
3. **Provider state.**
   - IAM credentials from older versions have no number. They count as 0 and pass the new rule (see §3).
   - Control records are unchanged.
   - An environment without a running pointer renews by the Q5 fallback until its next provider success.
   - No service, bucket or Worker that an older version created is checked differently.
4. **Floating pins.** None is touched.

The migrations run by themselves on upgrade, in the `iam` and `control` bundles. No operator step is needed, so no
document under `docs/reference/` changes beyond the IAM and Control CLAUDE.md notes on rotation.

## 5. Tests that would prove it

Every IAM test runs on SQLite and, with `FABRIKA_TEST_POSTGRES_URL`, on Postgres, as #698's did. Each row names the
code it must fail against: main (M), attempt 1 `769757ab2` (A1), attempt 2 `91a13c3de` (A2).

| #   | test (where)                                                                                                                                                                                                                                       | fails on                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| T1  | I1: `keep=K0` twice, the second after the clock moves more than 120 s; `K1` stays live (`iam/__tests__/workloads.test.ts`)                                                                                                                         | M, A1                         |
| T2  | I4: `keep=null` twice; the first key stays live; the next `keep=K1` revokes the second                                                                                                                                                             | M, A1                         |
| T3  | I2: the injected `unixNow` moves backwards between `K0` and `K1`; a late `keep=K0` leaves `K1` live                                                                                                                                                | M, A2                         |
| T4  | I3: `K0`, orphan `O` and `K1` in one second; the issuance `keep=K1` revokes `O`                                                                                                                                                                    | A2 (leak), M passes trivially |
| T5  | Postgres: 50 rounds of two concurrent `issueKey(keep=K0)` on two connections; numbers unique, both parents = 5, neither revoked (`workload-key-issuance-postgres.test.ts`)                                                                         | M                             |
| T6  | revocation never touches `keep`, even when it is revoked or expired; an unknown `keep` revokes nothing                                                                                                                                             | —                             |
| T7  | the migration: rows without a number; the first sequenced issuance revokes nothing, the second revokes the old keys except `keep`                                                                                                                  | —                             |
| T8  | Control + a real IAM repository: a gated issuer pauses A after reading `K0`; B renews, records and writes `K1`; A resumes; A's record fails, `K1` is live at IAM, the pending write hands `K1` (`control/__tests__/workload-key-rotation.test.ts`) | M, A1                         |
| T9  | P1: an import rename published, provider fails `untouched`; renewal writes the old name only                                                                                                                                                       | M                             |
| T10 | P2: the provider succeeds, `applyApprovedSchema` refuses (`run-lifecycle` test with a refusing `iamSchema`); the pointer is R2, renewal writes the new name, and R2's key counts as held                                                           | A2                            |
| T11 | P3: a failure without `untouched`; renewal writes both names                                                                                                                                                                                       | M, A2                         |
| T12 | P4: the async settle path writes the pointer; a crash between the provider's success and the pointer write is re-settled                                                                                                                           | —                             |
| T13 | dry run and dev sandbox write no pointer; a rollback points at the rollback run                                                                                                                                                                    | —                             |
| T14 | `postgres-schema.test.ts` pins the new int4 columns in both bundles                                                                                                                                                                                | —                             |

T1–T3, T8, T10 and T11 are the reproductions from #698's rounds turned into regression tests. A reviewer checks each one
by reverting the fix and watching the test fail.

## 6. Open questions for the user

**Q1. Which mechanism for problem 1?**

| option                                                                                                                                                    | cost                                                                                                     | risk                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **A. Per-workload number + revoke what can no longer be recorded (§1.1)**                                                                                 | 1 IAM migration, 1 statement changed; no new RPC; Control unchanged                                      | orphans live up to one rotation (Q2)                                                                     |
| B. IAM `committed` pointer; `issueKey` refused unless `keep = committed`; a new `commitKey(new, expected)` RPC after Control records; recovery re-commits | +1 RPC per issuance, recovery code in Control, a stored "replaced" id, two-phase failure states          | a new way to get stuck: any divergence that recovery does not cover blocks renewal until the key expires |
| C. A fencing generation from Control's row, passed to IAM                                                                                                 | a Control counter that has to survive deleted rows (a tombstone or a global counter), plus the IAM check | the same strength as A, with more state                                                                  |

**Recommendation: A.** It is the smallest change that excludes every refuted interleaving, and it adds no new way to
fail. B is the literal direction. It buys refusing a late issuer instead of issuing it an orphan, at the cost of a
second round trip and a recovery path.

**Q2. How fast should orphans go?**

- **(a) the parent rule (in A), recommended.** A loser's key goes at the next issuance; a crashed issuer's key goes
  one issuance later, or at its own 30-day expiry.
- **(b) as (a), plus a loser revokes its own key** through a new `workloads.revokeKey(credentialId)`. That is one more
  RPC, and it has to tolerate an older IAM without the call.
- **(c) no parent rule**, numbers only. Orphans stay until the issuance after next, about 30 days.

The value of an orphan is stored nowhere, so **(a)**.

**Q3. A failure without `untouched`: which names?**

- **(a) both runs', recommended.** Cloudflare keeps an extra secret and does not need it.
- **(b) the old run's only.** This is P3's outage if the new Worker is the one running.
- **(c) the new run's only.** This is the same outage the other way round.

**Recommendation: (a).**

**Q4. Should the connector drop move to the success point in this work?** Today a failed deploy that removes an import
revokes the running version's connector key (§2.2).

- **(a) yes, in the Control PR.** It uses the same pointer, about +1.5 h.
- **(b) a separate task.**
- **(c) accept it.**

**Recommendation: (a).** It is the same class of bug as P1, and the pointer is what fixes it.

**Q5. What should renewal use until an environment's first provider success after the upgrade?**

- **(a) recommended:** the union of the approved contract's names and the newest succeeded run's snapshot names, when
  the snapshot is readable. That covers P1 and P2. It misses only a chain like "the run that failed at `:1419`, then a
  later run published and failed".
- **(b) the approved contract only**, as today, until the next deploy.
- **(c) a one-off backfill job** that reads the snapshots.

**Recommendation: (a).** It is a few lines and lasts only until the next deploy.

**Q6. Should the record put be fenced on the lease in SQL?** This uses the existing `deploy_locks` holder check that
run writes already use.

- **(a) yes, recommended.** It closes the edge in §1.2 where a deleted row restarts the chain, and it stops a writer
  that lost its lease from recording at all.
- **(b) no.** Accept the edge, which already exists today in the same form.

**Recommendation: (a).** It is a few hours at most, mostly threading the fence through `reconcile` and `renew`.

## 7. Effort, in agent hours

| piece                                                                                                      | hours                     |
| ---------------------------------------------------------------------------------------------------------- | ------------------------- |
| IAM PR: migration in both dialects, `issueKey`, contract doc, local composition, T1–T7                     | 2–3                       |
| Control PR: migrations, three success points, renewal, the "handed" queries, Q5 fallback, Q6 fence, T8–T14 | 4–5                       |
| Q4 connector drop at the success point                                                                     | +1.5                      |
| review rounds (two reviewers each: authentication, credentials and migrations are risk areas) and CI       | 1.5–2                     |
| **total**                                                                                                  | **about 8–10 h, two PRs** |

**Waits on the user**

- the answers to Q1–Q6;
- the release and installation upgrade card afterwards (an upgrade of the Cloudflare and Zerops installations). Before
  the upgrade, nothing changes on any installation.
