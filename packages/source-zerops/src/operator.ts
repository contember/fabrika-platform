import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { parseArgs } from 'node:util'
import type { SourceEnvironment } from './config'
import { mutationIdentifier } from './mutation-codecs'
import { SourceMutationError, SqlSourceMutationStore } from './mutation-store'

const HELP = `Source custody operator commands (run inside the source service's environment):

  bun packages/source-zerops/src/operator.ts mutation inspect --operation ID --json
  bun packages/source-zerops/src/operator.ts mutation recover --operation ID --worker ID
    --confirmed-stopped-worker ID --operator PRINCIPAL_ID --stop-evidence EVIDENCE_ID --json

Recovery requires external confirmation that the exact worker stopped. Stop/wait for its
source container or process first and retain that evidence. This command cannot prove it.
Worker age, request timeout, and decision expiry are not evidence that a worker stopped.
Recovery releases worker ownership; it preserves intent/unknown dispatch state and does
not issue a GitHub mutation. Control then reconciles the original operation via status.

Flags:
  --operation ID                 Exact durable operation ID (required).
  --worker ID                    Exact current worker ID (recovery only).
  --confirmed-stopped-worker ID  Explicit stopped-worker attestation; must equal --worker.
  --operator PRINCIPAL_ID        Operator attribution for the durable recovery audit.
  --stop-evidence EVIDENCE_ID     Reference to retained external stop evidence.
  --dry-run                      Validate and preview recovery without changing SQL.
  --json                         Structured stdout; structured errors on stderr.
  --quiet, -q                    Print only operation ID or recovery audit ID.
  --help, -h                     Show this help. No command prompts or reads stdin.

Configuration: FABRIKA_SOURCE_DATABASE_URL from source custody; no credentials in flags.
Discovery: commands --json. Exit codes: 0 success, 2 arguments, 3 refused, 4 unavailable,
5 CAS conflict/busy. A conflict requires inspection, not an automatic recovery retry.
`

export interface SourceOperatorOptions {
	readonly env?: SourceEnvironment
	readonly database?: SqlDatabase
}

export interface SourceOperatorResult {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
}

export async function runSourceOperator(args: readonly string[], options: SourceOperatorOptions = {}): Promise<SourceOperatorResult> {
	let json = args.includes('--json')
	let postgres: PostgresDatabase | undefined
	let parsedArguments = false
	try {
		const { values, positionals } = parseArgs({
			args: [...args],
			allowPositionals: true,
			options: {
				operation: { type: 'string' },
				worker: { type: 'string' },
				'confirmed-stopped-worker': { type: 'string' },
				operator: { type: 'string' },
				'stop-evidence': { type: 'string' },
				'dry-run': { type: 'boolean' },
				json: { type: 'boolean' },
				quiet: { type: 'boolean', short: 'q' },
				help: { type: 'boolean', short: 'h' },
			},
		})
		json = values.json === true
		if (values.help === true) return { exitCode: 0, stdout: HELP, stderr: '' }
		if (positionals.length === 1 && positionals[0] === 'commands') {
			return { exitCode: 0, stdout: JSON.stringify({ commands: ['mutation inspect', 'mutation recover'], help: HELP }), stderr: '' }
		}
		if (positionals.length !== 2 || positionals[0] !== 'mutation' || !['inspect', 'recover'].includes(positionals[1] ?? '')) {
			return failure('invalid_arguments', 2, json)
		}
		const operationId = mutationIdentifier(values.operation)
		const recover = positionals[1] === 'recover'
		const recovery = recover
			? {
				operationId,
				workerId: mutationIdentifier(values.worker),
				confirmedStoppedWorkerId: mutationIdentifier(values['confirmed-stopped-worker']),
				operatorId: mutationIdentifier(values.operator),
				stopEvidenceId: mutationIdentifier(values['stop-evidence']),
			}
			: undefined
		if (recovery !== undefined && recovery.workerId !== recovery.confirmedStoppedWorkerId) return failure('forbidden', 3, json)
		if (
			!recover && (values.worker !== undefined || values['confirmed-stopped-worker'] !== undefined || values.operator !== undefined
				|| values['stop-evidence'] !== undefined || values['dry-run'] === true)
		) return failure('invalid_arguments', 2, json)
		parsedArguments = true
		const env = options.env ?? process.env
		const url = env['FABRIKA_SOURCE_DATABASE_URL']
		if (options.database === undefined) {
			if (url === undefined || url.length === 0) return failure('unavailable', 4, json)
			postgres = PostgresDatabase.connect(url, { max: 1, connectionTimeout: 10 })
		}
		const database = options.database ?? postgres
		if (database === undefined) return failure('unavailable', 4, json)
		const store = new SqlSourceMutationStore(database)
		const row = await store.read(operationId)
		if (row === null) return failure('not_found', 3, json)
		if (recovery !== undefined && (row.workerId !== recovery.workerId || (row.state !== 'intent' && row.state !== 'unknown'))) {
			return failure('conflict', 5, json)
		}
		if (recovery === undefined || values['dry-run'] === true) {
			const output = { operationId, workerId: row.workerId, state: row.state, requestDigest: row.requestDigest, dryRun: recovery !== undefined }
			return {
				exitCode: 0,
				stdout: values.quiet === true ? operationId : json ? JSON.stringify(output) : `${operationId} ${row.state} worker=${row.workerId ?? 'none'}`,
				stderr: '',
			}
		}
		const receipt = await store.recoverStoppedWorker(recovery)
		return {
			exitCode: 0,
			stdout: values.quiet === true
				? receipt.auditId
				: json
				? JSON.stringify(receipt)
				: `${receipt.operationId} recovered audit=${receipt.auditId} state=${receipt.state}`,
			stderr: '',
		}
	} catch (error) {
		if (error instanceof SourceMutationError) {
			const exit = error.code === 'conflict' || error.code === 'busy' ? 5 : error.code === 'forbidden' ? 3 : 4
			return failure(error.code, exit, json)
		}
		return failure(parsedArguments ? 'unavailable' : 'invalid_arguments', parsedArguments ? 4 : 2, json)
	} finally {
		await postgres?.close({ timeout: 5 }).catch(() => {})
	}
}

function failure(code: string, exitCode: number, json: boolean): SourceOperatorResult {
	return { exitCode, stdout: '', stderr: json ? JSON.stringify({ error: { code } }) : `source operator ${code}` }
}

if (import.meta.main) {
	const result = await runSourceOperator(process.argv.slice(2))
	if (result.stdout) process.stdout.write(`${result.stdout}\n`)
	if (result.stderr) process.stderr.write(`${result.stderr}\n`)
	process.exitCode = result.exitCode
}
