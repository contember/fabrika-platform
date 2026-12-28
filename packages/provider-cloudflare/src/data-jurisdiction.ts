// The installation's data jurisdiction (ADR-0113): what `data-jurisdiction.json` of the installation's own repository
// states, and whether one resource meets it. Nothing here reads the account or the clock; the caller passes both.

import { parseAppEnvironmentId } from '@fabrika/auth-core'
import { DATA_JURISDICTION_FILE } from '@fabrika/provider-contract/installation'
import { z } from 'zod'

export { DATA_JURISDICTION_FILE }

/** The plain variable every platform Worker carries the jurisdiction in, which the next deploy of it reads. */
export const DATA_JURISDICTION_VARIABLE = 'FABRIKA_DATA_JURISDICTION'

/** Its value once the file ends the setting. */
export const DATA_JURISDICTION_ENDED = 'none'

/** The jurisdictions an installation may state; Cloudflare's others are refused until someone needs them. */
export const DATA_JURISDICTIONS = ['eu'] as const

export type DataJurisdiction = (typeof DATA_JURISDICTIONS)[number]

export const isDataJurisdiction = (value: string): value is DataJurisdiction => DATA_JURISDICTIONS.some((known) => known === value)

/** Days before an exception's last day from which a deploy warns. */
export const EXCEPTION_WARNING_DAYS = 30

const DAY_MS = 86_400_000

/** One resource outside the jurisdiction a person accepted, until the end of the day `until` (UTC). */
export interface JurisdictionException {
	readonly resource: string
	readonly reason: string
	readonly by: string
	readonly until: string
}

/** A jurisdiction in force, as a deploy gets it. */
export interface DataJurisdictionInForce {
	readonly jurisdiction: DataJurisdiction
	readonly exceptions: readonly JurisdictionException[]
}

/** What the file states; `jurisdiction: null` ends one that was set. */
export interface DataJurisdictionSetting {
	readonly jurisdiction: DataJurisdiction | null
	readonly exceptions: readonly JurisdictionException[]
}

/** The exception that keeps Workers logs on: Cloudflare has no jurisdiction for them. */
export const WORKERS_LOGS = 'workers-logs'

/** The kinds of storage an exception names by the resource's remote name in the account. */
const NAMED_KINDS = ['d1_database', 'r2_bucket', 'queue', 'kv_namespace', 'workflow', 'container'] as const

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,511}$/
const EMAIL_PROVIDER = /^[a-z0-9][a-z0-9-]*$/
const APPLICATION = /^[a-z0-9][a-z0-9-]*$/
const ENVIRONMENT = /^[a-z0-9-]+$/
const OBJECT_ID = /^[0-9a-f]{64}$/

const isDeployment = (value: string): boolean => {
	const deployment = parseAppEnvironmentId(value)
	return deployment !== null && APPLICATION.test(deployment.app) && ENVIRONMENT.test(deployment.env)
}

/**
 * Whether an exception's `resource` is one the platform looks up: `<kind>:<remote name>`, `durable_object:<app>@<env>`
 * or one object of it by id after a `/`, `postgres:<app>@<env>`, `email:<provider>`, or `workers-logs`. Traces have none.
 */
const isExceptionResource = (resource: string): boolean => {
	if (resource === WORKERS_LOGS) return true
	const colon = resource.indexOf(':')
	if (colon === -1) return false
	const kind = resource.slice(0, colon)
	const name = resource.slice(colon + 1)
	if (NAMED_KINDS.some((known) => known === kind)) return REMOTE_NAME.test(name)
	if (kind === 'email') return EMAIL_PROVIDER.test(name)
	if (kind === 'postgres') return isDeployment(name)
	if (kind !== 'durable_object') return false
	const slash = name.indexOf('/')
	return slash === -1 ? isDeployment(name) : isDeployment(name.slice(0, slash)) && OBJECT_ID.test(name.slice(slash + 1))
}

/** A calendar day that exists: `Date` would read 2027-02-30 as a day in March. */
export const isDay = (value: string): boolean => {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
	const time = Date.parse(`${value}T00:00:00Z`)
	return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value)
}

const written = z.string().trim().min(1, 'must not be empty').regex(/^\P{Cc}*$/u, 'must be one line')

const exceptionsSchema = z.array(
	z.object({
		resource: z.string().refine(isExceptionResource, 'names no resource the platform knows'),
		reason: written,
		by: written,
		until: z.string().refine(isDay, 'must be a day such as 2027-01-31'),
	}).strict(),
).superRefine((exceptions, context) => {
	const seen = new Set<string>()
	for (const [index, { resource }] of exceptions.entries()) {
		if (seen.has(resource)) {
			context.addIssue({ code: z.ZodIssueCode.custom, path: [index, 'resource'], message: `repeats ${resource}` })
		}
		seen.add(resource)
	}
})

