// The application's database provisioned by the platform's own deployer (Cloudflare over Hyperdrive): the role family,
// the environment marker and the application's SQL migrations, read as data from a build bundle. No checkout code runs
// here and the provisioning URL never leaves this process. Nothing here logs; no error holds a URL or a password.

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { applicationMigrationLockKey, definePostgresApplicationMigrations, environmentDatabaseRoles } from './application-postgres-migrations'
import {
	type ApplicationDatabaseRoles,
	carriesPoolerRecord,
	environmentMarker,
	inspectSchemaAndRoles,
	isPreparedSlot,
	postgresRoleUrl,
	retirePostgresStandby,
	type StandbyRetirement,
	withActiveRuntime,
} from './application-postgres-roles'
import type { LiveTriggersStep } from './live-triggers'
import { loginSuffix } from './managed-postgres'
import { PostgresMigrationError } from './postgres-migration-error'
import type { PostgresMigration } from './postgres-migrations'
import { PostgresDatabase } from './sql-postgres'

/** Whose schema it is: rendered `<installation>/<app>@<environment>` as the schema's comment (`environmentMarker`). */
export interface ApplicationDatabaseEnvironment {
	readonly installation?: string
	readonly app: string
	readonly environment: string
}

/** What a connection pooler needs to reach the database as the runtime role. A credential: never log it. */
export interface ApplicationRuntimeCredential {
	readonly host: string
	readonly port: number
	readonly database: string
	readonly user: string
	readonly password: string
}

export interface ProvisionApplicationDatabaseInput {
	/**
	 * The operator's provisioning credential: a superuser's or a CREATEROLE role's connection URL. Its `sslmode` must be
	 * `require`, `verify-ca` or `verify-full` unless its host is loopback (`provisioningTls`).
	 */
	readonly provisioningUrl: string
	/** The secret that holds `provisioningUrl`, named in the refusals; never its value. */
	readonly provisioningSecret: string
	readonly appId: string
	readonly environment: ApplicationDatabaseEnvironment
	/**
	 * The environment's stable name its roles are named after (`environmentDatabaseRoles`): stable for the environment's
	 * life and distinct between the environments of the application that may share a cluster. The Cloudflare deployer
	 * passes `<name prefix><env>`, the name every other resource of the environment carries.
	 */
	readonly roleScope: string
	/** The environment has never been provisioned: an existing schema without its marker is refused, not adopted. */
	readonly firstProvisioning: boolean
	/**
	 * The bundle's copy of the application's `db/migrations/`: `*.sql` regular files, read without following a link.
	 * An absent directory reads as no files, which the plan refuses: an application on Postgres has at least one.
	 */
	readonly migrationsDirectory: string
	/** The framework's own tables (`fabrika_*`), applied as their own bundle first, as `fabrika db migrate` does. */
	readonly framework?: { readonly bundle: string; readonly migrations: readonly PostgresMigration[] }
	/** The live triggers of the approved contract, installed after the last migration (ADR-0106). */
	readonly liveTriggers?: LiveTriggersStep
	/**
	 * `reset`: nothing reaches the database through the pooler yet (no Hyperdrive config), so the first runtime slot gets
	 * its derived password. `keep`: a pooler holds one slot's password, which is changed on no slot that may log in; the
	 * provisioning chooses the slot to hand the pooler (`ProvisionedApplicationDatabase`).
	 */
	readonly runtimePassword: 'reset' | 'keep'
	/**
	 * With `keep`: the runtime slot the pooler's configuration names as its user, read from the pooler itself. The
	 * provisioning then never takes that slot for the free one: disabled, it refuses the deploy; otherwise it keeps its
	 * login. Absent when the pooler does not say, which leaves the records in the database (`chooseRuntimeSlot`).
	 */
	readonly pooledRole?: string
	readonly advisoryLockTimeoutMs?: number
	/** How long the pooler holds a slot before the other may be retired (`RETIRE_STANDBY_AFTER_MS`); tests shorten it. */
	readonly retireAfterMs?: number
	/**
	 * Called the moment this provisioning retires a slot an earlier rotation left, before its migrations: the caller's run
	 * log keeps the retirement even when a migration then fails and no result comes back.
	 */
	readonly onRetired?: (role: string) => void
	/** Aborted, the provisioning throws its reason before it changes a role and before each migration file (`PostgresMigrateOptions.signal`). */
	readonly signal?: AbortSignal
}

