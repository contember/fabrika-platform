// The judgement of the data jurisdiction Control and the deployer share (ADR-0113): what an exception in force lets lie
// outside, and whether an environment's objects may be deployed where Control records them. Free of oblaka.

import { type AppEnvironment, appEnvironmentId } from '@fabrika/auth-core'
import { servesObjectJurisdiction } from './contract-support'
import { type DataJurisdiction, type DataJurisdictionInForce, judgeJurisdiction, WORKERS_LOGS } from './data-jurisdiction'
import { OBJECT_JURISDICTION_SINCE } from './jurisdiction-gate'
import { type DeploymentNames, foreignApplication } from './platform-names'

/** The setting a deploy runs under and the time its exceptions are judged at, one for the whole run. */
export interface JurisdictionGuard {
	readonly setting: DataJurisdictionInForce
	readonly now: Date
}

/** Whether an exception in force lets `resource` lie outside. */
export const isExcepted = ({ setting, now }: JurisdictionGuard, resource: string): boolean =>
	judgeJurisdiction(setting, resource, null, now).kind === 'excepted'

/** The jurisdiction to ask for `resource` in: the installation's, or none while an exception lets it lie outside. */
export const askedIn = (guard: JurisdictionGuard, resource: string): DataJurisdiction | null =>
	isExcepted(guard, resource) ? null : guard.setting.jurisdiction

/** What the deploy relies on: a line for each exception it used, and for those that end soon a notice as well. */
export interface JurisdictionReport {
	readonly lines: readonly string[]
	readonly notices: readonly string[]
}

/** Judge each `[resource, actual jurisdiction]`; every refusal is named at once, so an operator fixes them in one go. */
export const judged = ({ setting, now }: JurisdictionGuard, found: readonly (readonly [string, string | null])[]): JurisdictionReport => {
	const verdicts = found.map(([resource, actual]) => judgeJurisdiction(setting, resource, actual, now))
	const refusals = verdicts.flatMap((verdict) => verdict.kind === 'refused' ? [verdict.message] : [])
	if (refusals.length > 0) throw new Error(`cloudflare: ${refusals.join('; ')}`)
	const lines = verdicts.flatMap((verdict) => verdict.kind === 'excepted' ? [verdict.message] : [])
	return { lines, notices: verdicts.flatMap((verdict) => verdict.kind === 'excepted' && verdict.endsSoon ? [verdict.message] : []) }
}

export interface ObjectJurisdictionInput {
	readonly guard: JurisdictionGuard | null
	readonly self: AppEnvironment
	/** The jurisdiction Control records the environment's objects in; absent for none. */
	readonly recorded: DataJurisdiction | undefined
	/** The framework release the application pins; undefined when Control names none. */
	readonly release: string | undefined
	/** The environment keeps its data in Postgres through Hyperdrive, whose place Fabrika cannot read. */
	readonly postgres: boolean
}

/**
 * Refuse a deploy whose object, or whose Postgres database, would lie outside. A release that ignores the jurisdiction is
 * refused for objects recorded in one whatever the setting says now: it would open other, empty objects of the same names.
 */
export const assertObjectJurisdiction = ({ guard, self, recorded, release, postgres }: ObjectJurisdictionInput): JurisdictionReport => {
	if (recorded !== undefined && (release === undefined || !servesObjectJurisdiction(release))) {
		throw new Error(
			`cloudflare: the objects of \`${self.app}@${self.env}\` are in the jurisdiction \`${recorded}\`, and @fabrika/app ${
				release ?? '(a release Control does not name)'
			} cannot reach them there; upgrade it to ${OBJECT_JURISDICTION_SINCE} or later`,
		)
	}
	if (guard === null) return { lines: [], notices: [] }
	return judged(guard, [
		[`durable_object:${self.app}@${self.env}`, recorded ?? null],
		...(postgres ? [[`postgres:${self.app}@${self.env}`, null] as const] : []),
	])
}

/** The exceptions a deployment is sent: none that names another deployment of the installation. */
export const exceptionsFor = (setting: DataJurisdictionInForce, names: DeploymentNames): DataJurisdictionInForce => {
	const own = appEnvironmentId(names.self.app, names.self.env)
	return {
		jurisdiction: setting.jurisdiction,
		exceptions: setting.exceptions.filter(({ resource }) => {
			const [kind, name = ''] = resource.split(':', 2)
			if (kind === 'durable_object' || kind === 'postgres') return name === own || name.startsWith(`${own}/`)
			return kind === WORKERS_LOGS || (kind !== 'email' && foreignApplication(name, names) === null)
		}),
	}
}
