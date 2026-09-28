-- The IAM schema the Cloudflare runner reported, written beside the run's terminal status so a
-- control self-deploy that loses the awaiting RPC can still apply it from the maintenance sweep.
ALTER TABLE runs ADD COLUMN iam_reconcile_json TEXT;

-- A LEASE, not a lock: the control process applying the reconcile stamps it, and another may take it
-- over once it is older than the lease. IAM's schema PUT is full-state, so a second apply is safe.
ALTER TABLE runs ADD COLUMN iam_reconcile_claimed_at INTEGER;

-- Set once IAM accepted the reconcile. A refused one is settled by failing the run instead.
ALTER TABLE runs ADD COLUMN iam_reconcile_applied_at INTEGER;

CREATE INDEX runs_pending_iam_reconcile ON runs (finished_at, id)
	WHERE iam_reconcile_json IS NOT NULL AND iam_reconcile_applied_at IS NULL;