/**
 * Why a `keep` provisioning wrote nothing: no runtime slot that may log in does so with the password the current
 * provisioning credential derives, and the provisioning cannot move the pooler to the other slot without risk.
 *
 * - `password-changed`: the migration role still logs in with its derived password, so the credential is the one the
 *   last deploy used, and the live slot's password was changed in the database (a role may always change its own).
 * - `login-disabled`: the runtime slots exist and neither may log in, or the slot the pooler holds, by its own
 *   configuration (`pooledRole`) or by the record of its move, may not (`roles` names it): someone set it `NOLOGIN`, as
 *   cutting an environment off its data does.
 * - `rotation-unfinished`: the migration role logs in with the current credential, and so would the slot a rotation to it
 *   prepared (`unfinished`), but that slot was disabled or given another password before the pooler moved to it. The slot
 *   the pooler holds logs in with the credential before the rotation, so nothing says its password changed.
 * - `rotation-interrupted`: both slots may log in and neither with the current credential, and no record says that the
 *   pooler moved: a rotation that did not finish was followed by another credential.
 * - `retirement-pending`: both slots may log in and neither with the current credential, the record of the earlier
 *   rotation names the slot the pooler holds (`pending.active`), and the slot it left (`pending.standby`) may not be
 *   retired yet (`pending.wait`). Once it is (a deploy after `retireAt`, or by hand), the new credential rotates.
 */
export type RuntimeSlotRefusal = 'password-changed' | 'login-disabled' | 'rotation-unfinished' | 'rotation-interrupted' | 'retirement-pending'

/** The slot a rotation prepared, which no longer logs in as that rotation left it (`rotation-unfinished`). */
export interface UnfinishedRotation {
	readonly prepared: string
	/** It may log in, but not with the password the current credential derives; false when it was set `NOLOGIN`. */
	readonly logsIn: boolean
}

/** Why a second rotation waits for the first one's retirement (`retirement-pending`). */
export interface PendingRetirement {
	/** The slot the pooler holds, by the record the earlier rotation's deploy wrote on it. */
	readonly active: string
	/** The slot the earlier rotation left, which still logs in with the credential before it. */
	readonly standby: string
	readonly wait: Extract<StandbyRetirement, { state: 'waiting' }>
}

export type ProvisionedApplicationDatabase =
	| {
		readonly state: 'provisioned'
		/** `app_<id>`, which the runtime role's `search_path` names. */
		readonly schema: string
		/** `bundle/name` of every migration this run applied, in order. */
		readonly applied: readonly string[]
		/** The chosen runtime slot by its role's name, as SQL and `pg_roles` know it. `runtime.user` is what a client logs in as. */
		readonly runtimeRole: string
		/** The chosen runtime slot's derived credential: the one to hand the pooler. It logs in now. */
		readonly runtime: ApplicationRuntimeCredential
		/**
		 * The provisioning credential changed since the pooler's slot was written: `runtime` is the other slot, set to the
		 * new credential's derived password, while the slot the pooler holds keeps logging in until a later deploy's
		 * `retireApplicationStandby`.
		 */
		readonly rotated: boolean
		/**
		 * The slot an earlier rotation left, retired by this provisioning before its migrations because the record of that
		 * rotation qualified (`retireApplicationStandby`'s conditions); null when none was. `onRetired` heard of it already.
		 */
		readonly retired: string | null
	}
	| {
		readonly state: 'refused'
		readonly reason: RuntimeSlotRefusal
		/** The runtime slots the refusal is about. Nothing was applied or changed. */
		readonly roles: readonly string[]
		/** For `retirement-pending`: which slot the pooler holds and what the retirement of the other waits on. */
		readonly pending?: PendingRetirement
		/** For `rotation-unfinished`. */
		readonly unfinished?: UnfinishedRotation
	}

/** Largest migration file read from a bundle. The bundle comes from an untrusted build; a migration is far smaller. */
const MAX_MIGRATION_BYTES = 4 * 1024 * 1024
const INVALID_PASSWORD = '28P01'

