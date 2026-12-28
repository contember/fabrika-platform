// @fabrika/db/migrations — the framework's own tables in an application's schema (`fabrika_*`, ADR-0017). The
// migration runner applies them as the bundle `fabrika` before the application's `app` bundle; codegen leaves them
// out, so no store reaches them. Plain data, imported by the runner and by `@fabrika/db`'s framework side.

/** Migration identity of the framework's tables in every application schema: bundle `fabrika`, same ledger. */
export const FRAMEWORK_MIGRATION_BUNDLE = 'fabrika'

export const WEBHOOK_BINDINGS_TABLE = 'fabrika_webhook_bindings'
export const WEBHOOK_DELIVERIES_TABLE = 'fabrika_webhook_deliveries'
export const JOB_LEASES_TABLE = 'fabrika_job_leases'
export const JOB_KICKS_TABLE = 'fabrika_job_kicks'
export const JOB_WAKES_TABLE = 'fabrika_wakes'
export const JOB_SCHEDULE_TABLE = 'fabrika_job_schedule'
export const FORM_ADMISSIONS_TABLE = 'fabrika_form_admissions'
export const FORM_CHALLENGES_TABLE = 'fabrika_form_challenges'
export const FORM_FILES_TABLE = 'fabrika_form_files'
export const FORM_BYTES_TABLE = 'fabrika_form_bytes'
export const FILES_TABLE = 'fabrika_files'
export const FILE_DELETIONS_TABLE = 'fabrika_file_deletions'
export const REQUEST_RECEIPTS_TABLE = 'fabrika_request_receipts'
export const LIST_CURSOR_KEY_TABLE = 'fabrika_list_cursor_key'
export const PUSH_SUBSCRIPTIONS_TABLE = 'fabrika_push_subscriptions'
export const NOTIFICATIONS_TABLE = 'fabrika_notifications'
export const NOTIFICATION_READS_TABLE = 'fabrika_notification_reads'
export const SIGN_OUTS_TABLE = 'fabrika_sign_outs'
export const LIVE_CHANGES_TABLE = 'fabrika_live_changes'
export const MEMBER_STATES_TABLE = 'fabrika_member_states'
export const MEMBER_CURSOR_TABLE = 'fabrika_member_cursor'
/** The function an application's last adoption migration calls with the name of a file collection it adopted. */
export const FILES_RELEASE_FUNCTION = 'fabrika_files_release'
/**
 * The function an adoption migration calls right before it reads a collection's table: it copies the rows an older
 * instance wrote since 0008 ran, so each one it adopts has its `fabrika_files` row. Idempotent.
 */
export const FILES_COPY_FUNCTION = 'fabrika_files_copy_legacy'

export interface FrameworkMigration {
	/** Ordered by name; an applied one is immutable, like an application's. */
	readonly name: string
	readonly sql: string
}

