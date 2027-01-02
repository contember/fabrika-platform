// The `fabrika env` command area: an application environment's data as Control serves it (ADR-0069). Every command is
// one `data.*` procedure of `ControlRpcContract`, reached through the client `fabrika control` uses (`connectControl`).

import { RpcError } from '@fabrika/app'
import type { DumpedFile } from '@fabrika/app/dump'
import {
	OPS_MIGRATION_FAILURES,
	OPS_ROW_COUNT_CAP,
	type OpsContentView,
	opsImportDigest,
	type OpsView,
	parseApplicationObjectName,
	parseOpsContentView,
	parseOpsView,
	sha256Hex,
} from '@fabrika/auth-core'
import {
	DATA_OPERATION_RESOLUTIONS,
	type DataBackupDto,
	type DataBackupScheduleDto,
	type DataImportUploadDto,
	type DataOperationDto,
	type DataOriginalsDto,
	type DataOriginalsErasureDto,
	eraseDataOriginalsInputSchema,
	IMPORT_FILES_KEYS_MAX_BYTES,
	ORIGINALS_DIGEST_PATTERN,
	startDataOperationInputSchema,
} from '@fabrika/control-contract'
import { stat } from 'node:fs/promises'
import { z } from 'zod'
import { ApprovalPendingError, connectControl, type ControlClient, directWrite, withoutControlKey } from './control.js'
import { credentialOriginOf } from './credential-origin.js'