/** The `sslmode`s that make a client use TLS or fail: Bun.SQL's names, which are libpq's. */
export type ProvisioningSslMode = 'require' | 'verify-ca' | 'verify-full'
const TLS_MODES: ReadonlySet<string> = new Set<ProvisioningSslMode>(['require', 'verify-ca', 'verify-full'])
const PLAIN_MODES: ReadonlySet<string> = new Set(['disable', 'allow', 'prefer'])
const isTlsMode = (mode: string): mode is ProvisioningSslMode => TLS_MODES.has(mode)

/** A loopback host: the test and local stacks, which no one between the deployer and the database can read. */
export const isLoopbackHost = (hostname: string): boolean =>
	hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)

/**
 * The TLS a provisioning connection uses, from the URL's `sslmode`; `null` leaves a loopback URL to its own parameters.
 * The provisioning credential crosses the network to a database Hyperdrive also reaches, so on any other host the URL must
 * say `sslmode=require`, `verify-ca` or `verify-full`: an absent one, `disable`, `allow` or `prefer` is refused (the last
 * two fall back to plain text against a server that offers no TLS, or an attacker in the path that strips it). The mode
 * is then passed to Bun.SQL as its `tls` option, which overrides whatever else the URL says (`ssl=…`); the URL's
 * `sslrootcert`, which `verify-ca` and `verify-full` read the CA from, still applies. The refusal names `secret`, never
 * the URL.
 */
export function provisioningTls(provisioningUrl: string, secret: string): ProvisioningSslMode | null {
	let url: URL
	try {
		url = new URL(provisioningUrl)
	} catch {
		throw new PostgresMigrationError(`the provisioning credential in \`${secret}\` is not a connection URL`)
	}
	const modes = url.searchParams.getAll('sslmode').map((mode) => mode.toLowerCase())
	if (modes.length > 1) throw new PostgresMigrationError(`the provisioning URL in \`${secret}\` names \`sslmode\` more than once`)
	const [mode] = modes
	if (mode !== undefined && isTlsMode(mode)) return mode
	if (isLoopbackHost(url.hostname)) return null
	throw new PostgresMigrationError(
		`the provisioning URL in \`${secret}\` ${
			mode === undefined ? 'names no `sslmode`' : PLAIN_MODES.has(mode) ? `has \`sslmode=${mode}\`` : 'has an `sslmode` Postgres does not know'
		}, so the provisioning credential could cross the network unencrypted: set \`sslmode=require\`, \`verify-ca\` or \`verify-full\` in it (with \`sslrootcert\` for the last two)`,
	)
}

/**
 * Opens every connection of a provisioning: the provisioning role's, the migration role's and the runtime role's login
 * check, each `max: 1`, with the provisioning URL's TLS (`provisioningTls`, which refuses here, before any connection).
 * The derived role URLs keep the provisioning URL's host and query, so one mode holds for all of them. A URL whose login
 * no derived role could follow (`loginSuffix`) is refused here too.
 */
export function provisioningConnector(provisioningUrl: string, secret: string): (url: string) => PostgresDatabase {
	const tls = provisioningTls(provisioningUrl, secret)
	loginSuffix(new URL(provisioningUrl), `the provisioning credential in \`${secret}\``)
	return (url) => PostgresDatabase.connect(url, tls === null ? { max: 1 } : { max: 1, tls })
}