const settingSchema = z.object({
	jurisdiction: z.enum(DATA_JURISDICTIONS).nullable(),
	exceptions: exceptionsSchema.default([]),
}).strict()

/** `DataJurisdictionInForce` as a deploy job carries it. */
export const dataJurisdictionInForceSchema = z.object({ jurisdiction: z.enum(DATA_JURISDICTIONS), exceptions: exceptionsSchema }).strict()

/** Every object key in `value`, a repeated one once: `JSON.parse` keeps the last. */
const keyCount = (value: unknown): number => {
	if (typeof value !== 'object' || value === null) return 0
	const own = Array.isArray(value) ? 0 : Object.keys(value).length
	return Object.values(value).reduce<number>((total, item) => total + keyCount(item), own)
}

/** Every object key in valid JSON `text`, a repeated one each time: a string followed by a colon is always a key. */
const writtenKeyCount = (text: string): number => [...text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(([, colon]) => colon !== undefined).length

/** Read the file's text. Anything it does not fully understand fails: a misread exception would let data out. */
export const parseDataJurisdiction = (text: string): DataJurisdictionSetting => {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		throw new Error(`${DATA_JURISDICTION_FILE} is not JSON`)
	}
	if (writtenKeyCount(text) !== keyCount(value)) throw new Error(`${DATA_JURISDICTION_FILE} is not valid: it repeats a field`)
	const parsed = settingSchema.safeParse(value)
	if (parsed.success) return parsed.data
	const problems = parsed.error.issues.map((issue) => `${issue.path.length === 0 ? 'the file' : issue.path.join('.')}: ${issue.message}`)
	throw new Error(`${DATA_JURISDICTION_FILE} is not valid: ${problems.join('; ')}`)
}

/** Whether an exception still lets its resource lie outside; `endsSoon` is in force too. */
export const exceptionState = ({ until }: JurisdictionException, now: Date): 'inForce' | 'endsSoon' | 'ended' => {
	const left = Date.parse(`${until}T00:00:00Z`) + DAY_MS - now.getTime()
	// Written so that a time that is not a number has ended.
	if (!(left > 0)) return 'ended'
	return left <= EXCEPTION_WARNING_DAYS * DAY_MS ? 'endsSoon' : 'inForce'
}

/**
 * Whether the end of an exception only makes deploys warn. Without its logs a fault is hard to find, and a refused deploy
 * could hold up the fix, so for them alone the end reminds a person and stops nothing.
 */
export const endOnlyWarns = (resource: string): boolean => resource === WORKERS_LOGS

/** Whether a resource meets the setting; `message` is the line a deploy logs or fails with. */
export type JurisdictionVerdict =
	| { readonly kind: 'held' }
	| { readonly kind: 'excepted'; readonly exception: JurisdictionException; readonly warns: boolean; readonly message: string }
	| { readonly kind: 'refused'; readonly message: string }

const place = (actual: string | null): string => actual === null ? 'in no jurisdiction' : `in the jurisdiction \`${actual}\``

/**
 * Judge one resource, named as an exception names it. `actual` is the jurisdiction Cloudflare answers for it, null for
 * none (and for a kind that cannot have one). The match is exact: an exception of an environment's objects covers one
 * object by id only when the caller asks for the environment's name.
 */
export const judgeJurisdiction = (
	setting: DataJurisdictionInForce,
	resource: string,
	actual: string | null,
	now: Date,
): JurisdictionVerdict => {
	if (actual === setting.jurisdiction) return { kind: 'held' }
	const outside = `${resource} is ${place(actual)}, and this installation keeps its data in \`${setting.jurisdiction}\``
	const exception = setting.exceptions.find((item) => item.resource === resource)
	if (exception === undefined) {
		return { kind: 'refused', message: `${outside}. A person may allow it for a time in ${DATA_JURISDICTION_FILE} of the installation's repository` }
	}
	const state = exceptionState(exception, now)
	if (state === 'ended') {
		const ended = `${outside}. Its exception ended on ${exception.until}`
		if (!endOnlyWarns(resource)) return { kind: 'refused', message: ended }
		return {
			kind: 'excepted',
			exception,
			warns: true,
			message: `${ended} and stays in effect: ${exception.reason} (${exception.by}). Give it a later day or delete it in ${DATA_JURISDICTION_FILE}`,
		}
	}
	return {
		kind: 'excepted',
		exception,
		warns: state === 'endsSoon',
		message: `${outside}. Allowed until ${exception.until}: ${exception.reason} (${exception.by})`,
	}
}
