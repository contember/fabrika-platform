// The `data` kind that erases for good what a move left outside the data jurisdiction (ADR-0113 §5). Its input names the
// digest of the plan its requester read; the page shows that plan as Control reads it now, and the execution reads it
// again under the lease. It records the erasure under the request's operation id, and the maintenance pass deletes.
// Nobody erases but through it, a person in the console included, and deciding it always takes a passkey.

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

/**
 * What the page shows of the plan. Not the newest backup's id, nor an object's size, which SQLite changes alone: either
 * would close a request `stale` though nothing it deletes changed.
 */
const eraseBefore = z.object({
	digest: z.string(),
	jurisdiction: z.string(),
	objects: z.array(z.object({
		name: z.string(),
		copied: z.boolean(),
		empty: z.boolean(),
		tables: z.array(z.object({ name: z.string(), rows: z.number() })),
		entries: z.number(),
		rows: z.number(),
	})),
	bucket: z.object({
		name: z.string(),
		location: z.string(),
		files: z.number(),
		bytes: z.number(),
		missing: z.number(),
		missingKeys: z.array(z.string()),
	})
		.nullable(),
	/** `fewerRows`: its newest backup holds fewer rows than the object the move copied. */
	serving: z.object({ object: z.string(), bucket: z.string(), fewerRows: z.boolean() }),
})
type EraseBefore = z.infer<typeof eraseBefore>

/** How long reading the plan may take: two whole bucket listings and a few object reads. */
const PLAN_TIMEOUT_MS = 120_000

/** Names on the page for one object's tables, the fullest first, and for the files without another copy; the dry run has all. */
const SHOWN_NAMES = 50

/**
 * The plan the input names, or a refusal: whatever the page shows is what its digest carries out. Never a before-state
 * for another plan or for none, which a person could approve while the named one comes back.
 */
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
	const copiedRows = objects.reduce((sum, { copied, rows }) => copied ? sum + rows : sum, 0)
	return {
		digest,
		jurisdiction,
		objects: objects.map(({ name, copied, empty, tables, entries, rows }) => ({
			name,
			copied,
			empty,
			tables: tables.map((table) => ({ name: table.name, rows: table.rows })),
			entries,
			rows,
		})),
		bucket: bucket === null
			? null
			: {
				name: bucket.name,
				location: bucket.location,
				files: bucket.files,
				bytes: bucket.bytes,
				missing: bucket.missing,
				missingKeys: bucket.missingKeys.slice(0, SHOWN_NAMES),
			},
		serving: { object: serving.object, bucket: serving.bucket, fewerRows: serving.rows === null || serving.rows < copiedRows },
	}
}

/** A name the application chose: one that could read as Fabrika's own words, or reorder them, stands quoted and escaped. */
const nameText = (name: string): string =>
	/^[\w./-]+$/.test(name)
		? name
		: JSON.stringify(name).replace(/[\p{C}\u2028\u2029]/gu, (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`)

/** What an object holds: its tables by name, and what it keeps beside them. */
function contentsText({ empty, rows, tables, entries }: EraseBefore['objects'][number]): string {
	if (empty) return 'already empty'
	const shown = [...tables].sort((a, b) => b.rows - a.rows).slice(0, SHOWN_NAMES).map(({ name, rows: held }) => `${nameText(name)} ${held}`)
	const more = tables.length > SHOWN_NAMES ? [`${tables.length - SHOWN_NAMES} more, which the dry run names`] : []
	const named = tables.length === 0 ? '' : ` (${[...shown, ...more].join(', ')})`
	return `${rows} rows in ${tables.length} tables${named}, ${entries} entries beside them`
}

function describe(input: EraseInput, before: EraseBefore | null): ApprovalRequestDescription {
	const summary = [ownText(`Delete for good what the move of ${input.appId}@${input.env} left outside the data jurisdiction`)]
	const irreversible = ownText('nothing in Fabrika brings back what this deletes, and no later step undoes the move')
	if (before === null) return { summary, facts: [], warnings: [irreversible] }
	const uncopied = before.objects.filter(({ copied, empty }) => !copied && !empty)
	return {
		summary,
		facts: [
			...before.objects.map((object) => ({ label: `Object ${object.name}`, value: ownText(contentsText(object)) })),
			{
				label: 'Bucket',
				value: ownText(
					before.bucket === null
						? 'already deleted'
						: `${before.bucket.name} in ${before.bucket.location}: ${before.bucket.files} files, ${before.bucket.bytes} bytes, and any unfinished upload`
							+ '. Compared with the new bucket by name and size; the objects Fabrika keeps there, old backups among them, are not compared',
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
					}: an earlier restore, import or rehearsal left it, and Fabrika knows of no other copy of its rows`,
				),
			]),
			...(before.bucket === null || before.bucket.missing === 0 ? [] : [
				ownText(
					`${before.bucket.missing} files of the old bucket are not in the new one, so this deletes their last copy: `
						+ `check that the application deleted or replaced them since the move (${before.bucket.missingKeys.map(nameText).join(', ')}${
							before.bucket.missing > before.bucket.missingKeys.length ? ', and more, which the dry run names' : ''
						})`,
				),
			]),
			...(before.serving.fewerRows
				? [
					ownText(
						'the newest backup of the moved copy holds fewer rows than the old object, or recorded no count: check that the application deleted them',
					),
				]
				: []),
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
	alwaysPasskey: true,
	everyoneAsks: true,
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