const USAGE = `fabrika env — an application environment's data, through the control plane

Usage:
  fabrika env inspect <app> <env> [--content] [--json]
  fabrika env maintenance <app> <env> <open|read-only|closed> [--wait] [--json]
  fabrika env operations <app> <env> [--json]
  fabrika env recover <app> <env> <operationId> <resume|open|rollback> [--wait] [--json]
  fabrika env backups <app> <env> [--json]
  fabrika env backups schedule <app> <env> [on|off] [--wait] [--json]
  fabrika env restore <app> <env> --at=<time> [--wait] [--json]
  fabrika env restore <app> <env> --backup=<id> [--wait] [--json]
  fabrika env relocate-files <app> <env> [--wait] [--json]
  fabrika env move-into-jurisdiction <app> <env> [--wait] [--json]
  fabrika env erase-originals <app> <env> [--confirm=<digest> | --stop] [--wait] [--json]
  fabrika env import <app> <env> <file.sqlite> [--files-from=<env>] [--wait] [--json]

\`inspect\` prints the environment's data view: the object's maintenance mode and generation, the database size and
each table's row count (a count at ${OPS_ROW_COUNT_CAP} reads \`${OPS_ROW_COUNT_CAP}+\`: it is capped), the applied migrations,
the scheduler's alarm, each job's last run, file and webhook counts, and when the application last failed to boot.
It needs \`data.read\`. \`--content\` adds the boot failure's message and stack, which are the application's own text,
and needs \`data.content.read\` granted globally.

\`maintenance\` puts the environment into a mode: \`read-only\` refuses writes, \`closed\` refuses every request, and
\`open\` serves again. It starts a data operation and prints it; \`operations\` follows it. It needs \`data.manage\`.

\`operations\` lists the environment's data operations, newest first, one row each:
<id> <kind> <state> <step> <target mode> <generation> <error code> <created at>.

\`recover\` fences an environment whose operation is stuck in \`closed\` at a fresh generation, then \`resume\`s that
operation from its recorded step, or \`open\`s the environment. A failed operation can only be opened past, or, for a
failed migration whose data holds nothing of it (\`rollbackAndOpen\` in \`--json\`), rolled back: \`rollback\` fences
it in \`inspect\`, deploys the last succeeded commit again as a new run, waits until the failed version is gone and
opens it. It needs \`data.manage\`.

\`backups\` lists the environment's consistent backups, newest first, one row each:
<id> <object> <state> <created at> <size bytes> <parts> <tables> <rehearsal> <rehearsal code> <error code> <expired>
<origin> <rehearsal passed at> <stale>.
A backup counts as \`succeeded\` only once its rehearsal, an import into a scratch object, passed. One taken
within 30 days of the last passed rehearsal, with no failed rehearsal after it, is \`skipped\` and relies on that one;
\`rehearsal passed at\` names when the rehearsal its dump relies on passed, and \`stale\` marks one older than 30
days. One older than 30 days is \`expired\` and never offered for a restore. \`origin\` is \`pre-migration\` for the
backup a migration takes before its deploy, \`rewound\` for the backup a restore takes of its original once rewound,
which holds the rows as they were at the restore's time, and \`-\` for any other, such as a daily backup or the one a
restore takes before it freezes. \`--json\` also lists each table's exact row count (\`tableRows\`). It needs \`data.read\`.
\`fabrika control dump --app=<app> --env=<env> --backup=<id> --out=<file.sqlite>\` downloads one of them as a SQLite
file, which needs the global \`data.dump\`.

\`backups schedule\` prints whether the environment takes a daily backup; \`on\` or \`off\` sets it, which needs
\`data.manage\`. The application keeps serving and writing while a backup is taken. Turning it off stops the daily backup
only: a migration still keeps its own restore point.

\`restore\` brings back the environment's data as it was at \`--at\`, an ISO 8601 time with an offset in the past. It
is a side restore: the serving object is frozen read-only and backed up, the backup is imported into a new clone
object, ordinary traffic is pointed at the clone, which serves the current data from then on, and the original is
rewound to that time and kept in \`inspect\`, serving nothing. The restore then backs the rewound original up: that
backup, \`rewound\` in \`backups\`, holds the rows as they were at that time; \`fabrika control dump --backup\`
downloads it. It starts a data operation and prints it; \`operations\` follows it. It needs \`data.manage\`.

\`restore --backup\` serves one of the environment's recorded backups again, such as the \`rewound\` one a restore to a
time took: the environment is put back to the data that backup holds. It is a side restore too: the serving object is
frozen read-only and backed up, the chosen backup, not that one, is imported into a new clone object, and ordinary traffic
is pointed at the clone. Nothing is rewound: the original is kept in \`inspect\`, serving nothing, with the data as it
was frozen, and the backup taken at the freeze holds it too; what was written since the chosen backup no longer serves.
The backup must be the environment's, succeeded and not expired, and hold the migrations the environment's object
applied: one taken before a migration applied since is refused, and deploying older code does not change that. Jobs
pending in the backup run again, also ones that completed after it and whose effects already happened: reconcile them
first. Stored files that only the left state names are kept for the file retention after the served history removed
them, not as long as that state is kept. Its operation names the backup
(\`restoreBackup\` in \`--json\`). It needs \`data.manage\`, as \`--at\` does, and on a protected environment a key's
waits for a person in the same way.

\`relocate-files\` moves the environment's files bucket to the installation's location hint, on a provider that can:
a new bucket is created there, every object of the old one is copied into it and verified, and the environment is
deployed again bound to the new bucket. The environment is closed, serving no request, from the freeze before the
copy until it opens: through the copy, the verification, the deploy and up to six minutes after it while the old
version drains. The old bucket is kept, sealed so that it serves nothing, until a person deletes it; so is the new
one when the move fails, and a later move needs it deleted first. It starts a data operation and prints it;
\`operations\` follows it, and \`recover\` acts on one that stops. It needs \`data.manage\`.

\`move-into-jurisdiction\` takes an environment whose data lies outside the installation's data jurisdiction into it
(ADR-0113): its files are copied into a new bucket there and verified, and a dump of its database is loaded into a new
object there, which then serves. The environment is read-only from the freeze through the copy, then closed until the
new object serves. A move that fails before that opens the environment where it was. The old database and bucket are
kept outside, serving nothing, until \`erase-originals\` deletes them. It starts only while exceptions in
\`data-jurisdiction.json\` let both lie outside, since a way back needs them. It starts a data operation and prints it;
\`operations\` follows it, and \`recover\` acts on one that stops. It needs \`data.manage\`.

\`erase-originals\` deletes for good what \`move-into-jurisdiction\` left outside: the rows of the old objects, and the old
files bucket with every file in it. Nothing in Fabrika brings them back. Alone it is a dry run that changes nothing: it
prints each object with its rows, the bucket with its files, what stays and serves, and the plan's digest, or why nothing
can be erased now; then the newest erasure. Control answers a plan only while the environment is open and serves from the
moved copy, a backup of that copy succeeded since the move, and the old object still holds the rows the move recorded.
\`--confirm=<digest>\` asks for the erasure of exactly that plan. A person decides it in the console, always with a
passkey, on every environment, protected or not, and a plan that changed meanwhile deletes nothing. Control then deletes in passes and
checks all of it again before each; an interrupted one goes on by itself, and one whose check fails waits and says why.
An old copy that changed, or a file the new bucket lost since the plan, ends it: read the plan and ask again.
\`--stop\` ends a running one before its next step, an object or up to 100 files: what is deleted stays deleted, what is left stays. The dry run
needs \`data.read\`, the other two \`data.manage\`. It prints one row per fact:
object <name> <rows> <tables> <other entries> <bytes> <copied|not-copied|empty> · table <object> <name> <rows> ·
bucket <name> <location> <files> <bytes> <files the new bucket lacks> · missing <one such file> · kept <object> <bucket> <jurisdiction> ·
backup <id> <created at> <rows> · digest <digest> · refused <code> ·
erasure <id> <state> <step> <files deleted> <error code> <waiting code> <created at> <finished at>.

\`import\` replaces the environment's data with the rows of a SQLite file, such as the database a local run of the
application left on disk (ADR-0099). The file is dumped in one read transaction, so it may be open meanwhile; the dump
and its manifest are uploaded to the environment's files bucket through the links Control hands out, which nobody sees,
and the import starts as a side restore: the serving object is frozen read-only and backed up, the dump is imported
into a new clone object with every row's key kept and each table's row count and hash checked, and the clone serves
from then on; the original is kept in \`inspect\`, serving nothing. It is refused on a protected environment, and fails
\`holds_rows\` when the serving object holds rows its migrations did not write: it replaces only an environment nobody
used yet. The file must hold the migrations the environment runs, no more and no fewer. It always waits for a person,
who needs \`data.content.write\` granted globally; the link goes to stdout and the command exits 75 (\`--wait\` follows
it). The upload links work for 10 minutes, and the import starts only once they expired, so nothing replaces the dump
approved. It needs \`data.manage\`.

Only rows are imported unless \`--files-from\` names another environment of the same application: then the object keys
of the stored files the file's rows record (\`fabrika_files\`) are uploaded beside the dump, and before anything is
frozen the import copies each object from that environment's files bucket into this one's. A key that environment's
bucket no longer holds is counted missing, not copied, and \`operations\` names the count. A file without
stored files is refused. It needs \`data.read\` at that environment, and its approver also \`data.content.read\`
granted globally. \`restore\`, \`fabrika control dump --backup\` of its \`rewound\` backup, then \`import\` of that
file into a new environment with \`--files-from\` the restored one copies the environment as it was at a time.

On a protected environment whose \`data\` category waits for a person (ADR-0083), a write by a key or an agent does not
apply: Control stores it as an approval request, the request's \`<id> <state> <url>\` goes to stdout, and the command
exits 75. Hand the person the link. \`--wait\` follows the request to its end instead and succeeds only when it executed.

A release of the control plane that does not offer a command answers that it is not available; retrying does not
change that. An environment the caller may not see answers \`not_found\`, as one that does not exist.

stdout carries data only; progress and follow-up commands go to stderr. \`--json\` prints the result as JSON.

The control origin takes either form:

  --url=<origin>                    FABRIKA_CONTROL_URL

The credential is read from the ENVIRONMENT ONLY and has no flag; one of:

  FABRIKA_CONTROL_KEY               a machine \`px_\` credential for the control app
  FABRIKA_CONTROL_CREDENTIAL_HELPER the helper a \`fabrika control auth device\` grant is stored through:
                                    \`--preset=read --app=<app>\` reads, \`--preset=data --app=<app>\` also writes
`

type Environment = Readonly<Record<string, string | undefined>>