/**
 * Provisions one environment's roles and the application's schema and applies the bundle's migrations as the migration
 * role, through `definePostgresApplicationMigrations(…).migrate`. The schema carries the environment's marker.
 *
 * The runtime role has two slots (`environmentDatabaseRoles`), so a pooler that holds one slot's password is never left
 * holding a password its role lacks. In `keep` mode everything that may refuse the deploy is read first, before anything
 * is written: the marker, the roles' use in another database, the provisioning role's ADMIN on them, and which slot logs
 * in with the password the current credential derives (`chooseRuntimeSlot`):
 *
 * - the slot the pooler holds, when it says which (`pooledRole`), may not log in: the answer is `refused`, whatever the
 *   other slot does, because either slot would bring back an environment that was cut off its data;
 * - a slot that may log in does, the pooler's own first: it is the one to hand the pooler, and its password is left as it is;
 * - none does, the migration role does not either, and one slot may log in: the provisioning credential was rotated. The
 *   other slot gets the new derived password, its login and the same grants, and is the one to hand the pooler; the slot
 *   the pooler holds keeps logging in, untouched, until a later deploy retires it (`retireApplicationStandby`);
 * - both slots may log in, neither with the current derived password, and the record of the earlier rotation names the
 *   slot the pooler holds: the credential changed again before that rotation's retirement. When the record already
 *   qualifies (`retireApplicationStandby`'s conditions), the slot the earlier rotation left is retired first and the new
 *   credential rotates onto it; otherwise `retirement-pending`;
 * - otherwise the answer is `refused` and nothing was applied or changed.
 *
 * On an ordinary deploy whose slot carries such a record, the other slot is retired here too, before the migrations, so a
 * migration that fails does not hold the retirement back (the `retire-database-role` step after the pooler's write
 * records a move and retires otherwise). A retirement only ever acts on a record, which a deploy writes after the pooler
 * holds the slot. A migration and a runtime slot's password are written only after that choice, and the rotated slot
 * before the migration role, so a retry after a failure at any point chooses the same slot again.
 */
export async function provisionApplicationDatabase(input: ProvisionApplicationDatabaseInput): Promise<ProvisionedApplicationDatabase> {
	const migrations = definePostgresApplicationMigrations({
		appId: input.appId,
		directory: input.migrationsDirectory,
		roleScope: input.roleScope,
		...(input.framework === undefined ? {} : { framework: input.framework }),
		...(input.liveTriggers === undefined ? {} : { liveTriggers: input.liveTriggers }),
		...(input.advisoryLockTimeoutMs === undefined ? {} : { advisoryLockTimeoutMs: input.advisoryLockTimeoutMs }),
	})
	const files = readApplicationMigrationFiles(input.migrationsDirectory)
	// Validates names and SQL before any connection is opened.
	migrations.plan(files)
	const connect = provisioningConnector(input.provisioningUrl, input.provisioningSecret)
	const environment = { marker: environmentMarker(input.environment), first: input.firstProvisioning }
	const retire: RetireOnRecord = {
		connect,
		provisioningUrl: input.provisioningUrl,
		lockKey: applicationMigrationLockKey(input.appId),
		retireAfterMs: input.retireAfterMs ?? RETIRE_STANDBY_AFTER_MS,
		onRetired: input.onRetired ?? (() => {}),
	}
	const slot: SlotChoice = input.runtimePassword === 'keep'
		? await chooseRuntimeSlot(connect, input.provisioningUrl, migrations.roles, environment, retire, input.pooledRole)
		: {
			state: 'chosen',
			active: migrations.roles.runtime,
			password: 'reset',
			rotated: false,
			moves: false,
			retired: null,
			standbyLogsIn: false,
			sawLogin: [],
		}
	if (slot.state === 'refused') return slot
	input.signal?.throwIfAborted()
	let retired = slot.retired
	// Never while the pooler holds the other slot: that is the slot a retirement would end.
	if (retired === null && slot.password === 'keep' && slot.standbyLogsIn && !slot.moves) {
		// Best effort: the `retire-database-role` step after the pooler's write tries again and reports what stops it.
		const early = await retireOnRecord(retire, withActiveRuntime(migrations.roles, slot.active)).catch(() => null)
		if (early?.state === 'retired') retired = early.role
	}
	const applied = await migrations.migrate(input.provisioningUrl, files, {
		environment,
		runtimePassword: slot.password,
		prepared: slot.moves,
		sawLogin: slot.sawLogin.filter((name) => name !== retired),
		connect,
		runtimeRole: slot.active,
		...(input.signal === undefined ? {} : { signal: input.signal }),
	})
	return {
		state: 'provisioned',
		schema: migrations.schema,
		applied,
		runtimeRole: slot.active,
		runtime: runtimeCredential(input.provisioningUrl, slot.active),
		rotated: slot.rotated,
		retired,
	}
}

