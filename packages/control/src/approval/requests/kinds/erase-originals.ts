// The `data` kind that erases for good what a move left outside the data jurisdiction (ADR-0113 §5). Its input names the
// digest of the plan its requester read; the page shows that plan as Control reads it now, and the execution reads it
// again under the lease. It records the erasure under the request's operation id, and the maintenance pass deletes.

import { type ApprovalRequestDescription, CONTROL_ACTIONS, ORIGINALS_DIGEST_PATTERN } from '@fabrika/control-contract'
import { z } from 'zod'
import { refuseOperatorDatabase } from '../../../api/data-operation-result'
import { eraseDataOriginalsUseCase, ERASURE_REFUSALS, erasureDeps } from '../../../api/data-originals'
import { fail } from '../../../api/domain'
import { planOriginalErasure } from '../../../original-erasure'
import { type RequestActionContext, requestKind } from '../kind'
import { dataContext } from './data'
import { appIdField, envField, outcomeOf, ownText } from './shared'

const eraseInput = z.object({ appId: appIdField, env: envField, digest: z.string().regex(ORIGINALS_DIGEST_PATTERN) })
type EraseInput = z.infer<typeof eraseInput>

/** What the page shows of the plan. Not the newest backup's id: a new one each day would close every request `stale`. */
const eraseBefore = z.object({
	digest: z.string(),
	jurisdiction: z.string(),
	objects: z.array(z.object({
		name: z.string(),
		copied: z.boolean(),
		empty: z.boolean(),
		tables: z.number(),
		rows: z.number(),
		sizeBytes: z.number(),
	})),
	bucket: z.object({ name: z.string(), location: z.string(), files: z.number(), bytes: z.number(), missing: z.number() }).nullable(),
	serving: z.object({ object: z.string(), bucket: z.string() }),
})
type EraseBefore = z.infer<typeof eraseBefore>

/** How long reading the plan may take: two whole bucket listings and a few object reads. */
const PLAN_TIMEOUT_MS = 120_000

async function planNow(c: RequestActionContext, input: EraseInput): Promise<EraseBefore> {
	const planned = await planOriginalErasure(
		erasureDeps({
			repositories: c.repositories,
			...c.maintenance,
			...(c.provider.filesRelocation === undefined ? {} : { files: c.provider.filesRelocation }),
		}),
		input,
		AbortSignal.timeout(PLAN_TIMEOUT_MS),
	)
	if (planned.kind === 'refused') fail(409, ERASURE_REFUSALS[planned.reason])
	const { digest, jurisdiction, objects, bucket, serving } = planned.plan
	if (digest !== input.digest) fail(409, ERASURE_REFUSALS.plan_changed)
	return {
		digest,
		jurisdiction,
		objects: objects.map(({ name, copied, empty, tables, rows, sizeBytes }) => ({ name, copied, empty, tables: tables.length, rows, sizeBytes })),
		bucket: bucket === null
			? null
			: { name: bucket.name, location: bucket.location, files: bucket.files, bytes: bucket.bytes, missing: bucket.missing },
		serving: { object: serving.object, bucket: serving.bucket },
	}
}

function describe(input: EraseInput, before: EraseBefore | null): ApprovalRequestDescription {
	const summary = [ownText(`Delete for good what the move of ${input.appId}@${input.env} left outside the data jurisdiction`)]
	const irreversible = ownText('nothing in Fabrika brings back what this deletes, and no later step undoes the move')
	if (before === null) return { summary, facts: [], warnings: [irreversible] }
	const uncopied = before.objects.filter(({ copied, empty }) => !copied && !empty)
	return {
		summary,
		facts: [
			...before.objects.map(({ name, empty, tables, rows, sizeBytes }) => ({
				label: `Object ${name}`,
				value: ownText(empty ? 'already empty' : `${rows} rows in ${tables} tables, ${sizeBytes} bytes`),
			})),
			{
				label: 'Bucket',
				value: ownText(
					before.bucket === null
						? 'already deleted'
						: `${before.bucket.name} in ${before.bucket.location}: ${before.bucket.files} files, ${before.bucket.bytes} bytes`,
				),
			},
			{ label: 'Kept', value: ownText(`object ${before.serving.object} and bucket ${before.serving.bucket} in ${before.jurisdiction}, which serve`) },
			{ label: 'Plan', value: ownText(before.digest) },
		],
		warnings: [
			irreversible,
			...(uncopied.length === 0 ? [] : [
				ownText(
					`the move did not copy ${
						uncopied.map(({ name }) => name).join(', ')
					}: an earlier restore or import had set it aside, and its rows exist nowhere else`,
				),
			]),
			...(before.bucket === null || before.bucket.missing === 0 ? [] : [
				ownText(`${before.bucket.missing} files of the old bucket are not in the new one: the application deleted or replaced them since the move`),
			]),
		],
	}
}

export const eraseDataOriginalsKind = requestKind<EraseInput, EraseBefore>({
	kind: 'data.originals.erase',
	category: 'data',
	input: eraseInput,
	before: eraseBefore,
	coordinates: (input) => ({ appId: input.appId, env: input.env }),
	requesterAction: CONTROL_ACTIONS.DATA_MANAGE,
	admit: async (c, input) => {
		if (c.maintenance === undefined) fail(503, 'data operations unavailable')
		await refuseOperatorDatabase(c.repositories, input.appId, input.env)
		if ((await c.repositories.originalErasures.latest(input.appId, input.env))?.state === 'running') fail(409, ERASURE_REFUSALS.erasure_running)
	},
	captureBefore: planNow,
	execute: (c, input, execution) =>
		outcomeOf(async () => {
			const erasure = await eraseDataOriginalsUseCase(dataContext(c, execution), input)
			return { id: erasure.id, state: erasure.state, step: erasure.step }
		}),
	follow: async (c, _input, execution) => {
		const erasure = await c.repositories.originalErasures.get(execution.operationId)
		return erasure === null
			? { state: 'failed', error: 'no erasure was recorded, so nothing was deleted; ask again' }
			: { state: 'executed', result: { id: erasure.id, state: erasure.state, step: erasure.step } }
	},
	describe,
})