interface EnvArgs {
	readonly positional: readonly string[]
	readonly json: boolean
	readonly content: boolean
	/** Follow a write that waits for a person to its end state. */
	readonly wait: boolean
	readonly url: string | undefined
	/** \`''\` when \`--at\` closes the arguments with no time after it. */
	readonly at: string | undefined
	/** The recorded backup a restore serves again; \`''\` when \`--backup\` closes the arguments. */
	readonly backup: string | undefined
	/** The environment an import copies its stored files from. */
	readonly filesFrom: string | undefined
	/** The digest of the plan an erasure deletes; `''` when `--confirm` closes the arguments. */
	readonly confirm: string | undefined
	/** End the running erasure. */
	readonly stop: boolean
}

const COMMAND_FORMS: Readonly<Record<string, string>> = {
	inspect: '<app> <env> [--content] [--json]',
	maintenance: '<app> <env> <open|read-only|closed> [--wait] [--json]',
	operations: '<app> <env> [--json]',
	recover: '<app> <env> <operationId> <resume|open|rollback> [--wait] [--json]',
	backups: '<app> <env> [--json]',
	'backups schedule': '<app> <env> [on|off] [--wait] [--json]',
	restore: '<app> <env> --at=<time> | --backup=<id> [--wait] [--json]',
	'relocate-files': '<app> <env> [--wait] [--json]',
	'move-into-jurisdiction': '<app> <env> [--wait] [--json]',
	'erase-originals': '<app> <env> [--confirm=<digest> | --stop] [--wait] [--json]',
	import: '<app> <env> <file.sqlite> [--files-from=<env>] [--wait] [--json]',
}

