# Workload-key rotation without an issuance race (T3118)

**TLDR**

- **Problem 1, the issuance race.** IAM numbers every workload key from a per-workload counter it increments in the
  issuing transaction. An issuance that names `keep` then revokes only keys that provably can never be recorded: keys
  numbered below `keep`, and keys issued on top of a key older than `keep`. There is no clock, no time window and no
  refusal. Control's compare-and-set on its record still decides which key wins, and it becomes fenced on the lease in
  SQL. This is a per-workload version, as the direction asked, but **not** "refuse when keep is not current": that rule
  deadlocks a workload after any failed record (§1.3). The literal direction is option B in Q1.
- **Problem 2, the running contract.** Control stores on each run the variable names it handed. At every point where
  Control learns that the provider deploy succeeded (before the IAM schema step that can still fail the run), it
  records that run as the environment's running version. Runs that failed without the provider saying `untouched` stay
  candidates until a later success. Renewal writes keys under the union of those runs' names. A name that two of those
  runs give different keys is not guessed at: it is left alone, and the existing expiry warning fires.
- **Rollout.** Additive migrations in IAM and Control, both dialects. Installations converge without an application
  deploy: Control rebuilds the running record once, from the run snapshots. The two halves work in either upgrade
  order. No generated file, environment variable, provider resource or floating pin changes.
- **The user decides** the six questions in §6. The recommended answers come to about 10–13 h of agent time in two PRs.