type SlotChoice =
	| {
		readonly state: 'chosen'
		readonly active: string
		readonly password: 'reset' | 'keep'
		readonly rotated: boolean
		/** The pooler holds the other slot, by a rotation or by its own word: writing it over `active` moves it. */
		readonly moves: boolean
		/** The slot retired while choosing (a second rotation whose first one's record qualified). */
		readonly retired: string | null
		/** The slot not chosen may still log in. */
		readonly standbyLogsIn: boolean
		/** The slots that could log in at the choice, which the provisioning checks again under the lock. */
		readonly sawLogin: readonly string[]
	}
	| Extract<ProvisionedApplicationDatabase, { state: 'refused' }>

/** What a retirement during the provisioning needs. */
interface RetireOnRecord {
	readonly connect: (url: string) => PostgresDatabase
	readonly provisioningUrl: string
	readonly lockKey: number
	readonly retireAfterMs: number
	/** Told of a retirement as soon as it is done (`ProvisionApplicationDatabaseInput.onRetired`). */
	readonly onRetired: (role: string) => void
}

/**
 * Retires `roles.standby` only on a qualifying record on `roles.runtime`, writing none (`retirePostgresStandby` with
 * `record: false`), and reports a retirement at once.
 */
async function retireOnRecord(retire: RetireOnRecord, roles: ApplicationDatabaseRoles): Promise<StandbyRetirement> {
	const admin = retire.connect(retire.provisioningUrl)
	let retirement: StandbyRetirement
	try {
		retirement = await retirePostgresStandby(admin, roles, { key: retire.lockKey, timeoutMs: RETIRE_LOCK_TIMEOUT_MS }, {
			moved: false,
			retireAfterMs: retire.retireAfterMs,
			record: false,
		})
	} finally {
		await admin.close()
	}
	if (retirement.state === 'retired') retire.onRetired(retirement.role)
	return retirement
}

/**
 * The runtime slot a `keep` provisioning hands the pooler, read before anything is written (`provisionApplicationDatabase`).
 * `pooled` is the slot the pooler says it holds; without it, the records in the database are all there is, and they miss
 * a deploy that stopped between the pooler's write and its record.
 */