const parseEnvArgs = (argv: readonly string[]): EnvArgs => {
	const positional: string[] = []
	let json = false
	let content = false
	let wait = false
	let url: string | undefined
	let at: string | undefined
	let backup: string | undefined
	let filesFrom: string | undefined
	let confirm: string | undefined
	let stop = false
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? ''
		if (arg === '--json') json = true
		else if (arg === '--content') content = true
		else if (arg === '--wait') wait = true
		else if (arg.startsWith('--url=')) url = arg.slice('--url='.length)
		else if (arg.startsWith('--at=')) at = arg.slice('--at='.length)
		else if (arg === '--at') at = argv[++index] ?? ''
		else if (arg.startsWith('--backup=')) backup = arg.slice('--backup='.length)
		else if (arg === '--backup') backup = argv[++index] ?? ''
		else if (arg.startsWith('--files-from=')) filesFrom = arg.slice('--files-from='.length)
		else if (arg === '--files-from') filesFrom = argv[++index] ?? ''
		else if (arg.startsWith('--confirm=')) confirm = arg.slice('--confirm='.length)
		else if (arg === '--confirm') confirm = argv[++index] ?? ''
		else if (arg === '--stop') stop = true
		else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`)
		else positional.push(arg)
	}
	return { positional, json, content, wait, url, at, backup, filesFrom, confirm, stop }
}

/** The positional words of `command`, exactly `count` of them. */
const words = (command: string, args: EnvArgs, count: number): readonly string[] => {
	if (args.positional.length !== count || args.positional.some((word) => word.trim() === '')) throw usage(command)
	return args.positional
}

const usage = (command: string): Error => new Error(`Usage: fabrika env ${command} ${COMMAND_FORMS[command] ?? ''}`)

const controlClient = (args: EnvArgs, env: Environment): ControlClient => connectControl(args.url, env)

/** Control's own rule for an operation's or a backup's error code (`db/data-operations.ts`, `db/backups.ts`). */
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/

/** An operation's kind or step: a word safe to print, which a newer Control may add to. */
const OPERATION_WORD = /^[a-z][a-z0-9_-]{0,31}$/

/** An operation as the CLI prints it: its kind and step are words, since a newer Control adds to both. */
interface DataOperationLine extends Omit<DataOperationDto, 'kind' | 'step' | 'importRefusal' | 'filesFrom' | 'restoreBackup'> {
	readonly kind: string
	readonly step: string
	readonly importRefusal: NonNullable<DataOperationDto['importRefusal']> | null
	readonly filesFrom: NonNullable<DataOperationDto['filesFrom']> | null
	readonly restoreBackup: string | null
}

/** The known fields of an operation, validated; a field a newer Control adds is dropped, never printed. */
const dataOperationSchema: z.ZodType<DataOperationLine, z.ZodTypeDef, unknown> = z.object({
	id: z.string().uuid(),
	appId: z.string(),
	env: z.string(),
	kind: z.string().regex(OPERATION_WORD),
	step: z.string().regex(OPERATION_WORD),
	targetMode: z.enum(['open', 'read-only', 'closed', 'inspect']),
	generation: z.number().int().nonnegative(),
	state: z.enum(['running', 'succeeded', 'failed']),
	errorCode: z.string().regex(ERROR_CODE).nullable(),
	actor: z.string(),
	createdAt: z.number().int().nonnegative(),
	updatedAt: z.number().int().nonnegative(),
	finishedAt: z.number().int().nonnegative().nullable(),
	recoversOperationId: z.string().uuid().nullable(),
	resolution: z.enum(DATA_OPERATION_RESOLUTIONS).nullable(),
	// Absent from a Control before the migration phase.
	runId: z.string().uuid().nullable().default(null),
	// Absent from a Control before the migrating deploy without a read-only window.
	recordsBookmark: z.boolean().default(false),
	migrationFailure: z.enum(OPS_MIGRATION_FAILURES).nullable().default(null),
	revertRunId: z.string().uuid().nullable().default(null),
	candidateRecovered: z.boolean().default(false),
	// Absent from a Control before the in-place rewind.
	rewound: z.boolean().default(false),
	rewindRefusal: z.string().regex(ERROR_CODE).nullable().default(null),
	// Absent from a Control before the roll back and open recovery.
	rollbackAndOpen: z.boolean().default(false),
	// Absent from a Control before the import.
	importDump: z.object({ dump: z.string().uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/) }).nullable().default(null),
	// Absent from a Control before it recorded an import's refusal.
	importRefusal: z.object({ code: z.string().regex(ERROR_CODE), table: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).nullable() }).nullable().default(
		null,
	),
	// Absent from a Control before the files bucket relocation.
	filesRefusal: z.object({ status: z.number().int().min(400).max(499), code: z.string().regex(/^[A-Za-z]{1,64}$/).nullable() }).nullable()
		.default(null),
	// Absent from a Control before an import copied stored files.
	filesFrom: z.object({
		env: z.string(),
		digest: z.string().regex(/^[0-9a-f]{64}$/),
		count: z.number().int().positive(),
		copied: z.number().int().nonnegative(),
		missing: z.number().int().nonnegative(),
	}).nullable().default(null),
	// Absent from a Control before a restore could serve a recorded backup.
	restoreBackup: z.string().uuid().nullable().default(null),
})

interface Target {
	readonly appId: string
	readonly env: string
}

/** An answer about the environment asked about, and of no other. */
const ofTarget = (answer: Target, target: Target): boolean => answer.appId === target.appId && answer.env === target.env

const parseOperation = (value: unknown, target: Target): DataOperationLine => {
	const parsed = dataOperationSchema.safeParse(value)
	if (!parsed.success || !ofTarget(parsed.data, target)) throw new Error('Control returned an unreadable data operation')
	return parsed.data
}

const dataOperationPageSchema = z.object({ items: z.array(dataOperationSchema), nextCursor: z.string().uuid().nullable() })

const parseOperationPage = (value: unknown, target: Target): { items: DataOperationLine[]; nextCursor: string | null } => {
	const parsed = dataOperationPageSchema.safeParse(value)
	if (!parsed.success || !parsed.data.items.every((operation) => ofTarget(operation, target))) {
		throw new Error('Control returned an unreadable list of data operations')
	}
	return parsed.data
}

/** The known fields of a backup, validated as an operation's are. */
const dataBackupSchema: z.ZodType<DataBackupDto, z.ZodTypeDef, unknown> = z.object({
	id: z.string().uuid(),
	appId: z.string(),
	env: z.string(),
	operationId: z.string().uuid(),
	object: z.string().refine((name) => parseApplicationObjectName(name) !== null),
	dumpId: z.string().uuid(),
	preMigration: z.boolean(),
	state: z.enum(['running', 'succeeded', 'failed']),
	errorCode: z.string().regex(ERROR_CODE).nullable(),
	createdAt: z.number().int().nonnegative(),
	finishedAt: z.number().int().nonnegative().nullable(),
	bookmark: z.string().nullable(),
	sizeBytes: z.number().int().nonnegative().nullable(),
	parts: z.number().int().nonnegative().nullable(),
	tables: z.number().int().nonnegative().nullable(),
	// Absent from a Control before the export of a restore's rewound original.
	rewound: z.boolean().default(false),
	tableRows: z.array(z.object({ name: z.string(), rows: z.number().int().nonnegative() })).nullable().default(null),
	rehearsal: z.enum(['pending', 'passed', 'failed']),
	rehearsalCode: z.string().regex(ERROR_CODE).nullable(),
	// Absent from a Control before a daily backup could skip its rehearsal.
	rehearsalBasis: z.string().uuid().nullable().default(null),
	rehearsalPassedAt: z.number().int().nonnegative().nullable().default(null),
	rehearsalStale: z.boolean().default(false),
	expired: z.boolean(),
})

const dataBackupPageSchema = z.object({ items: z.array(dataBackupSchema), nextCursor: z.string().uuid().nullable() })

const parseBackupPage = (value: unknown, target: Target): { items: DataBackupDto[]; nextCursor: string | null } => {
	const parsed = dataBackupPageSchema.safeParse(value)
	if (!parsed.success || !parsed.data.items.every((backup) => ofTarget(backup, target))) {
		throw new Error('Control returned an unreadable list of backups')
	}
	return parsed.data
}

const dataBackupScheduleSchema: z.ZodType<DataBackupScheduleDto> = z.object({
	appId: z.string(),
	env: z.string(),
	daily: z.boolean(),
	updatedAt: z.number().int().nonnegative().nullable(),
})

const parseSchedule = (value: unknown, target: Target): DataBackupScheduleDto => {
	const parsed = dataBackupScheduleSchema.safeParse(value)
	if (!parsed.success || !ofTarget(parsed.data, target)) throw new Error('Control returned an unreadable backup schedule')
	return parsed.data
}

const MAINTENANCE_MODES = ['open', 'read-only', 'closed'] as const
const SCHEDULE_SWITCHES = ['on', 'off'] as const

const oneOf = <T extends string>(value: string, allowed: readonly T[]): T | undefined => allowed.find((candidate) => candidate === value)

/** Control's timestamps are Unix seconds. */
const isoSeconds = (seconds: number): string => new Date(seconds * 1000).toISOString()

const operationLine = (operation: DataOperationLine): string =>
	[
		operation.id,
		operation.kind,
		operation.state,
		operation.step,
		operation.targetMode,
		String(operation.generation),
		operation.errorCode ?? '-',
		isoSeconds(operation.createdAt),
	].join('\t')

const backupLine = (backup: DataBackupDto): string =>
	[
		backup.id,
		backup.object,
		backup.state,
		isoSeconds(backup.createdAt),
		backup.sizeBytes === null ? '-' : String(backup.sizeBytes),
		backup.parts === null ? '-' : String(backup.parts),
		backup.tables === null ? '-' : String(backup.tables),
		backup.rehearsalBasis === null ? backup.rehearsal : 'skipped',
		backup.rehearsalCode ?? '-',
		backup.errorCode ?? '-',
		backup.expired ? 'expired' : '-',
		backup.preMigration ? 'pre-migration' : backup.rewound ? 'rewound' : '-',
		backup.rehearsalPassedAt === null ? '-' : isoSeconds(backup.rehearsalPassedAt),
		backup.rehearsalStale ? 'stale' : '-',
	].join('\t')

const scheduleLines = (schedule: DataBackupScheduleDto): string =>
	[`daily\t${schedule.daily ? 'on' : 'off'}`, `updatedAt\t${schedule.updatedAt === null ? '-' : isoSeconds(schedule.updatedAt)}`].join('\n')

/** Every control character but tab and line feed: an answer must not drive the operator's terminal. */
export const printable = (text: string): string => text.replace(/[^\P{Cc}\t\n]/gu, '')

const viewLines = (view: OpsView | OpsContentView): string[] => [
	`release\t${view.release}`,
	`mode\t${view.maintenance.mode}`,
	`generation\t${view.maintenance.generation ?? '-'}`,
	`published\t${view.maintenance.published ? 'yes' : 'no'}`,
	`databaseBytes\t${view.database.sizeBytes}`,
	...view.database.tables.map((table) => `table\t${table.name}\t${table.rows >= OPS_ROW_COUNT_CAP ? `${OPS_ROW_COUNT_CAP}+` : table.rows}`),
	...view.migrations.map((migration) => `migration\t${migration.bundle}\t${migration.name}\t${migration.appliedAt}`),
	`alarm\t${view.scheduler.alarm ?? '-'}`,
	...view.jobs.map((job) =>
		`job\t${job.job}\t${job.lastStatus ?? '-'}\t${job.lastStartedAt ?? '-'}\t${job.lastFinishedAt ?? '-'}\t${job.lastDurationMs ?? '-'}`
	),
	...view.files.map((file) => `file\t${file.kind}\t${file.status}\t${file.count}`),
	...view.webhooks.map((webhook) => `webhook\t${webhook.webhook}\t${webhook.state}\t${webhook.count}`),
	`bootFailure\t${view.bootFailure?.at ?? '-'}`,
]

const contentLines = (view: OpsContentView): string[] => {
	const failure = view.bootFailure
	if (failure === null) return viewLines(view)
	return [...viewLines(view), '', failure.message, ...(failure.stack === null ? [] : [failure.stack])]
}

/** Human output and every note pass `printable`; `--json` escapes what JSON must. */
const emit = (args: EnvArgs, result: unknown, render: () => string): void => {
	console.info(args.json ? JSON.stringify(result, null, 2) : printable(render()))
}

const note = (text: string): void => {
	console.warn(printable(text))
}

/** Why a failed operation's import was refused; a refusal a later attempt got past is no reason. */
const importRefusalNote = (operation: DataOperationLine): string | null => {
	if (operation.state !== 'failed' || operation.importRefusal === null) return null
	const { code, table } = operation.importRefusal
	return `the import was refused: ${code}${table === null ? '' : ` (table ${table})`}`
}

/** The stored files an import's copy did not find in the source environment's bucket; none is no note. */
const missingFilesNote = (operation: DataOperationLine): string | null => {
	const copy = operation.filesFrom
	if (copy === null || copy.missing === 0) return null
	return `${copy.missing} of ${copy.count} stored files were missing from ${copy.env}'s files bucket and were not copied`
}

