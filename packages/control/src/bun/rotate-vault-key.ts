// The vault master key (KEK) rotation, run once by an operator (docs/reference/key-rotation.md). Every input is an
// environment variable, so no key reaches argv or a shell history:
//
//   FABRIKA_CONTROL_VAULT_KEY       the key the rows are sealed under now
//   FABRIKA_CONTROL_VAULT_KEY_NEW   the key to seal them under
//
// and Control's database, exactly one of:
//
//   FABRIKA_CONTROL_DATABASE_URL    Postgres (Zerops)
//   FABRIKA_CONTROL_D1_DATABASE     the D1 database's remote name (Cloudflare), reached over the D1 HTTP API with
//                                   CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN
//
// `--check` counts which key opens each row and sends one batch of the run's largest, whose re-wraps match no row.
// Without it the run re-wraps every row the current key opens, in one batch (Postgres) or in batches of
// D1_REWRAP_BATCH_SIZE (D1), and succeeds only when afterwards every row opens with the new key and none with the
// current one.

import { PostgresDatabase } from '@fabrika/platform-node'
import { importMasterKey, probeRewrapBatch, Vault, type VaultD1, type VaultKeyCensus, vaultKeyCensus, VaultUnreadableRowsError } from '../vault'
import { D1HttpDatabase, D1HttpError, type D1HttpFetch } from './d1-http'

export interface VaultKeyRotationInput {
	readonly db: VaultD1
	readonly currentKey: string
	readonly newKey: string
	/** Count only; write nothing. */
	readonly check: boolean
	/** The most re-wraps one batch carries, where the database limits a batch; unset sends them all in one. */
	readonly batchSize?: number
	readonly log: (line: string) => void
}

export interface VaultKeyRotationResult {
	/** Every row opens with the new key and none with the current one. */
	readonly complete: boolean
	readonly rewrapped: number
	readonly before: VaultKeyCensus
	readonly after: VaultKeyCensus
}

/** A refusal whose message names no key, no value and no database URL, so the process may print it. */
export class VaultKeyRotationRefused extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'VaultKeyRotationRefused'
	}
}

const describeCensus = (census: VaultKeyCensus): string =>
	`${census.rows} vault rows: ${census.openWithCurrent} open with the current key, ${census.openWithNew} with the new key, ${census.unreadable.length} with neither`

const isComplete = (census: VaultKeyCensus): boolean =>
	census.openWithCurrent === 0 && census.unreadable.length === 0 && census.openWithNew === census.rows

async function assertKey(name: string, base64Key: string): Promise<void> {
	try {
		await importMasterKey(base64Key)
	} catch {
		throw new VaultKeyRotationRefused(`${name} is not 32 bytes at base64 (generate one with: head -c 32 /dev/urandom | base64)`)
	}
}

export async function rotateVaultKey(input: VaultKeyRotationInput): Promise<VaultKeyRotationResult> {
	// Both keys are imported first, so a malformed one is refused before the database is read.
	await assertKey('FABRIKA_CONTROL_VAULT_KEY', input.currentKey)
	await assertKey('FABRIKA_CONTROL_VAULT_KEY_NEW', input.newKey)
	if (input.currentKey.trim() === input.newKey.trim()) {
		throw new VaultKeyRotationRefused('FABRIKA_CONTROL_VAULT_KEY_NEW is the current key')
	}
	const before = await vaultKeyCensus(input.db, input.currentKey, input.newKey)
	input.log(`before: ${describeCensus(before)}`)
	if (before.unreadable.length > 0) {
		throw new VaultKeyRotationRefused(`rows neither key opens, nothing written: ${before.unreadable.join(', ')}`)
	}
	if (input.check) {
		// The run's largest batch, so the check proves the batch the run sends before anything changes.
		const statements = Math.max(1, Math.min(input.batchSize ?? before.openWithCurrent, before.openWithCurrent))
		await probeRewrapBatch(input.db, statements)
		input.log(`batch probe: the database takes a batch of ${statements} re-wraps`)
		return { complete: isComplete(before), rewrapped: 0, before, after: before }
	}
	const vault = await Vault.create(input.db, input.currentKey)
	let rewrapped: number
	try {
		rewrapped = await vault.reencryptAll(input.newKey, input.batchSize === undefined ? {} : { batchSize: input.batchSize })
	} catch (error) {
		if (error instanceof VaultUnreadableRowsError) {
			throw new VaultKeyRotationRefused(`rows neither key opens, nothing written: ${error.ids.join(', ')}`)
		}
		throw error
	}
	input.log(`re-wrapped ${rewrapped} rows`)
	const after = await vaultKeyCensus(input.db, input.currentKey, input.newKey)
	input.log(`after: ${describeCensus(after)}`)
	return { complete: isComplete(after), rewrapped, before, after }
}