export const FRAMEWORK_MIGRATIONS: readonly FrameworkMigration[] = Object.freeze([
	Object.freeze({
		name: '0001_webhooks.sql',
		sql: `-- A binding admits deliveries for one scope value from one provider account, signed with its own secret.
CREATE TABLE ${WEBHOOK_BINDINGS_TABLE} (
	id TEXT PRIMARY KEY,
	webhook TEXT NOT NULL,
	scope_type TEXT NOT NULL,
	scope_value TEXT NOT NULL,
	account TEXT NOT NULL,
	secret TEXT NOT NULL,
	created_by TEXT NOT NULL,
	created_at BIGINT NOT NULL
);

-- GitHub signs no timestamp, so a recorded delivery id is the replay defence.
CREATE TABLE ${WEBHOOK_DELIVERIES_TABLE} (
	binding_id TEXT NOT NULL REFERENCES ${WEBHOOK_BINDINGS_TABLE} (id) ON DELETE CASCADE,
	delivery_id TEXT NOT NULL,
	received_at BIGINT NOT NULL,
	PRIMARY KEY (binding_id, delivery_id)
);
`,
	}),
	Object.freeze({
		name: '0002_job_leases.sql',
		sql: `-- One row per job: the lease a run takes, fenced by its generation, and the outcome of the last run.
CREATE TABLE ${JOB_LEASES_TABLE} (
	job TEXT PRIMARY KEY,
	generation INTEGER NOT NULL,
	holder TEXT,
	expires_at TIMESTAMPTZ NOT NULL,
	attempt_deadline TIMESTAMPTZ NOT NULL,
	first_seen_at TIMESTAMPTZ NOT NULL,
	last_started_at TIMESTAMPTZ,
	last_finished_at TIMESTAMPTZ,
	last_status TEXT,
	last_succeeded_at TIMESTAMPTZ,
	last_duration_ms INTEGER,
	last_missed_reported_at TIMESTAMPTZ
);
`,
	}),
	Object.freeze({
		name: '0003_form_admissions.sql',
		sql: `-- A form's admission counters, one row per form, bucket (a client's digest, or the form's accepted submissions) and
-- minute; a row of a past minute is expired and pruned by the next admission.
CREATE TABLE ${FORM_ADMISSIONS_TABLE} (
	form TEXT NOT NULL,
	bucket TEXT NOT NULL,
	window_start TIMESTAMPTZ NOT NULL,
	count INTEGER NOT NULL,
	PRIMARY KEY (form, bucket, window_start)
);
CREATE INDEX ${FORM_ADMISSIONS_TABLE}_window_start ON ${FORM_ADMISSIONS_TABLE} (window_start);

-- The digest of each challenge token a form accepted, until the token could no longer verify: a replay is refused.
CREATE TABLE ${FORM_CHALLENGES_TABLE} (
	form TEXT NOT NULL,
	token_digest TEXT NOT NULL,
	expires_at TIMESTAMPTZ NOT NULL,
	PRIMARY KEY (form, token_digest)
);
CREATE INDEX ${FORM_CHALLENGES_TABLE}_expires_at ON ${FORM_CHALLENGES_TABLE} (expires_at);
`,
	}),
	Object.freeze({
		name: '0004_job_kicks.sql',
		sql: `-- Whether a kick arrived after the job's current run started: that run runs the job once more after it succeeded.
-- Apart from the lease row, so a kick never waits on the fence a running attempt holds there.
CREATE TABLE ${JOB_KICKS_TABLE} (
	job TEXT PRIMARY KEY,
	pending BOOLEAN NOT NULL
);
`,
	}),
	Object.freeze({
		name: '0005_form_files.sql',
		sql: `-- A file a form received with a submission, owned by nobody and served by no endpoint. It is 'pending' from before
-- its object (<collection>/<id>) is written until the submission's inbox row commits, then 'held' until held_until:
-- the job that drains the inbox attaches it to its owner, which moves it into the collection's own table, or the
-- sweep deletes its object and the row once the hold ended (a pending row once it is an hour old).
CREATE TABLE ${FORM_FILES_TABLE} (
	id UUID PRIMARY KEY,
	form TEXT NOT NULL,
	collection TEXT NOT NULL,
	status TEXT NOT NULL CONSTRAINT ${FORM_FILES_TABLE}_status CHECK (status IN ('pending', 'held')),
	object_key TEXT NOT NULL UNIQUE,
	size BIGINT,
	sha256 TEXT,
	content_type TEXT NOT NULL,
	original_name TEXT,
	created_at TIMESTAMPTZ NOT NULL,
	held_until TIMESTAMPTZ
);
CREATE INDEX ${FORM_FILES_TABLE}_created_at ON ${FORM_FILES_TABLE} (created_at);
`,
	}),
	Object.freeze({
		name: '0006_form_bytes.sql',
		sql: `-- The bytes a form's files may write per hour, shared by every instance: one row per form and hour, which the next
-- reservation of a later hour prunes. A file reserves its collection's maxBytes before its object is written.
CREATE TABLE ${FORM_BYTES_TABLE} (
	form TEXT NOT NULL,
	window_start TIMESTAMPTZ NOT NULL,
	bytes BIGINT NOT NULL,
	PRIMARY KEY (form, window_start)
);
`,
	}),
	Object.freeze({
		name: '0007_webhook_delivery_claims.sql',
		sql: `-- A delivery is claimed with a lease and completed in its handler's transaction, which clears the lease. A claim
-- whose lease expired without completion is taken over by the provider's redelivery. Every row recorded before has
-- no lease, so it stays a completed delivery, as does one an older framework release records during a rollout.
ALTER TABLE ${WEBHOOK_DELIVERIES_TABLE} ADD COLUMN lease_until BIGINT;
`,
	}),
	Object.freeze({
		name: '0008_files.sql',
		sql: `-- Every stored file: a value a table's file column references by id. A row is 'pending' from before its object
-- (<kind>/<id>) is written until the first reference claims it, then 'quarantined' (a scanning kind) or 'live'; the scan
-- makes a quarantined one 'live' or 'rejected'. scope is the top-level value of its first dimensional reference; legacy
-- names the collection a migrated file came from, which the sweep never deletes.
CREATE TABLE ${FILES_TABLE} (
	id UUID PRIMARY KEY,
	kind TEXT NOT NULL,
	status TEXT NOT NULL CONSTRAINT ${FILES_TABLE}_status CHECK (status IN ('pending', 'quarantined', 'live', 'rejected')),
	object_key TEXT NOT NULL UNIQUE,
	size BIGINT,
	sha256 TEXT,
	content_type TEXT NOT NULL,
	name TEXT,
	scope TEXT,
	request TEXT,
	created_at TIMESTAMPTZ NOT NULL,
	object_version TEXT,
	scan_attempts INTEGER NOT NULL DEFAULT 0,
	scan_after TIMESTAMPTZ,
	legacy TEXT
);
CREATE INDEX ${FILES_TABLE}_created_at ON ${FILES_TABLE} (created_at) WHERE legacy IS NULL;
CREATE INDEX ${FILES_TABLE}_scan ON ${FILES_TABLE} (scan_after) WHERE status = 'quarantined';
CREATE INDEX ${FILES_TABLE}_legacy ON ${FILES_TABLE} (legacy) WHERE legacy IS NOT NULL;

-- An object whose file row is deleted, until the object is: the sweep finishes a deletion a crash interrupted.
CREATE TABLE ${FILE_DELETIONS_TABLE} (
	object_key TEXT PRIMARY KEY,
	recorded_at TIMESTAMPTZ NOT NULL
);

-- Copies the held rows of a collection's table (fabrika_files_<collection>) into ${FILES_TABLE}, marked legacy with
-- the collection: same id, object, status and scan state. A row copied before is skipped, and so is an orphan, whose
-- owner was deleted: no application can adopt it, so the release records its object for deletion.
CREATE FUNCTION ${FILES_COPY_FUNCTION}(collection TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
	source TEXT := 'fabrika_files_' || collection;
	scanned BOOLEAN;
BEGIN
	IF collection !~ '^[a-z_][a-z0-9_]*$' OR to_regclass(source) IS NULL THEN
		RAISE EXCEPTION 'no file collection table %', source;
	END IF;
	SELECT count(*) = 3 INTO scanned FROM information_schema.columns
	WHERE table_schema = current_schema() AND table_name = source AND column_name IN ('object_version', 'scan_attempts', 'scan_after');
	EXECUTE format(
		'INSERT INTO ${FILES_TABLE} (id, kind, status, object_key, size, sha256, content_type, name, created_at, object_version, scan_attempts, scan_after, legacy) '
		|| 'SELECT id, $1, status, object_key, size, sha256, content_type, original_name, created_at, %s, $1 FROM %I '
		|| 'WHERE deleted_at IS NULL AND status <> ''pending'' AND owner_id IS NOT NULL ON CONFLICT (id) DO NOTHING',
		CASE WHEN scanned THEN 'object_version, scan_attempts, scan_after' ELSE 'NULL, 0, NULL' END,
		source
	) USING collection;
END
$$;

-- An application's last adoption migration of a collection: it copies what an older version wrote meanwhile, refuses
-- while a copied file is referenced by no file column, clears the marker of the rest (the sweep may then delete one),
-- records the objects only the old table knew for deletion, and drops the old table.
CREATE FUNCTION ${FILES_RELEASE_FUNCTION}(collection TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
	source TEXT := 'fabrika_files_' || collection;
	reference RECORD;
	referenced TEXT := 'false';
	unreferenced BIGINT;
BEGIN
	PERFORM ${FILES_COPY_FUNCTION}(collection);
	FOR reference IN
		SELECT c.conrelid::regclass::text AS relation, a.attname AS column_name
		FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
		WHERE c.contype = 'f' AND c.confrelid = '${FILES_TABLE}'::regclass AND cardinality(c.conkey) = 1
	LOOP
		referenced := referenced || format(' OR EXISTS (SELECT 1 FROM %s r WHERE r.%I = f.id)', reference.relation, reference.column_name);
	END LOOP;
	EXECUTE format('SELECT count(*) FROM ${FILES_TABLE} f WHERE f.legacy = $1 AND NOT (%s)', referenced) INTO unreferenced USING collection;
	IF unreferenced > 0 THEN
		RAISE EXCEPTION '${FILES_RELEASE_FUNCTION}(%): % files of the collection are referenced by no file column; adopt them in a migration first', collection, unreferenced;
	END IF;
	UPDATE ${FILES_TABLE} SET legacy = NULL WHERE legacy = collection;
	EXECUTE format(
		'INSERT INTO ${FILE_DELETIONS_TABLE} (object_key, recorded_at) SELECT s.object_key, now() FROM %I s '
		|| 'WHERE NOT EXISTS (SELECT 1 FROM ${FILES_TABLE} f WHERE f.object_key = s.object_key) ON CONFLICT (object_key) DO NOTHING',
		source
	);
	EXECUTE format('DROP TABLE %I', source);
END
$$;

-- Every collection table this schema holds now. A held form file moves too: its kind is its collection, and the grace
-- counts from the end of its hold, so the sweep keeps it as long as the hold did.
DO $$
DECLARE
	found RECORD;
BEGIN
	FOR found IN
		SELECT substr(table_name, length('fabrika_files_') + 1) AS name FROM information_schema.tables
		WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name LIKE 'fabrika\\_files\\_%'
	LOOP
		PERFORM ${FILES_COPY_FUNCTION}(found.name);
	END LOOP;
	INSERT INTO ${FILES_TABLE} (id, kind, status, object_key, size, sha256, content_type, name, created_at)
	SELECT f.id, f.collection, 'quarantined', f.object_key, f.size, f.sha256, f.content_type, f.original_name, f.held_until
	FROM ${FORM_FILES_TABLE} f WHERE f.status = 'held'
	ON CONFLICT (id) DO NOTHING;
	DELETE FROM ${FORM_FILES_TABLE} f WHERE status = 'held' AND EXISTS (SELECT 1 FROM ${FILES_TABLE} c WHERE c.id = f.id);
END
$$;
`,
	}),
	Object.freeze({
		name: '0009_job_wakes.sql',
		sql: `-- A job's pending work, one row per due unit: its next scheduled run, a kick, a claim's re-arm, a durable retry. due_at
-- is epoch milliseconds. Only the fenced finish of a run that started at or after a row changes it: consumed when the run is
-- done with it, or moved to a retry, which counts in attempt.
CREATE TABLE ${JOB_WAKES_TABLE} (
	id UUID PRIMARY KEY,
	job TEXT NOT NULL,
	due_at BIGINT NOT NULL,
	reason TEXT NOT NULL CONSTRAINT ${JOB_WAKES_TABLE}_reason CHECK (reason IN ('cron', 'kick', 'claim', 'retry')),
	attempt INTEGER NOT NULL DEFAULT 0,
	dedupe TEXT
);
CREATE INDEX ${JOB_WAKES_TABLE}_due ON ${JOB_WAKES_TABLE} (due_at);
CREATE UNIQUE INDEX ${JOB_WAKES_TABLE}_dedupe ON ${JOB_WAKES_TABLE} (dedupe) WHERE dedupe IS NOT NULL;
`,
	}),
	Object.freeze({
		name: '0010_job_wakes_owned.sql',
		sql: `-- The wakes the run holding the job's lease took when it took the lease: its finish consumes or retries exactly these.
-- A wake written or merged into afterwards is not taken, though due before the run started: the run may not have read its work.
ALTER TABLE ${JOB_WAKES_TABLE} ADD COLUMN owned BOOLEAN NOT NULL DEFAULT false;
`,
	}),
	Object.freeze({
		name: '0011_request_receipts.sql',
		sql: `-- The answer of a mutation whose request carried a key (ADR-0078), for a repeat of that request: the principal's key,
-- the operation and the SHA-256 of its input, and the output's JSON. created_at is epoch milliseconds; each write prunes
-- a batch of receipts past the retention.
CREATE TABLE ${REQUEST_RECEIPTS_TABLE} (
	principal TEXT NOT NULL,
	request_key TEXT NOT NULL,
	operation TEXT NOT NULL,
	identity TEXT NOT NULL,
	output TEXT NOT NULL,
	created_at BIGINT NOT NULL,
	PRIMARY KEY (principal, request_key)
);
CREATE INDEX ${REQUEST_RECEIPTS_TABLE}_created_at ON ${REQUEST_RECEIPTS_TABLE} (created_at);
`,
	}),
	Object.freeze({
		name: '0012_list_cursor_key.sql',
		sql: `-- The key a list's cursor is signed with (list-cursor.ts), so a cursor a client edited is refused: one row, written
-- here once and only read afterwards. Two random UUIDs give it 244 random bits.
CREATE TABLE ${LIST_CURSOR_KEY_TABLE} (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	secret TEXT NOT NULL
);
INSERT INTO ${LIST_CURSOR_KEY_TABLE} (id, secret) VALUES (1, gen_random_uuid()::text || gen_random_uuid()::text);
`,
	}),
	Object.freeze({
		name: '0013_job_schedule.sql',
		sql: `-- Which deploy keeps the cron wakes where no crontab runs (ADR-0080): one row, the highest generation a serving process
-- has seen. A process of that generation reconciles and seeds the wakes; an older one does neither. Compared as bytes.
CREATE TABLE ${JOB_SCHEDULE_TABLE} (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	generation TEXT COLLATE "C" NOT NULL
);
`,
	}),
	Object.freeze({
		name: '0014_job_schedule_declared.sql',
		sql: `-- The cron keys (cron:<job>:<expression>) the stored generation's deploy declares, as a JSON array: a run of any
-- deploy schedules its job's next fire only under a key in it, so an old revision restores no removed job or expression.
ALTER TABLE ${JOB_SCHEDULE_TABLE} ADD COLUMN declared TEXT NOT NULL DEFAULT '[]';
`,
	}),
	Object.freeze({
		name: '0015_push_subscriptions.sql',
		sql: `-- A browser's Web Push subscription (ADR-0088), bound to the principal who recorded it: its endpoint at the push service,
-- its keys, the VAPID public key it was made with, the newest notification the inbox answered for it (cursor), and when
-- the sender may try it again. A row whose gone_at is set is a tombstone: the push service called the endpoint gone,
-- and only the principal and the endpoint stay, so a replacement the page posts later still finds whose it was. Times
-- are epoch milliseconds.
CREATE TABLE ${PUSH_SUBSCRIPTIONS_TABLE} (
	id UUID PRIMARY KEY,
	principal TEXT NOT NULL,
	endpoint TEXT NOT NULL UNIQUE,
	p256dh TEXT,
	auth TEXT,
	vapid_key TEXT,
	cursor TEXT,
	next_attempt_at BIGINT,
	recorded_at BIGINT NOT NULL,
	gone_at BIGINT,
	CONSTRAINT ${PUSH_SUBSCRIPTIONS_TABLE}_tombstone CHECK (
		(gone_at IS NULL AND p256dh IS NOT NULL AND auth IS NOT NULL AND vapid_key IS NOT NULL)
		OR (gone_at IS NOT NULL AND p256dh IS NULL AND auth IS NULL AND vapid_key IS NULL AND next_attempt_at IS NULL)
	)
);
CREATE INDEX ${PUSH_SUBSCRIPTIONS_TABLE}_principal ON ${PUSH_SUBSCRIPTIONS_TABLE} (principal, recorded_at) WHERE gone_at IS NULL;
CREATE INDEX ${PUSH_SUBSCRIPTIONS_TABLE}_gone_at ON ${PUSH_SUBSCRIPTIONS_TABLE} (gone_at) WHERE gone_at IS NOT NULL;
`,
	}),
	Object.freeze({
		name: '0016_notifications.sql',
		sql: `-- A notification for one principal (ADR-0088 §6): its text and the path a click opens, and what the recipient must
-- hold to read it, checked when the inbox answers: an action on an object (its dimension and key), or the action as a
-- global grant (dimension and scope_value null). The id is a UUIDv7, so its order is the order written, which a
-- subscription's cursor counts in. created_at is epoch milliseconds; a row lives seven days.
CREATE TABLE ${NOTIFICATIONS_TABLE} (
	id UUID PRIMARY KEY,
	principal TEXT NOT NULL,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	path TEXT NOT NULL,
	action TEXT NOT NULL,
	dimension TEXT,
	scope_value TEXT,
	created_at BIGINT NOT NULL,
	CONSTRAINT ${NOTIFICATIONS_TABLE}_about CHECK ((dimension IS NULL) = (scope_value IS NULL))
);
CREATE INDEX ${NOTIFICATIONS_TABLE}_principal ON ${NOTIFICATIONS_TABLE} (principal, id);
CREATE INDEX ${NOTIFICATIONS_TABLE}_created_at ON ${NOTIFICATIONS_TABLE} (created_at);
`,
	}),
	Object.freeze({
		name: '0017_notification_reads.sql',
		sql: `-- The notifications the inbox answered for a subscription (ADR-0088 §5), one row each. A notification's id is made
-- before its transaction commits, so one may appear after a newer one was read: a position in the ids cannot say which
-- were read. A subscription's cursor stays where it was, the id its reading starts after.
CREATE TABLE ${NOTIFICATION_READS_TABLE} (
	subscription_id UUID NOT NULL REFERENCES ${PUSH_SUBSCRIPTIONS_TABLE} (id) ON DELETE CASCADE,
	notification_id UUID NOT NULL REFERENCES ${NOTIFICATIONS_TABLE} (id) ON DELETE CASCADE,
	PRIMARY KEY (subscription_id, notification_id)
);
CREATE INDEX ${NOTIFICATION_READS_TABLE}_notification ON ${NOTIFICATION_READS_TABLE} (notification_id);
`,
	}),
	Object.freeze({
		name: '0018_sign_outs.sql',
		sql: `-- A person's request to end the sessions of one of the application's people in the whole installation (ADR-0104 §6): whose
-- (principal_id), who asked, and what IAM decided, confirmed_at or refused, both null until it did. The id is what IAM knows
-- the request by, so a repeat ends nothing again. Times are unix seconds, confirmed_at by IAM's clock; a decided row lives 30 days.
CREATE TABLE ${SIGN_OUTS_TABLE} (
	id TEXT PRIMARY KEY,
	principal_id TEXT NOT NULL,
	requested_by TEXT NOT NULL,
	requested_at BIGINT NOT NULL,
	confirmed_at BIGINT,
	refused TEXT,
	CONSTRAINT ${SIGN_OUTS_TABLE}_outcome CHECK (confirmed_at IS NULL OR refused IS NULL)
);
CREATE INDEX ${SIGN_OUTS_TABLE}_requested_at ON ${SIGN_OUTS_TABLE} (requested_at);
`,
	}),
	Object.freeze({
		name: '0019_live_changes.sql',
		sql: `-- What a transaction changed, for the open pages (ADR-0106): each topic once, written by the triggers of a contract with
-- realtime and deleted once the pages were told. Empty in any other application.
CREATE TABLE ${LIVE_CHANGES_TABLE} (
	tx XID8 NOT NULL,
	topic TEXT COLLATE "C" NOT NULL,
	at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
	PRIMARY KEY (tx, topic)
);
-- Whose access ended is looked for before every change that is told.
CREATE INDEX ${LIVE_CHANGES_TABLE}_ends ON ${LIVE_CHANGES_TABLE} (tx) WHERE substr(topic, 1, 1) = '-';
`,
	}),
	Object.freeze({
		name: '0020_member_changes.sql',
		sql: `-- Where each person's access to the application stands, as IAM last answered it, and which changes the job that declares
-- memberChanges has still to handle (ADR-0111). Written only while a job declares it. changed_at (epoch milliseconds)
-- names one change: it grows with every change of the person, so handling an older one leaves a newer one waiting.
-- source_at is IAM's own time of the change (epoch seconds), null when it named none. handled_at is null while the
-- change waits; initial marks a person recorded as first seen, who waits for nobody.
CREATE TABLE ${MEMBER_STATES_TABLE} (
	principal_id TEXT PRIMARY KEY,
	state TEXT NOT NULL,
	changed_at BIGINT NOT NULL,
	source_at BIGINT,
	initial BOOLEAN NOT NULL,
	handled_at BIGINT,
	CONSTRAINT ${MEMBER_STATES_TABLE}_state CHECK (state IN ('active', 'no_access', 'disabled', 'erased')),
	CONSTRAINT ${MEMBER_STATES_TABLE}_initial CHECK (NOT initial OR handled_at IS NOT NULL)
);
CREATE INDEX ${MEMBER_STATES_TABLE}_waiting ON ${MEMBER_STATES_TABLE} (changed_at, principal_id) WHERE handled_at IS NULL;
-- How far the reading got: one row. since is IAM's clock (epoch seconds) at the start of the last reading that ended,
-- null until the first one did; every other time is this database's, in epoch milliseconds: when the reading was first
-- tried, when everyone was last listed, when such a list was last believed, when IAM last answered a whole reading, when
-- its silence was last reported, and when the job was last kicked.
CREATE TABLE ${MEMBER_CURSOR_TABLE} (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	started_at BIGINT NOT NULL,
	since BIGINT,
	listed_at BIGINT,
	agreed_at BIGINT,
	answered_at BIGINT,
	reported_at BIGINT,
	kicked_at BIGINT
);
`,
	}),
])