/** An operation is an answer whatever its state; stderr names what follows it. */
const emitOperation = (args: EnvArgs, operation: DataOperationLine): void => {
	const coordinates = `${operation.appId} ${operation.env}`
	if (operation.state === 'running') note(`follow it: fabrika env operations ${coordinates}`)
	if (operation.filesRefusal !== null) {
		const { status, code } = operation.filesRefusal
		note(`the storage refused a files request for good: HTTP ${status}${code === null ? '' : ` ${code}`}`)
	}
	const refused = importRefusalNote(operation)
	if (refused !== null) note(refused)
	const missing = missingFilesNote(operation)
	if (missing !== null) note(missing)
	if (operation.restoreBackup !== null) {
		note(operation.state === 'succeeded' ? `it serves backup ${operation.restoreBackup} again` : `requested backup ${operation.restoreBackup}`)
	}
	if (operation.state === 'failed') note(`open the environment past it: fabrika env recover ${coordinates} ${operation.id} open`)
	emit(args, operation, () => operationLine(operation))
}

const runInspect = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = ''] = words('inspect', args, 2)
	const client = controlClient(args, env)
	if (args.content) {
		const view = parseOpsContentView(await client.data.content({ appId, env: environment }))
		if (view === null) throw new Error('Control returned an unreadable data view')
		emit(args, view, () => contentLines(view).join('\n'))
		return
	}
	const view = parseOpsView(await client.data.view({ appId, env: environment }))
	if (view === null) throw new Error('Control returned an unreadable data view')
	emit(args, view, () => viewLines(view).join('\n'))
}

const runMaintenance = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = '', requested = ''] = words('maintenance', args, 3)
	const mode = oneOf(requested, MAINTENANCE_MODES)
	if (mode === undefined) throw new Error(`The mode is one of ${MAINTENANCE_MODES.join(', ')}, not "${requested}"`)
	const client = controlClient(args, env)
	const result = await directWrite(client, args, () => client.data.start({ appId, env: environment, kind: 'maintenance', mode }))
	if (result === null) return
	emitOperation(args, parseOperation(result, { appId, env: environment }))
}

const runOperations = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = ''] = words('operations', args, 2)
	const page = parseOperationPage(await controlClient(args, env).data.operations.list({ appId, env: environment }), { appId, env: environment })
	if (page.nextCursor !== null) note(`showing the newest ${page.items.length} operations; older ones exist`)
	if (!args.json && page.items.length === 0) {
		note(`${appId} ${environment} has no data operations`)
		return
	}
	for (const operation of page.items) {
		const refused = importRefusalNote(operation)
		if (refused !== null) note(`${operation.id}: ${refused}`)
		const missing = missingFilesNote(operation)
		if (missing !== null) note(`${operation.id}: ${missing}`)
	}
	emit(args, page, () => page.items.map(operationLine).join('\n'))
}

const runRecover = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = '', operationId = '', requested = ''] = words('recover', args, 4)
	const resolution = oneOf(requested, DATA_OPERATION_RESOLUTIONS)
	if (resolution === undefined) throw new Error(`The resolution is resume, open or rollback, not "${requested}"`)
	const client = controlClient(args, env)
	const result = await directWrite(client, args, () => client.data.recover({ appId, env: environment, operationId, resolution }))
	if (result === null) return
	emitOperation(args, parseOperation(result, { appId, env: environment }))
}