Status: design draft, no code. Base: `origin/main` at `74ac71024` (the merge of #698). One independent review round is
folded in (§7).

## 0. What exists today (verified on `74ac71024`)

- **IAM** `WorkloadRepository.issueKey` (`packages/iam/src/repositories/workloads.ts:52`). In one batch it:
  1. creates the principal on first use;
  2. `UPDATE credentials SET revoked_at = now WHERE principal_id = P AND revoked_at IS NULL AND id <> :keep`;
  3. inserts the new key;
  4. writes the audit row.

  With `keep = null` it revokes every other key. `created_at` is `unixNow()`, the IAM process's clock in whole seconds.
- **Control** `VaultWorkloadCredentials.#issue` (`packages/control/src/workload-credentials.ts:274`). It:
  1. calls IAM with `keep = row.credential_id`;
  2. puts the key in the vault;
  3. records it with `WorkloadCredentialRepository.put(next, replaces)`, a compare-and-set on `credential_id`. A loser
     deletes its vault copy and throws.

  Only the maintenance path passes `assertHeld`, a local lease check, before steps 1 and 3 (`:288`, `:313`). The
  deploy path passes none (`:268`). No record put is fenced on the lease in SQL, unlike the run writes
  (`invocation.write(fence)`).
- **Who issues.** Deploys reconcile keys (`run-lifecycle.ts:1219`). The maintenance pass renews them
  (`workload-key-rotation.ts`). Both run under the `<app>:<env>` lease. A pass that loses its lease during the IAM
  call keeps going until its next local check. That is how two issuers read the same `K0`.
- **Renewal's contract.** Renewal uses the contract from `approvedProviderAccess(row)`. That is the approved snapshot,
  which a deploy publishes **before** its provider call (`run-lifecycle.ts:1141`).
- **When a key counts as held.** A key counts as held only when the run that handed it ends `succeeded`
  (`confirmHanded`, `markHandedBy`, `listExpiring` in `db/workload-credentials.ts`). A run whose provider deploy
  succeeded can still end `failed`, because `applyApprovedSchema` refuses it in three places:
  - `run-lifecycle.ts:1419`, in a synchronous deploy;
  - `:2184`, in the asynchronous settle;
  - `:2279`, in a cancellation that lost to activation.
- **The invariant on lifetimes.** `MAX_KEY_LIFETIME_SECONDS` is 30 days, and renewal starts below 15 days. A key is
  re-issued only once the recorded key itself is below that threshold, so the key it replaced (the held one) has
  already expired by then. Every design below keeps this invariant. It is why revoking the replaced key on the next
  issuance is safe.
- **Writing without a deploy.** Only Cloudflare declares `managedCredentials`. Its write (`worker-secrets.ts:55`)
  inherits the running Worker's bindings and replaces only the names it is handed. **An extra secret name is harmless;
  a missing one is left as it was.**

## 1. Problem 1: the issuance race

### 1.1 The design (option A, recommended)

**State in IAM**

- `workload_principals.key_seq INTEGER NOT NULL DEFAULT 0`: the workload's counter.
- `credentials.workload_seq INTEGER NULL`: the key's number. `NULL` means the key was issued before sequencing, and it
  counts as 0.
- `credentials.workload_parent_seq INTEGER NULL`: the number of the `keep` the key was issued on top of. It is `NULL`
  when `keep` was null or unknown.
  - Do not use `0` here. A record that is deleted and created again restarts from "no record", so a null `keep` cannot
    be placed in order (I7, §1.4).
- `CREATE UNIQUE INDEX … ON credentials (principal_id, workload_seq) WHERE workload_seq > 0`: a guard against a
  duplicate number.

**`issueKey(keep)`, one transaction (one `batch`)**

1. The identity inserts, as today.
2. `UPDATE workload_principals SET key_seq = key_seq + 1 WHERE principal_id = P`. This serialises the issuances of one
   workload:
   - Postgres: the row lock makes a second transaction wait, then increment the committed value (READ COMMITTED
     re-reads the updated row);
   - D1: batches run one at a time.
3. Insert the key with `workload_seq = key_seq` and `workload_parent_seq = k`. Here `k` is `COALESCE(workload_seq, 0)`
   of `keep` when `keep` is a credential of `P`, and `NULL` otherwise.
4. Only when `k` is known, revoke:
   ```sql
   UPDATE credentials SET revoked_at = :now
   WHERE principal_id = P AND revoked_at IS NULL AND id NOT IN (:keep, :new)
     AND (COALESCE(workload_seq, 0) < :k OR workload_parent_seq < :k)   -- a NULL parent never matches
   ```
   With `keep = null`, or an unknown `keep`, **nothing is revoked.**
5. The audit row, with the count of keys this statement revoked.

`workloads.issueKey` keeps its request and response shapes. Only what `keep` revokes narrows.

**`revokeKeys` gets a bound.** Add an optional `through: credentialId`. With it, IAM revokes only keys whose number is
at most that credential's number. Control passes the credential id of the record it is dropping. A late `revokeKeys`
then cannot revoke a key that a later re-creation issued. Without the field, IAM keeps today's behaviour, so an older
Control still works.

**Control: the record put becomes fenced** on both the deploy and the maintenance path. The put carries the same
`deploy_locks` holder check that run writes use (`AND EXISTS (SELECT 1 FROM deploy_locks WHERE key = ? AND holder = ?
AND expires_at > ?)`), and so does the record delete. To make that possible, `reconcile` and `renew` take the lease's
`fence` instead of the optional `assertHeld`. This is what §1.2 needs when a record restarts. It is no longer an option.

### 1.2 Why it is safe

The claim: **IAM never revokes a key that is recorded now or that can be recorded later.**

1. **Control's record forms a chain.** It moves from `K` to `K'` only through `put(K', replaces = K)`, and `K'` was
   issued by a request with `keep = K`, taken from the same `row`. So `parent(K') = seq(K) < seq(K')`: a chain of
   recorded keys has strictly increasing numbers.
2. **A key `X` can only be recorded while the record names `X`'s parent.** A key with a NULL parent can only be
   recorded into a missing record.
3. **The caller read `K` as the recorded key.** From then on, the record is `K` or a successor of `K`. A successor
   numbers above `seq(K)`. So does a key of a re-created record, because the counter belongs to the IAM workload and
   never restarts. So:
   - a key with `seq(X) < seq(K)` is neither `K` nor anything recorded later;
   - a key with `parent(X) < seq(K)` (non-NULL) needs the record to go back to a key older than `K`, which never
     happens;
   - a key with `parent(X) = seq(K)` is a live contender, and it is kept;
   - a key with a NULL parent is revoked only through its own number, so only once a key numbered above it has been
     recorded.
4. **The one thing the chain does not show is a stale writer.** A writer that read "no record" long ago could insert
   its old key into a record that was later deleted. Its number can sit below a key that a request has already used as
   `keep`. The SQL fence rejects that put, because that writer lost the lease when another holder recorded or
   deleted.
5. **A late caller is harmless.** A stale `keep` has a lower `k`, so its request revokes a subset of what a current
   caller's would.
6. **No clock is read.** `created_at` stays an audit stamp. Order comes from a counter in the same transaction.

**Limits that are stated, not hidden**

- **The fence compares against Control's clock.** It checks `expires_at > nowMs` against the writer's clock, as every
  run write already does. That is the same trust run writes rely on today. It is not new.
- **An old IAM instance during the upgrade still revokes unconditionally.** It also numbers nothing. The guarantee
  holds once no old IAM instance issues: on Cloudflare IAM is one Worker, so a deploy closes the window; on Zerops the
  window lasts the rolling restart. During the window the behaviour is today's (§4).

### 1.3 Why not "refuse when keep is not current" (the literal direction)

Suppose IAM keeps a `current` pointer, moves it at issuance, and refuses unless `keep = current`:

| step | issuer A                                                     | IAM `current` | Control record | issuer B                                                    |
| ---- | ------------------------------------------------------------ | ------------- | -------------- | ----------------------------------------------------------- |
| 1    | reads `K0`, `issue(keep=K0)` → `K1`                          | `K1`          | `K0`           |                                                             |
| 2    | crashes, or loses the lease before `put` (vault or DB error) | `K1`          | `K0`           |                                                             |
| 3    |                                                              | `K1`          | `K0`           | reads `K0`, `issue(keep=K0)` → **refused** (`K0 ≠ current`) |
| 4    |                                                              | `K1`          | `K0`           | every later pass is refused until `K0` expires: an outage   |

To recover, B would have to make IAM drop `K1`. IAM cannot tell a dead `K1` from one that a concurrent issuer C
recorded a moment ago. A slow B that "replaces the current key it was shown" revokes C's recorded key, which is the
original bug.

A correct refusal needs one of two things:

- **a commit step (option B).** The pointer moves only on `workloads.commitKey(new, expected)` after Control records
  the key, and a recovery path re-commits after a crash;
- **a fencing token from Control's row (option C).**

Neither is safer than A. All three rest on Control's compare-and-set and on a number that only grows. What A gives up
is the refusal itself: a late issuer still gets a key, which its own failed record drops and a later issuance revokes.
The refusal is also the source of round 1 finding 3 (a 409 on retry that a deploy treats as terminal), which A cannot
regress.

### 1.4 The interleavings that broke the earlier attempts, and the one the review found

`seq/parent` is written next to each key. `K0` is the recorded key, with `seq 5`.

**I1: two issuers with `keep = K0`; the late one comes after more than 120 s** (round 1 finding 1, on SQLite and
Postgres)

| step | event                                             | main             | attempt 1 (120 s window)                 | option A                                                       |
| ---- | ------------------------------------------------- | ---------------- | ---------------------------------------- | -------------------------------------------------------------- |
| 1    | A and B read `K0`; A stalls (lease lost)          |                  |                                          |                                                                |
| 2    | B: `issue(keep=K0)` → `K1`; record; write         | `K1` live        | `K1` live                                | `K1` 6/5                                                       |
| 3    | more than 120 s later, A: `issue(keep=K0)` → `K2` | **`K1` revoked** | **`K1` revoked** (older than the window) | k=5: `K1` is neither below 5 nor parented below 5. `K2` 7/5    |
| 4    | A: `put(K2, replaces K0)`                         | fails            | fails                                    | the fence and the compare-and-set fail; A drops its vault copy |
| 5    | next issuance, `keep=K1`                          |                  |                                          | k=6: revokes `K0` (5<6) and `K2` (parent 5<6)                  |

**I2: clock skew between IAM instances** (round 2 finding 1a)

| step | event                                                                       | attempt 2 (revoke `created_at` < keep's) | option A       |
| ---- | --------------------------------------------------------------------------- | ---------------------------------------- | -------------- |
| 1    | `K0` on instance X, `created_at = 1000`                                     |                                          | `K0` 5         |
| 2    | B issues `K1` on instance Y, whose clock is 10 s behind: `created_at = 995` |                                          | `K1` 6/5       |
| 3    | late A: `issue(keep=K0)`                                                    | revokes `created_at < 1000`: **`K1`**    | k=5: `K1` kept |

**I3: two keys in the same second** (round 2 finding 1b)

| step | event                                                           | attempt 2                                           | option A                               |
| ---- | --------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------- |
| 1    | `K0` recorded at second `t`                                     |                                                     | `K0` 5                                 |
| 2    | O: `issue(keep=K0)` → `O` at `t`; O crashes before `put`        |                                                     | `O` 6/5                                |
| 3    | B: `issue(keep=K0)` → `K1` at `t`; record                       |                                                     | `K1` 7/5; `O` kept (parent = k)        |
| 4    | next issuance `keep=K1`                                         | revokes `created_at < t`: **`O` leaks**             | k=7: `O` (parent 5<7) and `K0` revoked |
| 5    | variant: `K1` in the same second as `K0`, then a late `keep=K0` | `K1` survives only because the comparison is strict | ordered by number, not by time         |

**I4: `keep = null`, the first issuance** (round 1 finding 5)

| step | event                                | main / attempt 1 | option A                                                 |
| ---- | ------------------------------------ | ---------------- | -------------------------------------------------------- |
| 1    | A and B read "no record"             |                  |                                                          |
| 2    | B: `issue(keep=null)` → `K1`; insert |                  | `K1` 1/NULL                                              |
| 3    | late A: `issue(keep=null)` → `K2`    | **revokes `K1`** | revokes nothing; `K2` 2/NULL                             |
| 4    | A: insert-if-absent fails            |                  | A drops its vault copy and throws                        |
| 5    | issuances `keep=K1`, then `keep=K3`  |                  | the first revokes nothing; the second revokes `K2` (2<3) |

**I5: Postgres issuance transactions that overlap.** The counter `UPDATE` serialises them. The second transaction's
revocation sees the first transaction's key, whose parent equals k, so it is kept.

**I6: a retry after a failed record** (round 1 finding 3). There is no refusal, so there is no 409.

**I7: a record that is deleted and created again** (review finding 1, against the first version of this draft, which
gave a null `keep` parent 0)

| step | event                                                                                 | parent 0 for a null keep (first draft) | option A as revised                                   |
| ---- | ------------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------- |
| 1    | A reads `K0` (5), then stalls before its IAM call                                     |                                        |                                                       |
| 2    | a deploy drops the slot; a later deploy re-adds it: `issue(keep=null)` → `K1`; record | `K1` 6/0                               | `K1` 6/NULL                                           |
| 3    | A: `issue(keep=K0)`                                                                   | 0<5: **revokes the recorded `K1`**     | `K1`'s parent is NULL; 6 ≥ 5: kept                    |
| 4    | A: `put`                                                                              | fails                                  | the fence fails (A lost the lease at step 2)          |
| 5    | a late `revokeKeys` from the drop in step 2                                           | revokes `K1`                           | `through = K0`: revokes only keys numbered 5 or below |

### 1.5 Orphans: what is left and who cleans it up

- **A losing issuer** (its fenced compare-and-set failed) drops its vault copy and throws. The next pass or deploy
  retries.
  - If the loser named a `keep`, its key is revoked by the next issuance on top of the winner.
  - If it named none, its key is revoked once a key numbered above it is recorded and then used as `keep`.
- **A crashed issuer** leaves two things:
  - its IAM key, revoked by the issuance after the next successful record, or at its own 30-day expiry;
  - possibly a vault row, if it crashed between `vault.putSecret` and the put (`workload-credentials.ts:295`). That
    row is sealed and nothing references it. It is not "stored nowhere". Removing it needs a sweep of vault rows
    under the `platform:workload-key:` purpose that no record references (Q2).
- **The held key** (the one that a pending record replaced) is revoked by the next issuance on top of the recorded key,
  exactly as today. By the invariant in §0 it has expired by then.

## 2. Problem 2: the variables the running version reads

### 2.1 The design

**State in Control**

- `runs.handed_workload_variables TEXT NULL`: the JSON list `[{ kind, name, variables: [...] }]` of the key slots the
  run handed. It holds names only, never a key. The deploy writes it, fenced, after `reconcileWorkloadKeys` and before
  the provider call, from the same `credentialSlots(approvedContract)` that chose the names.
- `runs.deployed_at INTEGER NULL`: set when Control sees the run's provider deploy succeed. It is only a stamp, and
  nothing orders by it.
  - The migration sets it to `0` for every run that is already `succeeded`, because those deployed under the old rule.
- `app_env_running_versions (app_id, env) → run_id, recorded_at`, with `ON DELETE CASCADE` from `app_envs`: the run
  whose provider deploy last succeeded.
- `app_env_running_candidates (app_id, env, run_id)`, with the same cascade. These are the runs after `run_id` that
  reached the provider call and ended `failed` without `failure_cause = 'untouched'`.
  - A `NULL` cause counts as ambiguous. `rejected` and `expired` never reach the provider.
  - All such runs are kept, not only the last one. Any of them may be the one that runs (review finding 2).

**The success points**

At each of these, one fenced batch sets `deployed_at`, moves the pointer, and clears the candidates. It runs where
Control first learns that the provider deploy succeeded, before anything that can still fail the run:

| path                                       | where                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| synchronous outcome                        | `deployRun`, `outcome.state === 'succeeded'`, before `applyApprovedSchema` (`run-lifecycle.ts:1412`)         |
| asynchronous outcome                       | `settleUnfinishedRun`, `reconcile` answers `succeeded`, before `applyApprovedSchema` (`:2183`)               |
| a cancellation that lost to activation     | `settleRunCancellation`, `outcome === 'succeeded'`, before `applyApprovedSchema` (`:2278`; review finding 4) |
| a migration run settled from its operation | `settleUnfinishedRun:2140` when `migration.deployed === 1`, if `deployed_at` is still null                   |
| rollback and relocation deploys            | the same points. They record the older contract they redeploy, which is what then runs                       |

- **A failed run.** A run that ends `failed` with an ambiguous cause, after it handed keys, joins the candidates in
  its `markRunFinished` batch.
- **Not recorded.** Dry runs and dev-sandbox deploys write nothing.
- **A crash in between.** If Control crashes between the provider's success and the write, the run stays `running`
  with its external id, and the settle path writes the pointer later.

**How renewal uses it** (`rotateEnvironment`, `renew`)

1. Read the pointer and the candidates. The slots are the union of their runs' `handed_workload_variables`. A record
   whose slot none of them names is skipped, as today.
2. Build the values: each variable gets the key of the record of the slot that names it.
   - **If two slots name one variable with different records** (an import kept its name but moved to another owner
     between the running run and a candidate; review finding 3), renewal writes neither.
   - It logs the coordinates. The record stays pending, so the existing 7-day expiry warning fires for the key the
     running version holds. A deploy resolves it.
   - Renewal never guesses which owner runs.
3. **If the record cannot be trusted, rebuild it** (§3, "upgrade"). That is the case when there is no pointer, or when
   a run of the environment after the pointer's reached the provider without `handed_workload_variables`. Such a run
   was written by an older Control instance (review finding 5). Detecting it by run order is approximate, and a false
   positive only costs one rebuild.
4. **"Handed" now means `deployed_at IS NOT NULL`** instead of `status = 'succeeded'`. This applies in `confirmHanded`,
   `markHandedBy` and `listExpiring`, and in renewal's own check of `handedBy`. A key handed by the run that failed at
   `:1419` is then confirmed, not written again.

### 2.2 The interleavings

`R1` runs and reads `FABRIKA_CONNECT_FOO_KEY`. `R2` renames the import `FOO → BAR` for the same owner, so one record
has two variable names. `R3` attempts `BAZ`.

| case                                                                                  | main (approved contract)             | attempt 2 (newest succeeded run)     | this design                                                                               |
| ------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------- |
| P1: R2 publishes; the provider fails `untouched` (round 1 finding 2)                  | `BAR`; `FOO` expires, **no warning** | `FOO` ✓                              | pointer `R1` → `FOO` ✓                                                                    |
| P2: R2's provider succeeds; the schema step fails at `:1419` (round 2 finding 2)      | `BAR` ✓                              | **`FOO`**; `BAR` expires, no warning | pointer `R2`, written before the schema step → `BAR` ✓; R2's key counts as held           |
| P3: R2 fails without `untouched`                                                      | `BAR` only                           | `FOO` only                           | candidate `R2` → `FOO` and `BAR` ✓                                                        |
| P3': R2 fails ambiguous, then R3 fails ambiguous (review finding 2)                   | `BAZ`                                | `FOO`                                | candidates `R2`, `R3` → `FOO`, `BAR`, `BAZ` ✓                                             |
| P3'': R2 keeps `FOO` but imports from owner B, and fails ambiguous (review finding 3) | B's key under `FOO`                  | A's key under `FOO`                  | conflict: neither written; the 7-day warning fires; a deploy resolves it                  |
| P4: R2 is asynchronous and settles later as succeeded                                 | `BAR`                                | `FOO` until it settles               | the pointer moves at the settle point; the pass skips an environment with a `running` run |
| P5: a cancellation of R2 loses to activation                                          | `BAR`                                | `FOO`                                | pointer `R2` from `settleRunCancellation` ✓                                               |
| P6: a rollback to R1                                                                  | ✓                                    | ✓                                    | pointer → the rollback run, with R1's names ✓                                             |

**A related gap, not in #698 (Q4).** A non-additive `reconcile` drops the records that the new contract no longer
names, and revokes a dropped import's connector key at the owner (`workload-credentials.ts:204`). It does both
**before** the provider call. A deploy that removes an import and then fails leaves the running version with a revoked
connector key. With the running record in place, the drop can move to the success point: drop what neither the
running version nor a candidate names. The `revokeKeys` call then uses the `through` bound from §1.1.

`applyNarrowing` (`run-lifecycle.ts:1786`) also reads "the last succeeded run" as the running version. It is a natural
next consumer of the pointer, but out of scope here.

## 3. Schema, migrations, backfill and upgrade

Each bundle gets one new file per dialect, and the two dialects state the same outcome (ADR-0017;
`packages/control/DATABASE.md`). A column that a row shape types `number` is `INTEGER` (int4) on Postgres. File numbers
are whatever comes next when each PR lands.

**IAM** (`packages/iam/migrations{,-postgres}/00NN_workload_key_sequence.sql`)

```sql
ALTER TABLE workload_principals ADD COLUMN key_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE credentials ADD COLUMN workload_seq INTEGER;
ALTER TABLE credentials ADD COLUMN workload_parent_seq INTEGER;
CREATE UNIQUE INDEX idx_credentials_workload_seq ON credentials (principal_id, workload_seq) WHERE workload_seq > 0;
```

- **No backfill.** Existing keys keep `NULL`, which counts as number 0 with no parent.
  - The first issuance after the upgrade (`keep` = an existing key, k = 0) revokes nothing.
  - The second (`keep` = the first numbered key) revokes every unnumbered key except `keep`. By the invariant in §0,
    those have expired by then.
- **No numbering by `created_at`.** That would bring back the refuted clock order: a contender in flight during the
  upgrade could get a lower number than the recorded key.

**Control** (`packages/control/migrations{,-postgres}/00NN_running_version.sql`)

```sql
ALTER TABLE runs ADD COLUMN handed_workload_variables TEXT;
ALTER TABLE runs ADD COLUMN deployed_at INTEGER;
UPDATE runs SET deployed_at = 0 WHERE status = 'succeeded';
CREATE TABLE app_env_running_versions (
	app_id      TEXT NOT NULL,
	env         TEXT NOT NULL,
	run_id      TEXT NOT NULL,
	recorded_at INTEGER NOT NULL,
	PRIMARY KEY (app_id, env),
	FOREIGN KEY (app_id, env) REFERENCES app_envs (app_id, env) ON DELETE CASCADE
);
CREATE TABLE app_env_running_candidates (
	app_id TEXT NOT NULL,
	env    TEXT NOT NULL,
	run_id TEXT NOT NULL,
	PRIMARY KEY (app_id, env, run_id),
	FOREIGN KEY (app_id, env) REFERENCES app_envs (app_id, env) ON DELETE CASCADE
);
```

- **No foreign key to `runs`**, so no table rebuild on SQLite.
- **The JSON column is parsed once, at the repository.** A malformed value means "unknown", and the rebuild below
  runs.

**Upgrade: a lazy rebuild, so no deploy is needed** (review finding 6)

The first renewal of an environment that has no trustworthy record (§2.1, step 3) rebuilds the record from history,
once, under the environment's lease, and persists it:

1. The pointer is the newest run with `deployed_at` set.
2. The candidates are every later run that reached the provider and ended `failed` without `untouched`.
3. Their slots are derived from each run's snapshot contract, read with `runs.document(snapshot_json)`.

The rebuild includes too much rather than too little: a false candidate costs one harmless extra secret, or a conflict
that falls back to the warning. A run whose snapshot cannot be read makes the rebuild fail for that environment. That
pass renews with today's approved contract, logs it, and retries the rebuild next pass. That is the only residual
case, and it is no worse than today.

## 4. Rollout across IAM, Control and the provider

**No order is required between the halves.** Each half is safe on its own, and in either mixed state it behaves no
worse than today.

| state during an upgrade                                       | behaviour                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| new IAM, old Control                                          | old Control sends `keep` as before. The new IAM revokes a subset of what the old one did. A null `keep` now revokes nothing, so a first issuance leaves its orphans until later issuances. Old Control sends no `through`: `revokeKeys` behaves as today. |
| old IAM, new Control                                          | problem 1 behaves as today, because the fix lives in IAM. Problem 2 needs nothing from IAM. Control sends `through`, which an old IAM ignores.                                                                                                            |
| old and new IAM instances together (a Zerops rolling restart) | an old instance numbers nothing and revokes unconditionally: today's race, for the length of the window. Guarantees hold once only new instances issue. Cloudflare IAM is one Worker, so a deploy closes the window.                                      |
| old and new Control instances together                        | an old instance's deploy leaves no `handed_workload_variables`. The new renewal sees that (§2.1, step 3) and rebuilds instead of trusting a stale pointer.                                                                                                |

- **The provider is unchanged.** `ProviderManagedCredentials.write` already takes any set of names.
- **The protocol (ADR-0062) is unchanged.** The application↔platform protocol does not move: no row, header, claim or
  `FABRIKA_*` name changes, and no application has to redeploy. The Control↔IAM admin RPC keeps its shapes, apart
  from the optional `through` field on `revokeKeys`.
- **The local composition changes.** `provider-cloudflare/src/local-workload-keys.ts:48` relied on a null `keep`
  revoking the earlier keys. It now calls `workloads.revokeKeys` before it issues. That path is local only and has no
  race.

**The root CLAUDE.md rollout questions**

1. **Generated files.** None changes: no sidecar workflow, `zerops.yaml`, import YAML or `wrangler.jsonc`. The new
   tables need no binding or Durable Object. `upgrade` has nothing to rewrite.
2. **Environment variables.** None is added, renamed or removed on any service. What changes is which managed
   workload-key names the Cloudflare renewal writes to an application Worker: the running version's and the
   candidates'. Names it does not write stay as they were (`worker-secrets.ts:62`).
3. **Provider state.**
   - IAM credentials from older versions have no number. They count as 0 and pass the new rule (§3).
   - Control records are unchanged. The runs that already succeeded get `deployed_at = 0`.
   - Each environment rebuilds its running record lazily, without a deploy (§3).
   - No service, bucket or Worker that an older version created is checked differently.
4. **Floating pins.** None is touched.

The migrations run on upgrade in the `iam` and `control` bundles. There is no operator step, so nothing changes under
`docs/reference/` beyond the IAM and Control CLAUDE.md notes on rotation.

## 5. Tests that would prove it

The IAM tests run on SQLite and, with `FABRIKA_TEST_POSTGRES_URL`, on Postgres, as #698's did. "Expected to fail on"
names the code each test targets: main (M), attempt 1 `769757ab2` (A1), attempt 2 `91a13c3de` (A2). The implementing
PR measures each one by reverting the fix and reports that measurement, not this column.

| #   | test (where)                                                                                                                                                                                                                                        | expected to fail on |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| T1  | I1: `keep=K0` twice, with the injected clock moved **more than 120 s** before the second; `K1` stays live (`iam/__tests__/workloads.test.ts`)                                                                                                       | M, A1               |
| T2  | I4: `keep=null` twice; the first key stays live; the orphan is revoked two issuances later                                                                                                                                                          | M, A1               |
| T3  | I2: the injected `unixNow` moves backwards between `K0` and `K1`; a late `keep=K0` leaves `K1` live                                                                                                                                                 | M, A2               |
| T4  | I3: `K0`, orphan `O` and `K1` in one second; the issuance `keep=K1` revokes `O`                                                                                                                                                                     | A2 (a leak)         |
| T5  | Postgres: 50 rounds of two concurrent `issueKey(keep=K0)` on two connections; unique numbers, both parents = k, neither revoked (`workload-key-issuance-postgres.test.ts`)                                                                          | M                   |
| T6  | `keep` is never revoked, even when it is revoked or expired; an unknown `keep` revokes nothing                                                                                                                                                      | —                   |
| T7  | I7: a record re-created after the keep's number is read; a late `keep=K0` leaves `K1` live; `revokeKeys(through=K0)` leaves `K1` live                                                                                                               | the first draft, M  |
| T8  | the migration: unnumbered rows; the first numbered issuance revokes nothing, the second revokes the old keys except `keep`                                                                                                                          | —                   |
| T9  | Control + a real IAM repository: a gated issuer pauses A after it reads `K0`; B renews, records and writes `K1`; A resumes **more than 120 s later**; A's fenced put fails, `K1` is live at IAM (`control/__tests__/workload-key-rotation.test.ts`) | M, A1               |
| T10 | the fenced put: a writer whose lease was taken over records nothing, on the deploy path and the maintenance path                                                                                                                                    | M                   |
| T11 | P1: an import rename published, the provider fails `untouched`; renewal writes the old name only                                                                                                                                                    | M                   |
| T12 | P2: the provider succeeds, `applyApprovedSchema` refuses; the pointer is R2, renewal writes the new name, R2's key counts as held                                                                                                                   | A2                  |
| T13 | P3 and P3': one ambiguous failure, then two in a row; renewal writes every candidate's names                                                                                                                                                        | M, A2               |
| T14 | P3'': one variable, two owners; renewal writes neither and the expiry warning fires                                                                                                                                                                 | —                   |
| T15 | P4 and P5: the asynchronous settle and a cancellation that lost to activation both move the pointer; a crash between the provider's success and the write is settled again                                                                          | —                   |
| T16 | dry runs and dev sandboxes write no pointer; a rollback points at the rollback run                                                                                                                                                                  | —                   |
| T17 | the upgrade rebuild: no pointer, history R1 deployed, R2 failed at `:1419`, R3 failed ambiguous; the rebuild yields R2 plus candidate R3. An old-writer run without the column triggers a rebuild                                                   | —                   |
| T18 | the local composition revokes the previous set before it issues                                                                                                                                                                                     | —                   |
| T19 | `postgres-schema.test.ts` pins the new int4 columns in both bundles                                                                                                                                                                                 | —                   |

T1–T3, T9, T12 and T13 turn the reproductions from #698's rounds into regression tests. T7, T13–T15 and T17 cover the
findings of this draft's review round.

## 6. Open questions for the user

**Q1. Which mechanism for problem 1?**

| option                                                                                                                      | cost                                                                                                        | risk                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **A. Per-workload number + revoke what can no longer be recorded (§1.1)**                                                   | 1 IAM migration, 1 statement, an optional `through` field; Control fences its record put                    | orphans live up to about two rotations (Q2)                                                    |
| B. IAM `committed` pointer; refuse unless `keep = committed`; a `commitKey` RPC after Control records; a recovery re-commit | +1 RPC per issuance, a stored "replaced" id in Control, recovery code, two-phase failure states             | a new way to get stuck: a divergence that recovery misses blocks renewal until the key expires |
| C. A fencing generation from Control's row, passed to IAM                                                                   | a Control counter that has to survive deleted records (a tombstone or a global counter), plus the IAM check | the same strength as A, with more state                                                        |

**Recommendation: A.** It excludes every refuted interleaving and the re-creation case, and it adds no new way to get
stuck. B is the literal direction. It buys refusing a late issuer instead of handing it an orphan.

**Q2. How fast should orphans go?**

- **(a) the parent rule plus numbers (in A).**
  - A key issued on a known `keep` is revoked at the next issuance on top of the winner.
  - A key issued on a null `keep`, or by a crashed issuer, is revoked about two issuances later, or at its 30-day
    expiry.
- **(b) as (a), plus a sweep of unreferenced workload-key vault rows** in the maintenance pass. That is the case in
  §1.5 where a crash leaves a sealed vault row behind.
- **(c) as (b), plus a loser revokes its own key** through a new `workloads.revokeKey`.

**Recommendation: (b).** The IAM key of an orphan is in no record, but a crash can leave its sealed vault row, and that
row should not outlive the key. (c) adds an RPC for a key that is already dead.

**Q3. Ambiguous failures: write the union of the names?**

- **(a) recommended:** the union of the running run and every candidate. A variable with conflicting keys is not
  written; the warning fires.
- **(b) the running run only.** This is P3's outage if the failed run's Worker is the one running.
- **(c) ask the provider which version runs** (Cloudflare can name the active version). That is a new provider
  capability, and the union already covers every case except the conflict.

**Recommendation: (a).**

**Q4. Should the connector drop move to the success point in this work?** Today a failed deploy that removes an import
revokes the running version's connector key (§2.2).

- **(a) yes, in the Control PR.** It uses the same pointer, about +1.5 h.
- **(b) a separate task.**
- **(c) accept it.**

**Recommendation: (a).** It is the same class of bug as P1.

**Q5. How do existing installations get their running record?**

- **(a) recommended:** the lazy rebuild from run snapshots (§3). It converges without a deploy.
- **(b) the approved contract until the next deploy.** It does not converge for an application that is not deployed,
  which goes against ADR-0062's "an upgrade never forces a redeploy".
- **(c) an explicit upgrade step** that rebuilds every environment at once.

**Recommendation: (a).** It runs under the lease that already guards renewal.

**Q6. Should `revokeKeys` get the `through` bound now?**

- **(a) yes.** It closes a late `revokeKeys` against a re-created record (I7, step 5). It is one optional field, used by
  the connector drop.
- **(b) later, with Q4.**

**Recommendation: (a),** together with Q4. Without Q4 it is still worth it on the deploy-time drop.

## 7. Review round of this draft

**The reviewer:** GPT `gpt-6.1-sol` (Codex agent), on commit `889a09469`, with a brief that pointed it at the sources,
not at this draft's conclusions. It ran in-memory SQLite probes of the proposed predicate and of both migrations. It did
not run Postgres. **Verdict: changes, with 6 blocking and 3 non-blocking findings. All nine are folded in:**

| # | finding                                                                                                                            | severity     | outcome in this version                                                                |
| - | ---------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------- |
| 1 | parent 0 for a null `keep` revokes a re-created record's key; the fence alone does not close it; a late `revokeKeys` does the same | blocking     | NULL parent for a null `keep`; mandatory fence; `revokeKeys.through`; I7, T7           |
| 2 | one candidate cannot hold consecutive ambiguous failures                                                                           | blocking     | a candidates table, cleared only by a success; P3', T13                                |
| 3 | the union can give one variable two different keys                                                                                 | blocking     | the conflict rule: write neither, warn; P3'', T14                                      |
| 4 | a cancellation that loses to activation is a success point (`run-lifecycle.ts:2278`)                                               | blocking     | added to the success points; P5, T15                                                   |
| 5 | a mixed Control can leave a stale pointer; an old IAM during the upgrade is not covered                                            | blocking     | old-writer detection triggers a rebuild; the mixed-IAM window is stated in §1.2 and §4 |
| 6 | the fallback did not converge without a deploy                                                                                     | blocking     | the lazy rebuild from snapshots (§3, Q5)                                               |
| 7 | a crash can leave a sealed vault row; "stored nowhere" was wrong                                                                   | non-blocking | corrected in §1.5; the sweep is Q2 (b)                                                 |
| 8 | the tests missed the new cases; T8/T9 needed an explicit delay over 120 s to refute A1                                             | non-blocking | T7, T10, T13–T18 added; explicit delays; expected and measured are kept apart          |
| 9 | `assertHeld` runs on the maintenance path only                                                                                     | non-blocking | corrected in §0; the fence replaces it on both paths                                   |

What the reviewer found sound:

- the sibling and ancestor argument of §1.2 on an unbroken chain;
- counter serialisation under Postgres READ COMMITTED and in D1 batches;
- the synchronous and asynchronous success points before the round-2 schema failures;
- both migrations applying on SQLite with foreign keys on.

## 8. Effort, in agent hours

| piece                                                                                                                                                                      | hours                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| IAM PR: migration in both dialects, `issueKey`, `revokeKeys.through`, the contract doc, the local composition, T1–T8, T18                                                  | 2.5–3.5                    |
| Control PR: migrations, the fenced put on both paths, four success points, candidates, renewal with the conflict rule, the "handed" queries, the lazy rebuild, T9–T17, T19 | 5–6.5                      |
| Q2 (b) vault sweep                                                                                                                                                         | +0.5                       |
| Q4 connector drop at the success point                                                                                                                                     | +1.5                       |
| review rounds (two reviewers each: credentials and migrations are risk areas) and CI                                                                                       | 1.5–2                      |
| **total**                                                                                                                                                                  | **about 10–13 h, two PRs** |

**Waits on the user**

- the answers to Q1–Q6;
- the release and installation upgrade card afterwards (the Cloudflare and Zerops installations). Before the upgrade,
  no installation changes.