async function chooseRuntimeSlot(
	connect: (url: string) => PostgresDatabase,
	provisioningUrl: string,
	roles: ApplicationDatabaseRoles,
	environment: { readonly marker: string; readonly first: boolean },
	retire: RetireOnRecord,
	pooled: string | undefined,
): Promise<SlotChoice> {
	const admin = connect(provisioningUrl)
	let found: Awaited<ReturnType<typeof inspectSchemaAndRoles>>
	try {
		await admin.prepare('SET search_path TO pg_catalog, pg_temp').run()
		found = await inspectSchemaAndRoles(admin, roles, environment)
	} finally {
		await admin.close()
	}
	const slots = [
		{ name: roles.runtime, state: found.runtime },
		...(roles.standby === undefined ? [] : [{ name: roles.standby, state: found.standby }]),
	]
	if (pooled !== undefined && !slots.some((slot) => slot.name === pooled)) {
		throw new PostgresMigrationError(`${pooled} is no runtime slot of ${roles.schema}`)
	}
	// The slot the pooler holds may not log in: cut off by the operator. Without the pooler's word, that is a slot which may
	// not log in yet carries the record of the pooler's move (a retirement clears the records, and a deploy writes one only
	// on a slot that logs in). Handing the pooler either slot would bring the environment back to its data, so the deploy
	// refuses as for both slots disabled.
	const holds = (slot: (typeof slots)[number]): boolean => pooled === undefined ? carriesPoolerRecord(slot.state?.note ?? null) : slot.name === pooled
	const cutOff = slots.filter((slot) => slot.state?.login === false && holds(slot))
	if (cutOff.length > 0) return { state: 'refused', reason: 'login-disabled', roles: cutOff.map((slot) => slot.name) }
	const login = slots.filter((slot) => slot.state?.login === true)
	const names = login.map((slot) => slot.name)
	// The pooler's own slot first: an ordinary deploy leaves it there, even if the other slot has this credential's password too.
	for (const slot of [...login.filter((candidate) => candidate.name === pooled), ...login.filter((candidate) => candidate.name !== pooled)]) {
		if (await logsIn(connect(postgresRoleUrl(provisioningUrl, slot.name)), slot.name)) {
			const moves = pooled !== undefined && slot.name !== pooled
			return {
				state: 'chosen',
				active: slot.name,
				password: 'keep',
				rotated: false,
				moves,
				retired: null,
				standbyLogsIn: login.length > 1,
				sawLogin: names,
			}
		}
	}
	if (login.length === 0) {
		const existing = slots.filter((slot) => slot.state !== null).map((slot) => slot.name)
		// No runtime role at all (dropped, or another database): it is created with its derived password, as the first time.
		if (existing.length === 0) {
			return {
				state: 'chosen',
				active: roles.runtime,
				password: 'reset',
				rotated: false,
				moves: false,
				retired: null,
				standbyLogsIn: false,
				sawLogin: [],
			}
		}
		return { state: 'refused', reason: 'login-disabled', roles: existing }
	}
	if (found.migration?.login === true && (await logsIn(connect(postgresRoleUrl(provisioningUrl, roles.migration)), roles.migration))) {
		// The last deploy used this credential. If it prepared a slot the pooler is not on, the pooler's own slot still has the
		// credential before it, so its login says nothing. Without the pooler's word only a disabled slot tells: one that may
		// log in could be the pooler's, its password changed.
		const prepared = slots.find((slot) =>
			slot.name !== pooled && isPreparedSlot(slot.state?.note ?? null) && (pooled !== undefined || slot.state?.login === false)
		)
		if (prepared !== undefined) {
			const unfinished = { prepared: prepared.name, logsIn: prepared.state?.login === true }
			return { state: 'refused', reason: 'rotation-unfinished', roles: [prepared.name], unfinished }
		}
		return { state: 'refused', reason: 'password-changed', roles: pooled !== undefined && names.includes(pooled) ? [pooled] : names }
	}
	const next = slots.find((slot) => slot.state?.login !== true)
	if (next !== undefined) {
		return { state: 'chosen', active: next.name, password: 'reset', rotated: true, moves: true, retired: null, standbyLogsIn: true, sawLogin: names }
	}
	// Both slots log in, neither with the current credential: a rotation before this one has not been retired. The deploy
	// that moved the pooler, after its write, recorded the move on the slot it moved to; a rotation and every write of
	// the pooler clear a record that no longer holds, so exactly one record names the slot the pooler holds. The record's
	// time is what the retirement waits on, so it is needed even when the pooler says which slot it holds.
	const recorded = login.filter((slot) => carriesPoolerRecord(slot.state?.note ?? null) && holds(slot))
	const [holder] = recorded
	const left = login.find((slot) => slot.name !== holder?.name)
	if (recorded.length !== 1 || holder === undefined || left === undefined) return { state: 'refused', reason: 'rotation-interrupted', roles: names }
	const retirement = await retireOnRecord(retire, withActiveRuntime(roles, holder.name))
	if (retirement.state === 'waiting') {
		return {
			state: 'refused',
			reason: 'retirement-pending',
			roles: names,
			pending: { active: holder.name, standby: left.name, wait: retirement },
		}
	}
	// Retired now (or by hand since the read): the new credential rotates onto the slot the earlier rotation left.
	return {
		state: 'chosen',
		active: left.name,
		password: 'reset',
		rotated: true,
		moves: true,
		retired: retirement.state === 'retired' ? retirement.role : null,
		standbyLogsIn: true,
		sawLogin: [holder.name],
	}
}

/** How long the pooler holds a slot before a later deploy may retire the other one: time for every edge to take the move. */
export const RETIRE_STANDBY_AFTER_MS = 15 * 60_000
/** A retirement waits this long for the migration lock and is otherwise left to the next deploy. */
const RETIRE_LOCK_TIMEOUT_MS = 10_000

/**
 * Ends the login of the runtime slot other than `runtimeRole` (`NOLOGIN`, no password) once the evidence says no edge
 * of the pooler uses it (`retirePostgresStandby`): never in the deploy that moved the pooler (`moved`), and only once
 * the pooler has held `runtimeRole` for `retireAfterMs` (default `RETIRE_STANDBY_AFTER_MS`) by a record in the
 * database. Waits at most `advisoryLockTimeoutMs` (default 10 s) for the migration lock. Idempotent.
 */