const runBackups = async (args: EnvArgs, env: Environment): Promise<void> => {
	if (args.positional[0] === 'schedule' && args.positional.length > 2) {
		await runBackupSchedule(args, env)
		return
	}
	const [appId = '', environment = ''] = words('backups', args, 2)
	const page = parseBackupPage(await controlClient(args, env).data.backups.list({ appId, env: environment }), { appId, env: environment })
	if (page.nextCursor !== null) note(`showing the newest ${page.items.length} backups; older ones exist`)
	if (!args.json && page.items.length === 0) {
		note(`${appId} ${environment} has no backups`)
		return
	}
	emit(args, page, () => page.items.map(backupLine).join('\n'))
}

const runBackupSchedule = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [, appId = '', environment = '', requested] = args.positional
	if (args.positional.length > 4 || appId.trim() === '' || environment.trim() === '') throw usage('backups schedule')
	const client = controlClient(args, env)
	const target = { appId, env: environment }
	if (requested === undefined) {
		const schedule = parseSchedule(await client.data.backups.schedule(target), target)
		emit(args, schedule, () => scheduleLines(schedule))
		return
	}
	const daily = oneOf(requested, SCHEDULE_SWITCHES)
	if (daily === undefined) throw new Error(`The schedule is on or off, not "${requested}"`)
	const result = await directWrite(client, args, () => client.data.backups.setSchedule({ ...target, daily: daily === 'on' }))
	if (result === null) return
	const schedule = parseSchedule(result, target)
	if (!schedule.daily) note('a migration still keeps its own restore point')
	emit(args, schedule, () => scheduleLines(schedule))
}

const runRestore = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = ''] = words('restore', args, 2)
	if (args.at !== undefined && args.backup !== undefined) throw new Error('--at and --backup exclude each other: name a time or a backup')
	if (args.backup !== undefined) {
		await runRestoreBackup(args, env, { appId, env: environment }, args.backup)
		return
	}
	if (args.at === undefined || args.at === '') throw usage('restore')
	// The contract's own rule for `at`, checked before anything is sent; whether it lies in the past is Control's to decide.
	const input = startDataOperationInputSchema.safeParse({ appId, env: environment, kind: 'restore', at: args.at })
	if (!input.success) throw new Error(`The time is ISO 8601 with an offset, such as 2026-10-24T12:00:00.000Z, not "${args.at}"`)
	const client = controlClient(args, env)
	const result = await directWrite(client, args, () => client.data.start(input.data))
	if (result === null) return
	emitOperation(args, parseOperation(result, { appId, env: environment }))
}

/** One issue of a validation refusal, as Control's RPC answers it; the rest of it is not read. */
const validationIssues = z.array(z.object({ code: z.string(), message: z.string() }))

/** An older Control's strict start schema refuses \`backup\` as an unknown key of a restore. */
const refusesBackup = (error: unknown): boolean => {
	if (!(error instanceof RpcError) || error.httpStatus !== 400) return false
	const issues = validationIssues.safeParse(error.issues)
	return issues.success && issues.data.some((issue) => issue.code === 'unrecognized_keys' && issue.message.includes("'backup'"))
}

const runRestoreBackup = async (args: EnvArgs, env: Environment, target: Target, backup: string): Promise<void> => {
	if (backup === '') throw usage('restore')
	const input = startDataOperationInputSchema.safeParse({ ...target, kind: 'restore', backup })
	// The value is not echoed: a mistyped flag may hold anything, a secret pasted into the wrong place included.
	if (!input.success) throw new Error('--backup takes a backup id, a UUID as `fabrika env backups` lists it')
	const client = controlClient(args, env)
	let result: unknown
	try {
		result = await directWrite(client, args, () => client.data.start(input.data))
	} catch (error) {
		if (refusesBackup(error)) {
			throw new Error('this release of the control plane does not offer --backup: it restores only to a time (--at); retrying will not change that')
		}
		throw error
	}
	if (result === null) return
	emitOperation(args, parseOperation(result, target))
}

const runRelocation = (command: string, kind: 'relocate' | 'move') => async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = ''] = words(command, args, 2)
	const client = controlClient(args, env)
	const result = await directWrite(client, args, () => client.data.start({ appId, env: environment, kind }))
	if (result === null) return
	emitOperation(args, parseOperation(result, { appId, env: environment }))
}

const erasureSchema: z.ZodType<DataOriginalsErasureDto, z.ZodTypeDef, unknown> = z.object({
	id: z.string().uuid(),
	moveId: z.string().uuid(),
	digest: z.string().regex(ORIGINALS_DIGEST_PATTERN),
	state: z.enum(['running', 'succeeded', 'failed']),
	step: z.enum(['objects', 'bucket']),
	errorCode: z.string().regex(ERROR_CODE).nullable(),
	waitingCode: z.string().regex(ERROR_CODE).nullable(),
	filesDeleted: z.number().int().nonnegative(),
	actor: z.string(),
	createdAt: z.number().int().nonnegative(),
	updatedAt: z.number().int().nonnegative(),
	finishedAt: z.number().int().nonnegative().nullable(),
})

const originalsSchema: z.ZodType<DataOriginalsDto, z.ZodTypeDef, unknown> = z.object({
	appId: z.string(),
	env: z.string(),
	plan: z.object({
		digest: z.string().regex(ORIGINALS_DIGEST_PATTERN),
		moveId: z.string().uuid(),
		jurisdiction: z.string(),
		objects: z.array(z.object({
			name: z.string(),
			copied: z.boolean(),
			empty: z.boolean(),
			sizeBytes: z.number().int().nonnegative(),
			rows: z.number().int().nonnegative(),
			tables: z.array(z.object({ name: z.string(), rows: z.number().int().nonnegative() })),
			entries: z.number().int().nonnegative(),
		})),
		bucket: z.object({
			name: z.string(),
			location: z.string(),
			files: z.number().int().nonnegative(),
			bytes: z.number().int().nonnegative(),
			missing: z.number().int().nonnegative(),
			missingKeys: z.array(z.string()),
		}).nullable(),
		serving: z.object({
			object: z.string(),
			bucket: z.string(),
			backupId: z.string().uuid(),
			backupAt: z.number().int().nonnegative(),
			rows: z.number().int().nonnegative().nullable(),
		}),
	}).nullable(),
	refusal: z.object({ code: z.string().regex(ERROR_CODE), message: z.string() }).nullable(),
	erasure: erasureSchema.nullable(),
})