type Environment = Readonly<Record<string, string | undefined>>

function optionalEnv(env: Environment, name: string): string | undefined {
	const value = env[name]?.trim()
	return value === undefined || value === '' ? undefined : value
}

function requiredEnv(env: Environment, name: string): string {
	const value = optionalEnv(env, name)
	if (value === undefined) throw new VaultKeyRotationRefused(`${name} is required`)
	return value
}

export interface VaultDatabaseConnection {
	readonly db: VaultD1
	readonly close: () => Promise<void>
	/** Set where the database limits a batch. */
	readonly batchSize?: number
}

/**
 * D1 limits how long one batch may run (30 s). Each re-wrap is guarded on the DEK it read, so a run in several batches is
 * as safe as one: a stopped run leaves rows under both keys, and a re-run finishes it.
 */
export const D1_REWRAP_BATCH_SIZE = 50

/** Control's database the environment names: Postgres by its URL, or D1 by its remote name over the HTTP API. */
export async function connectVaultDatabase(env: Environment, fetch: D1HttpFetch): Promise<VaultDatabaseConnection> {
	const url = optionalEnv(env, 'FABRIKA_CONTROL_DATABASE_URL')
	const d1 = optionalEnv(env, 'FABRIKA_CONTROL_D1_DATABASE')
	if (url !== undefined && d1 !== undefined) {
		throw new VaultKeyRotationRefused('set FABRIKA_CONTROL_DATABASE_URL (Postgres) or FABRIKA_CONTROL_D1_DATABASE (Cloudflare D1), not both')
	}
	if (url !== undefined) {
		const db = PostgresDatabase.connect(url, { max: 1 })
		return { db, close: () => db.close() }
	}
	if (d1 !== undefined) {
		const accountId = requiredEnv(env, 'CLOUDFLARE_ACCOUNT_ID')
		const apiToken = requiredEnv(env, 'CLOUDFLARE_API_TOKEN')
		return {
			db: await D1HttpDatabase.open({ accountId, apiToken, databaseName: d1, fetch }),
			close: () => Promise.resolve(),
			batchSize: D1_REWRAP_BATCH_SIZE,
		}
	}
	throw new VaultKeyRotationRefused('FABRIKA_CONTROL_DATABASE_URL (Postgres) or FABRIKA_CONTROL_D1_DATABASE (Cloudflare D1) is required')
}

async function main(): Promise<number> {
	const args = process.argv.slice(2)
	const unknown = args.filter((arg) => arg !== '--check')
	if (unknown.length > 0) throw new VaultKeyRotationRefused(`unknown argument: ${unknown.join(' ')} (the only flag is --check)`)
	const check = args.includes('--check')
	const currentKey = requiredEnv(process.env, 'FABRIKA_CONTROL_VAULT_KEY')
	const newKey = requiredEnv(process.env, 'FABRIKA_CONTROL_VAULT_KEY_NEW')
	const connection = await connectVaultDatabase(process.env, (url, init) => fetch(url, init))
	try {
		const result = await rotateVaultKey({
			db: connection.db,
			currentKey,
			newKey,
			check,
			log: (line) => console.info(line),
			...(connection.batchSize === undefined ? {} : { batchSize: connection.batchSize }),
		})
		if (result.complete) {
			console.info('complete: every vault row opens with the new key and none with the current one')
			return 0
		}
		console.error(
			check
				? 'not complete: rows still open with the current key'
				: 'not complete: rows still open with the current key (written while this ran?); run the same command again',
		)
		return 1
	} finally {
		await connection.close()
	}
}

/** The driver's error code (`ERR_POSTGRES_…`, a SQLSTATE, `ECONNREFUSED`), when it is one: a bare token, no URL. */
function errorCode(error: unknown): string {
	if (!(error instanceof Error) || !('code' in error)) return ''
	const code = error.code
	return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? ` (${code})` : ''
}

if (import.meta.main) {
	main().then(
		(code) => process.exit(code),
		(error: unknown) => {
			// Only our own refusals are printed whole: a driver error may carry the database URL, its code does not.
			console.error(
				error instanceof VaultKeyRotationRefused
					? `vault key rotation refused: ${error.message}`
					: error instanceof D1HttpError
					? `vault key rotation failed: ${error.message}`
					: `vault key rotation failed${errorCode(error)}`,
			)
			process.exit(1)
		},
	)
}