export async function retireApplicationStandby(input: {
	readonly provisioningUrl: string
	readonly provisioningSecret: string
	readonly appId: string
	readonly roleScope: string
	readonly runtimeRole: string
	/** This deploy wrote the pooler over `runtimeRole` from another slot, or created it. */
	readonly moved: boolean
	readonly retireAfterMs?: number
	/** How recently a session of the standby must have been active to hold the retirement back (`RETIRE_ACTIVITY_WINDOW_MS`). */
	readonly activityWindowMs?: number
	readonly advisoryLockTimeoutMs?: number
}): Promise<StandbyRetirement> {
	const connect = provisioningConnector(input.provisioningUrl, input.provisioningSecret)
	const roles = withActiveRuntime(environmentDatabaseRoles(input.appId, input.roleScope), input.runtimeRole)
	const admin = connect(input.provisioningUrl)
	try {
		return await retirePostgresStandby(admin, roles, {
			key: applicationMigrationLockKey(input.appId),
			timeoutMs: input.advisoryLockTimeoutMs ?? RETIRE_LOCK_TIMEOUT_MS,
		}, {
			moved: input.moved,
			retireAfterMs: input.retireAfterMs ?? RETIRE_STANDBY_AFTER_MS,
			...(input.activityWindowMs === undefined ? {} : { activityWindowMs: input.activityWindowMs }),
		})
	} finally {
		await admin.close()
	}
}

/** An environment's first runtime slot's derived credential, split for a pooler's origin: `environmentRuntimeUrl`'s parts. */
export function applicationRuntimeCredential(provisioningUrl: string, appId: string, roleScope: string): ApplicationRuntimeCredential {
	return runtimeCredential(provisioningUrl, environmentDatabaseRoles(appId, roleScope).runtime)
}

/** `role`'s derived credential, split for a pooler's origin. */
function runtimeCredential(provisioningUrl: string, role: string): ApplicationRuntimeCredential {
	const url = new URL(postgresRoleUrl(provisioningUrl, role))
	const database = decodeURIComponent(url.pathname.replace(/^\//, ''))
	if (database === '') throw new PostgresMigrationError('the provisioning credential names no database')
	return {
		host: url.hostname,
		port: url.port === '' ? 5432 : Number(url.port),
		database,
		user: decodeURIComponent(url.username),
		password: decodeURIComponent(url.password),
	}
}

/** One login as `role` with its derived password. A wrong password is `false`; any other failure throws. */
async function logsIn(connection: PostgresDatabase, role: string): Promise<boolean> {
	try {
		await connection.prepare('SELECT 1 AS one').first()
		return true
	} catch (error) {
		if (typeof error === 'object' && error !== null && Reflect.get(error, 'errno') === INVALID_PASSWORD) return false
		// The driver's error may quote the URL: only its absence of a password is reported.
		throw new PostgresMigrationError(`the login of the database role ${role} could not be checked: the connection failed`)
	} finally {
		await connection.close()
	}
}

/**
 * The `*.sql` files of a bundle directory, sorted, as data. The bundle comes from an untrusted build, so the directory
 * and each file must be what they claim: a link is refused, never followed, and so is anything but a regular file.
 */
export function readApplicationMigrationFiles(directory: string): PostgresMigration[] {
	const stats = lstatSync(directory, { throwIfNoEntry: false })
	if (stats === undefined) return []
	if (!stats.isDirectory()) throw new PostgresMigrationError('the bundle migrations path is not a directory')
	const migrations: PostgresMigration[] = []
	for (const name of readdirSync(directory).filter((file) => file.endsWith('.sql')).sort()) {
		let fd: number
		try {
			fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
		} catch {
			throw new PostgresMigrationError(`bundle migration ${name} is not a regular file`)
		}
		try {
			const file = fstatSync(fd)
			if (!file.isFile()) throw new PostgresMigrationError(`bundle migration ${name} is not a regular file`)
			if (file.size > MAX_MIGRATION_BYTES) throw new PostgresMigrationError(`bundle migration ${name} is larger than ${MAX_MIGRATION_BYTES} bytes`)
			migrations.push({ name, sql: readFileSync(fd, 'utf8') })
		} finally {
			closeSync(fd)
		}
	}
	return migrations
}