const erasureLine = (erasure: DataOriginalsErasureDto): string =>
	[
		'erasure',
		erasure.id,
		erasure.state,
		erasure.step,
		String(erasure.filesDeleted),
		erasure.errorCode ?? '-',
		erasure.waitingCode ?? '-',
		isoSeconds(erasure.createdAt),
		erasure.finishedAt === null ? '-' : isoSeconds(erasure.finishedAt),
	].join('\t')

/** A name the application chose, on one field of one line. */
const field = (text: string): string => text.replace(/[\p{C}\u2028\u2029]+/gu, ' ')

const originalsLines = ({ plan, refusal, erasure }: DataOriginalsDto): string =>
	[
		...(plan === null ? [] : [
			...plan.objects.flatMap(({ name, rows, tables, entries, sizeBytes, copied, empty }) => [
				`object\t${name}\t${rows}\t${tables.length}\t${entries}\t${sizeBytes}\t${empty ? 'empty' : copied ? 'copied' : 'not-copied'}`,
				...tables.map((table) => `table\t${name}\t${field(table.name)}\t${table.rows}`),
			]),
			...(plan.bucket === null
				? []
				: [
					`bucket\t${plan.bucket.name}\t${plan.bucket.location}\t${plan.bucket.files}\t${plan.bucket.bytes}\t${plan.bucket.missing}`,
					...plan.bucket.missingKeys.map((key) => `missing\t${field(key)}`),
				]),
			`kept\t${plan.serving.object}\t${plan.serving.bucket}\t${plan.jurisdiction}`,
			`backup\t${plan.serving.backupId}\t${isoSeconds(plan.serving.backupAt)}\t${plan.serving.rows ?? '-'}`,
			`digest\t${plan.digest}`,
		]),
		...(refusal === null ? [] : [`refused\t${refusal.code}`]),
		...(erasure === null ? [] : [erasureLine(erasure)]),
	].join('\n')

const emitErasure = (args: EnvArgs, erasure: DataOriginalsErasureDto, target: Target): void => {
	if (erasure.state === 'running') note(`follow it: fabrika env erase-originals ${target.appId} ${target.env}`)
	emit(args, erasure, () => erasureLine(erasure))
}

const parseErasure = (value: unknown): DataOriginalsErasureDto => {
	const parsed = erasureSchema.safeParse(value)
	if (!parsed.success) throw new Error('Control returned an unreadable erasure')
	return parsed.data
}

const runEraseOriginals = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = ''] = words('erase-originals', args, 2)
	const target = { appId, env: environment }
	if (args.stop && args.confirm !== undefined) throw new Error('--stop and --confirm exclude each other')
	if (args.wait && args.confirm === undefined) throw new Error('--wait applies to a write only')
	if (args.stop) {
		emitErasure(args, parseErasure(await controlClient(args, env).data.originals.stop(target)), target)
		return
	}
	if (args.confirm !== undefined) {
		const input = eraseDataOriginalsInputSchema.safeParse({ ...target, digest: args.confirm })
		if (!input.success) throw new Error("--confirm takes the plan's digest as the dry run prints it")
		const client = controlClient(args, env)
		await directWrite(client, args, () => client.data.originals.erase(input.data))
		// Only `--wait` gets here, once a person approved it: Control then deletes in passes of its own.
		note(`follow it: fabrika env erase-originals ${appId} ${environment}`)
		return
	}
	const parsed = originalsSchema.safeParse(await controlClient(args, env).data.originals.plan(target))
	if (!parsed.success || !ofTarget(parsed.data, target)) throw new Error('Control returned an unreadable plan of an erasure')
	const { plan, refusal } = parsed.data
	if (refusal !== null) note(refusal.message)
	if (plan !== null) {
		const uncopied = plan.objects.filter(({ copied, empty }) => !copied && !empty).map(({ name }) => name)
		if (uncopied.length > 0) note(`the move did not copy ${uncopied.join(', ')}: Fabrika knows of no other copy of its rows`)
		if (plan.bucket !== null && plan.bucket.missing > 0) {
			note(`${plan.bucket.missing} files of the old bucket are not in the new one: this would delete their last copy`)
		}
		note(`nothing was deleted; to delete this for good: fabrika env erase-originals ${appId} ${environment} --confirm=${plan.digest}`)
	}
	emit(args, parsed.data, () => originalsLines(parsed.data))
}

/** A link a dump is uploaded to: https, or http to a loopback host (a local stack). */
const uploadUrl = z.string().refine((raw) => {
	try {
		return credentialOriginOf(new URL(raw).origin) !== null
	} catch {
		return false
	}
})

const dataImportUploadSchema: z.ZodType<DataImportUploadDto, z.ZodTypeDef, unknown> = z.object({
	dump: z.string().uuid(),
	dataUrl: uploadUrl,
	manifestUrl: uploadUrl,
	// Absent from a Control that copies no stored files.
	filesUrl: uploadUrl.optional(),
	expiresAt: z.number().int().nonnegative(),
	contractDigest: z.string().min(1),
})

/**
 * \`PUT\` one object to a presigned link. The link is a credential and the whole of it: no message names it, and a
 * transport error, whose own message may quote it, is reported as the fact only.
 */
const putUpload = async (what: string, url: string, body: Uint8Array<ArrayBuffer> | string): Promise<void> => {
	let response: Response
	try {
		response = await fetch(url, { method: 'PUT', body, redirect: 'manual' })
	} catch {
		throw new Error(`the upload of the dump's ${what} got no answer`)
	}
	await response.body?.cancel().catch(() => {})
	if (response.status !== 200) throw new Error(`the upload of the dump's ${what} answered ${response.status}`)
}

/**
 * The keys file of the stored files `file` records (`keys`, distinct and ascending), one object key per line, as Control
 * reads it; refused when the file records none, or a key the file cannot carry. The byte bound bounds the count too.
 */
