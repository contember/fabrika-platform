import { CONTROL_ACTIONS, type DataOriginalsDto, type DataOriginalsErasureDto, type EraseDataOriginalsInput } from '@fabrika/control-contract'
import type { OpsTarget } from '../data-operations'
import {
	ERASURE_LIST_PAGES,
	type OriginalErasureDeps,
	type OriginalErasureStart,
	planOriginalErasure,
	startOriginalErasure,
	stopOriginalErasure,
	toErasureDto,
} from '../original-erasure'
import { requireDataEnvironment } from './backup-schedule'
import { refuseOperatorDatabase } from './data-operation-result'
import type { DataUseCaseContext } from './data-operations'
import { fail } from './domain'
import { runActor } from './runs'

export type ErasureRefusal = Extract<OriginalErasureStart, { readonly kind: 'refused' }>['reason']

/** Why nothing can be erased now, for a person. */
export const ERASURE_REFUSALS: Readonly<Record<ErasureRefusal, string>> = {
	no_erasure: "this installation's provider has nothing outside a data jurisdiction to erase",
	not_moved: 'the environment was never moved into the data jurisdiction, so nothing of it was left outside',
	move_unsettled: 'the move of this environment did not settle on its copy: recover it first',
	operation_running: 'a data operation of this environment is still running: wait for its end, or recover it',
	not_open: 'the environment is not open, so nothing proves that it serves from the moved copy: open it first',
	bucket_not_bound: 'the application does not bind the files bucket the move filled: deploy the environment first',
	bucket_not_outside: 'the old files bucket is not outside the data jurisdiction',
	object_unanswered: "the environment's serving object gave no usable answer",
	no_backup_since_move: 'no backup of the moved copy succeeded since the move, or the newest one is past its retention: take a backup first',
	originals_unanswered:
		'an original object gave no usable answer: the deployed application may pin a framework release that does not serve the erasure; raise its pin and deploy',
	ledger_mismatch: 'the original object applied a migration the serving copy did not, so the copy is not proven to come from it',
	copy_unproven: "the original object does not hold the rows the move's backup recorded, so the copy is not proven complete",
	too_many_files: `a files bucket holds more than ${ERASURE_LIST_PAGES} pages of objects, which Control does not compare`,
	too_many_missing: 'the new files bucket lacks more of the old files than one approval can name',
	files_unavailable: 'the provider gave no usable answer about the files buckets',
	files_refused: "the provider refused to read the files buckets: check the platform token's access to them",
	nothing_left: 'nothing of this environment is left outside the data jurisdiction',
	erasure_running: 'an erasure of this environment is running: follow it, or stop it',
	plan_changed: 'what would be deleted is not what that digest names: read the plan again',
}

export function erasureDeps(c: Pick<DataUseCaseContext, 'repositories' | 'lock' | 'ops' | 'files'>): OriginalErasureDeps {
	if (c.lock === undefined || c.ops === undefined) fail(503, 'data operations unavailable')
	return { repositories: c.repositories, lock: c.lock, ops: c.ops, ...(c.files === undefined ? {} : { files: c.files }) }
}

/** The dry run and the newest erasure, under `data.read`. It asks the objects and the buckets, and changes nothing. */
export async function readDataOriginalsUseCase(c: DataUseCaseContext, target: OpsTarget, signal: AbortSignal): Promise<DataOriginalsDto> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_READ, target.appId, target.env)
	await refuseOperatorDatabase(c.repositories, target.appId, target.env)
	const deps = erasureDeps(c)
	const latest = await c.repositories.originalErasures.latest(target.appId, target.env)
	const read = { appId: target.appId, env: target.env, erasure: latest === null ? null : toErasureDto(latest) }
	if (latest?.state === 'running') return { ...read, plan: null, refusal: refusalOf('erasure_running') }
	const planned = await planOriginalErasure(deps, target, signal)
	return planned.kind === 'planned' ? { ...read, plan: planned.plan, refusal: null } : { ...read, plan: null, refusal: refusalOf(planned.reason) }
}

/** Records the erasure of what the digest names; the maintenance pass deletes. Audited before, so none runs unaudited. */
export async function eraseDataOriginalsUseCase(c: DataUseCaseContext, input: EraseDataOriginalsInput): Promise<DataOriginalsErasureDto> {
	const { appId, env, digest } = input
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_MANAGE, appId, env)
	await refuseOperatorDatabase(c.repositories, appId, env)
	const deps = erasureDeps(c)
	await audit(c, 'data.originals.erase', { appId, env, digest })
	const started = await startOriginalErasure(deps, {
		appId,
		env,
		digest,
		actor: runActor(c.auth),
		...(c.held === undefined ? {} : { held: c.held }),
	})
	if (started.kind === 'busy') fail(409, 'a deploy or a data operation holds this environment')
	if (started.kind === 'refused') fail(409, ERASURE_REFUSALS[started.reason])
	return toErasureDto(started.erasure)
}

/** Ends the running erasure before its next step. It needs no approval: it only keeps what is left. */
export async function stopDataOriginalsErasureUseCase(c: DataUseCaseContext, target: OpsTarget): Promise<DataOriginalsErasureDto> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_MANAGE, target.appId, target.env)
	const stopped = await stopOriginalErasure(c, target)
	if (stopped === null) fail(409, 'no erasure of this environment is running')
	await audit(c, 'data.originals.stop', { appId: target.appId, env: target.env, erasure: stopped.id })
	return toErasureDto(stopped)
}

function refusalOf(code: ErasureRefusal): { readonly code: string; readonly message: string } {
	return { code, message: ERASURE_REFUSALS[code] }
}

async function audit(c: DataUseCaseContext, action: string, metadata: { appId: string; env: string } & Record<string, string>): Promise<void> {
	await c.auth.audit({ action, resourceType: 'app_env', resourceId: `${metadata.appId}/${metadata.env}`, metadata })
}
