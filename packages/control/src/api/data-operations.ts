// `data.start` and `data.recover` (ADR-0069, ADR-0070): an operation of an environment's object, started directly by a
// person or a key the gate lets through, or by an approved request (ADR-0083 §8), which runs it under the lease it holds.

import type { AuthContext } from '@fabrika/auth'
import { CONTROL_ACTIONS, type DataOperationDto, type RecoverDataOperationInput, type StartDataOperationInput } from '@fabrika/control-contract'
import type { DeployLocks } from '@fabrika/platform'
import type { ProviderDatabaseExports, ProviderDumpUploads, ProviderFilesRelocation } from '@fabrika/provider-contract'
import { type ConsoleAdmission, requirePersonWhileSuspended } from '../approval/human'
import {
	type DataOperationDeps,
	type HeldOperation,
	type OperationDeploys,
	type OpsTransport,
	startBackup,
	startImport,
	startMaintenance,
	startMove,
	startRecovery,
	startRelocation,
	startRestore,
} from '../data-operations'
import type { ControlRepositories } from '../db'
import { type DataEnvironmentContext, requireDataEnvironment } from './backup-schedule'
import { dataOperationResult, NO_DEPLOYS, refuseOperatorDatabase } from './data-operation-result'
import { fail } from './domain'
import { runActor } from './runs'

export interface DataUseCaseContext {
	readonly repositories: ControlRepositories
	readonly auth: AuthContext
	/** The environment's deploy lease every operation runs under; absent, operations answer 503. */
	readonly lock?: DeployLocks
	/** The ops channel; absent, the views and operations answer 503. */
	readonly ops?: OpsTransport
	/** A restore's and a relocation's own deploys; absent, both are refused. */
	readonly deploys?: () => Promise<OperationDeploys>
	/** The provider's files bucket primitives (ADR-0070 §12); absent, a relocation is refused. */
	readonly files?: ProviderFilesRelocation
	/** Where an import's dump was uploaded, read back (ADR-0099); absent, an import is refused. */
	readonly dumpUploads?: ProviderDumpUploads
	/** Backups taken while the environment writes (ADR-0070 §8); absent, a backup stops its writes. */
	readonly databaseExports?: ProviderDatabaseExports
	/** An approved request's execution: the operation is its operation, under the lease it holds. */
	readonly held?: HeldOperation
	/** The request a console call arrived on: a suspended protected environment's operations are a person's. */
	readonly admission?: ConsoleAdmission
}

export async function startDataOperationUseCase(c: DataUseCaseContext, input: StartDataOperationInput): Promise<DataOperationDto> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_MANAGE, input.appId, input.env)
	await refuseOperatorDatabase(c.repositories, input.appId, input.env)
	await requireSuspensionKept(c, input.appId, input.env, input.kind === 'maintenance' && input.mode === 'closed')
	const held = c.held === undefined ? {} : { held: c.held }
	if (input.kind === 'backup') {
		return dataOperationResult(await startBackup(operationDeps(c), { appId: input.appId, env: input.env, actor: runActor(c.auth), ...held }))
	}
	if (input.kind === 'restore') {
		const deps = await deployingDeps(c)
		const { appId, env } = input
		if ('backup' in input) {
			// Audited before anything is recorded, so no restore of a recorded backup runs unaudited.
			await c.auth.audit({
				action: 'data.start',
				resourceType: 'app_env',
				resourceId: `${appId}/${env}`,
				metadata: { appId, env, kind: 'restore', backup: input.backup },
			})
			return dataOperationResult(await startRestore(deps, { appId, env, backup: input.backup, actor: runActor(c.auth), ...held }))
		}
		return dataOperationResult(await startRestore(deps, { appId, env, at: new Date(input.at).toISOString(), actor: runActor(c.auth), ...held }))
	}
	if (input.kind === 'import') {
		// The rows an import writes are content: only a holder of the global grant, which no preset carries, starts one, and an
		// approved request runs as its approver, whom the request's kind held to the same grant.
		if (!c.auth.can(CONTROL_ACTIONS.DATA_CONTENT_WRITE)) {
			fail(403, `not authorized: an import needs global ${CONTROL_ACTIONS.DATA_CONTENT_WRITE}`)
		}
		await requireFilesSource(c, input)
		// Copying stored files moves another environment's content: its starter, and the approver who executes it, may read it.
		if (input.filesFrom !== undefined && !c.auth.can(CONTROL_ACTIONS.DATA_CONTENT_READ)) {
			fail(403, `not authorized: an import that copies stored files needs global ${CONTROL_ACTIONS.DATA_CONTENT_READ} too`)
		}
		const deps = await deployingDeps(c)
		const { appId, env, filesFrom } = input
		// Audited before anything is recorded, so no import, and no copy of another environment's files, runs unaudited.
		await c.auth.audit({
			action: 'data.start',
			resourceType: 'app_env',
			resourceId: `${appId}/${env}`,
			metadata: {
				appId,
				env,
				kind: 'import',
				dump: input.dump,
				digest: input.digest,
				...(filesFrom === undefined ? {} : { filesFrom: { env: filesFrom.env, count: filesFrom.count } }),
			},
		})
		return dataOperationResult(
			await startImport(deps, {
				appId,
				env,
				dump: input.dump,
				digest: input.digest,
				...(filesFrom === undefined ? {} : { filesFrom }),
				actor: runActor(c.auth),
				isProtected: async () => (await c.repositories.registry.getAppEnv(appId, env))?.protected === 1,
				...held,
			}),
		)
	}
	if (input.kind === 'relocate') {
		const deps = await deployingDeps(c)
		return dataOperationResult(await startRelocation(deps, { appId: input.appId, env: input.env, actor: runActor(c.auth), ...held }))
	}
	if (input.kind === 'move') {
		const deps = await deployingDeps(c)
		return dataOperationResult(await startMove(deps, { appId: input.appId, env: input.env, actor: runActor(c.auth), ...held }))
	}
	const outcome = await startMaintenance(operationDeps(c), { appId: input.appId, env: input.env, mode: input.mode, actor: runActor(c.auth), ...held })
	return dataOperationResult(outcome)
}