const keysFile = (file: string, keys: readonly string[] | null): string => {
	if (keys === null) throw new Error(`${file} has no stored files table (fabrika_files): --files-from has nothing to copy`)
	if (keys.length === 0) throw new Error(`${file} records no stored files: --files-from has nothing to copy`)
	if (keys.some((key) => key === '' || /[\r\n]/.test(key))) throw new Error(`${file} records a stored file whose key is empty or holds a line break`)
	const text = keys.join('\n')
	if (new TextEncoder().encode(text).byteLength > IMPORT_FILES_KEYS_MAX_BYTES) {
		throw new Error(`${file} records more stored files than one import copies: their keys exceed ${IMPORT_FILES_KEYS_MAX_BYTES} bytes`)
	}
	return text
}

/** The file's dump, and with `--files-from` the keys file of the stored files its rows record, both read as one snapshot. */
const dumpWithKeys = async (file: string, contractDigest: string, copiesFiles: boolean): Promise<{ dumped: DumpedFile; keys: string | null }> => {
	const dump = await import('@fabrika/app/dump')
	if (!copiesFiles) return { dumped: await dump.dumpSqliteFile(file, contractDigest), keys: null }
	const read = await dump.dumpSqliteFileWithStoredFiles(file, contractDigest)
	return { dumped: read.dumped, keys: keysFile(file, read.storedFileKeys) }
}

const runImport = async (args: EnvArgs, env: Environment): Promise<void> => {
	const [appId = '', environment = '', file = ''] = words('import', args, 3)
	const target = { appId, env: environment }
	const source = args.filesFrom
	if (source !== undefined && source.trim() === '') throw usage('import')
	if (source === environment) throw new Error('--files-from names another environment than the one importing')
	// Checked before Control mints the links, which a missing file would waste.
	const found = await stat(file).catch(() => null)
	if (found === null || !found.isFile()) throw new Error(`${file} is not a file`)
	// Refused before Control mints links too; the keys uploaded are the dump's own snapshot of them.
	if (source !== undefined) keysFile(file, (await import('@fabrika/app/dump')).storedFileKeys(file))
	const client = controlClient(args, env)
	const parsed = dataImportUploadSchema.safeParse(await client.data.imports.upload(target))
	if (!parsed.success) throw new Error('Control returned unreadable upload links')
	const upload = parsed.data
	const filesUrl = upload.filesUrl
	if (source !== undefined && filesUrl === undefined) {
		throw new Error('this release of the control plane copies no stored files: --files-from is not available')
	}
	const { dumped, keys } = await dumpWithKeys(file, upload.contractDigest, source !== undefined)
	// The file's dump is named \`import\` already; the id is Control's, which its links and its approval name.
	const manifest = { ...dumped.manifest, dump: upload.dump }
	if (Date.now() >= upload.expiresAt) throw new Error('the upload links expired while the file was dumped; run again')
	await putUpload('data', upload.dataUrl, dumped.data)
	await putUpload('manifest', upload.manifestUrl, JSON.stringify(manifest))
	let filesFrom: { env: string; digest: string; count: number } | undefined
	if (keys !== null && source !== undefined && filesUrl !== undefined) {
		await putUpload('stored-file keys', filesUrl, keys)
		filesFrom = { env: source, digest: sha256Hex(keys), count: keys.split('\n').length }
	}
	const digest = opsImportDigest(manifest)
	const rows = manifest.tables.reduce((sum, table) => sum + table.rows, 0)
	note(`uploaded ${manifest.tables.length} tables, ${rows} rows, as dump ${upload.dump}; its digest is ${digest}`)
	if (filesFrom !== undefined) note(`the import copies ${filesFrom.count} stored files from ${filesFrom.env} first`)
	note(`the import starts once the upload links expire, at ${new Date(upload.expiresAt).toISOString()}`)
	const input = { ...target, kind: 'import' as const, dump: upload.dump, digest, ...(filesFrom === undefined ? {} : { filesFrom }) }
	const result = await directWrite(client, args, () => client.data.start(input))
	if (result === null) return
	emitOperation(args, parseOperation(result, target))
}

const commandRun = (command: string): ((args: EnvArgs, env: Environment) => Promise<void>) | undefined => {
	switch (command) {
		case 'inspect':
			return runInspect
		case 'maintenance':
			return runMaintenance
		case 'operations':
			return runOperations
		case 'recover':
			return runRecover
		case 'backups':
			return runBackups
		case 'restore':
			return runRestore
		case 'relocate-files':
			return runRelocation(command, 'relocate')
		case 'move-into-jurisdiction':
			return runRelocation(command, 'move')
		case 'erase-originals':
			return runEraseOriginals
		case 'import':
			return runImport
		default:
			return undefined
	}
}

const diagnostic = (command: string, error: unknown): string => {
	if (!(error instanceof RpcError)) return error instanceof Error ? error.message : String(error)
	// Not offered by this release: a definite answer, unlike an outage, so nothing suggests trying again.
	if (error.httpStatus === 501) return `\`env ${command}\` is not available in this release of the control plane; retrying will not change that`
	// A refusal is an answer, not a transport fault: its type tells "Control said no" from "Control was unreachable".
	return `${error.type}: ${error.message}`
}

export const runEnvCli = async (command: string | undefined, argv: readonly string[], env: Environment = process.env): Promise<void> => {
	if (command === undefined) {
		console.info(USAGE)
		return
	}
	try {
		const run = commandRun(command)
		if (run === undefined) throw new Error(`Unknown env command: ${command}\n\n${USAGE}`)
		const args = parseEnvArgs(argv)
		if (args.content && command !== 'inspect') throw new Error('--content applies to `env inspect` only')
		if (args.at !== undefined && command !== 'restore') throw new Error('--at applies to `env restore` only')
		if (args.backup !== undefined && command !== 'restore') throw new Error('--backup applies to `env restore` only')
		if (args.filesFrom !== undefined && command !== 'import') throw new Error('--files-from applies to `env import` only')
		if ((args.confirm !== undefined || args.stop) && command !== 'erase-originals') {
			throw new Error('--confirm and --stop apply to `env erase-originals` only')
		}
		if (args.wait && (command === 'inspect' || command === 'operations')) throw new Error('--wait applies to a write only')
		await run(args, env)
	} catch (error) {
		if (error instanceof ApprovalPendingError) throw new ApprovalPendingError(printable(error.message))
		throw new Error(printable(withoutControlKey(diagnostic(command, error), env)))
	}
}

export { USAGE as ENV_USAGE }
