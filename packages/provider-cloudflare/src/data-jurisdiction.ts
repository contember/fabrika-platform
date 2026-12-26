// The installation's data jurisdiction (ADR-0113): what `data-jurisdiction.json` of the installation's own repository
// states, and whether one resource meets it. Nothing here reads the account or the clock; the caller passes both.

import { parseAppEnvironmentId } from '@fabrika/auth-core'
import { z } from 'zod'

/** The file in the installation's repository that states the jurisdiction. */
export const DATA_JURISDICTION_FILE = 'data-jurisdiction.json'

/** The jurisdictions an installation may state; Cloudflare's others are refused until someone needs them. */
export const DATA_JURISDICTIONS = ['eu'] as const

export type DataJurisdiction = (typeof DATA_JURISDICTIONS)[number]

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

/** What the file states; `jurisdiction: null` ends one that was set. */
export interface DataJurisdictionSetting {
	readonly jurisdiction: DataJurisdiction | null
	readonly exceptions: readonly JurisdictionException[]
}

/** The kinds of storage an exception names by the resource's remote name in the account. */
const NAMED_KINDS = ['d1_database', 'r2_bucket', 'queue', 'kv_namespace', 'workflow', 'container'] as const

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,511}$/
const EMAIL_PROVIDER = /^[a-z0-9][a-z0-9-]*$/
const OBJECT_ID = /^[0-9a-f]{64}$/

const isDeployment = (value: string): boolean => !/\s/.test(value) && parseAppEnvironmentId(value) !== null

/**
 * Whether an exception's `resource` is one the platform looks up: `<kind>:<remote name>`, `durable_object:<app>@<env>`
 * or one object of it by id after a `/`, `postgres:<app>@<env>`, `email:<provider>`, or `workers-logs`. Traces have none.
 */
const isExceptionResource = (resource: string): boolean => {
	if (resource === 'workers-logs') return true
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
const isDay = (value: string): boolean => {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
	const time = Date.parse(`${value}T00:00:00Z`)
	return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value)
}

const written = z.string().trim().min(1, 'must not be empty')

const settingSchema = z.object({
	jurisdiction: z.enum(DATA_JURISDICTIONS).nullable(),
	exceptions: z.array(
		z.object({
			resource: z.string().refine(isExceptionResource, 'names no resource the platform knows'),
			reason: written,
			by: written,
			until: z.string().refine(isDay, 'must be a day such as 2027-01-31'),
		}).strict(),
	).default([]),
})
	.strict()
	.superRefine(({ exceptions }, context) => {
		const seen = new Set<string>()
		for (const [index, { resource }] of exceptions.entries()) {
			if (seen.has(resource)) {
				context.addIssue({ code: z.ZodIssueCode.custom, path: ['exceptions', index, 'resource'], message: `repeats ${resource}` })
			}
			seen.add(resource)
		}
	})

/** Read the file's text. Anything it does not fully understand fails: a misread exception would let data out. */
export const parseDataJurisdiction = (text: string): DataJurisdictionSetting => {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		throw new Error(`${DATA_JURISDICTION_FILE} is not JSON`)
	}
	const parsed = settingSchema.safeParse(value)
	if (parsed.success) return parsed.data
	const problems = parsed.error.issues.map((issue) => `${issue.path.length === 0 ? 'the file' : issue.path.join('.')}: ${issue.message}`)
	throw new Error(`${DATA_JURISDICTION_FILE} is not valid: ${problems.join('; ')}`)
}

/** Whether a resource meets the setting; `message` is the line a deploy logs or fails with. */
export type JurisdictionVerdict =
	| { readonly kind: 'held' }
	| { readonly kind: 'excepted'; readonly exception: JurisdictionException; readonly endsSoon: boolean; readonly message: string }
	| { readonly kind: 'refused'; readonly message: string }

const place = (actual: string | null): string => actual === null ? 'in no jurisdiction' : `in the jurisdiction \`${actual}\``

/**
 * Judge one resource, named as an exception names it. `actual` is the jurisdiction Cloudflare answers for it, null for
 * none (and for a kind that cannot have one). The match is exact: an exception of an environment's objects covers one
 * object by id only when the caller asks for the environment's name.
 */
export const judgeJurisdiction = (
	setting: { readonly jurisdiction: DataJurisdiction; readonly exceptions: readonly JurisdictionException[] },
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
	const end = Date.parse(`${exception.until}T00:00:00Z`) + DAY_MS
	if (now.getTime() >= end) {
		return { kind: 'refused', message: `${outside}. Its exception ended on ${exception.until}` }
	}
	return {
		kind: 'excepted',
		exception,
		endsSoon: end - now.getTime() <= EXCEPTION_WARNING_DAYS * DAY_MS,
		message: `${outside}. Allowed until ${exception.until}: ${exception.reason} (${exception.by})`,
	}
}