/**
 * An import that copies stored files reads them from another environment of the same application: whoever starts it,
 * whoever requests it (the request kind's `admit`, with the requester's token) and an approver who executes it, needs
 * `data.read` there, and an environment they may not see answers as an absent one.
 */
export async function requireFilesSource(
	c: DataEnvironmentContext,
	input: { readonly appId: string; readonly env: string; readonly filesFrom?: { readonly env: string } },
): Promise<void> {
	if (input.filesFrom === undefined) return
	if (input.filesFrom.env === input.env) fail(400, 'the stored files are copied from another environment than the one importing')
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_READ, input.appId, input.filesFrom.env)
}

/**
 * A recovery may resume a restore or a relocation, which deploy, and open past a relocation, which reads the files
 * bucket's binding, so it carries their deploys and the files primitives where the composition has them.
 */
export async function recoverDataOperationUseCase(c: DataUseCaseContext, input: RecoverDataOperationInput): Promise<DataOperationDto> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_MANAGE, input.appId, input.env)
	await requireSuspensionKept(c, input.appId, input.env, false)
	const deps = c.deploys === undefined ? { ...operationDeps(c), ...filesOf(c) } : await deployingDeps(c)
	return dataOperationResult(await startRecovery(deps, { ...input, actor: runActor(c.auth), ...(c.held === undefined ? {} : { held: c.held }) }))
}

async function requireSuspensionKept(c: DataUseCaseContext, appId: string, env: string, keepsOffline: boolean): Promise<void> {
	const row = await c.repositories.registry.getAppEnv(appId, env)
	if (row === null) fail(404, 'app env not found')
	requirePersonWhileSuspended(c.auth, c.admission, row, keepsOffline)
}

function operationDeps(
	c: DataUseCaseContext,
): { repositories: ControlRepositories; lock: DeployLocks; ops: OpsTransport; databaseExports?: ProviderDatabaseExports } {
	if (c.lock === undefined || c.ops === undefined) fail(503, 'data operations unavailable')
	return { repositories: c.repositories, lock: c.lock, ops: c.ops, ...(c.databaseExports === undefined ? {} : { databaseExports: c.databaseExports }) }
}

async function deployingDeps(c: DataUseCaseContext): Promise<DataOperationDeps> {
	const deps = operationDeps(c)
	if (c.deploys === undefined) fail(503, NO_DEPLOYS)
	return { ...deps, ...filesOf(c), deploys: await c.deploys() }
}

function filesOf(c: DataUseCaseContext): { files?: ProviderFilesRelocation; dumpUploads?: ProviderDumpUploads } {
	return { ...(c.files === undefined ? {} : { files: c.files }), ...(c.dumpUploads === undefined ? {} : { dumpUploads: c.dumpUploads }) }
}
