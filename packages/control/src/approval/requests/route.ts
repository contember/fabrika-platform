// D8 (ADR-0083 §1, §3): a write a non-person makes directly, in a category a protected environment judges, meets the
// gate before its use case runs. `off` lets it apply with the caller's own authority; `refuse` is a 403 naming the
// category; `person` stores it as an approval request, exactly as `approvals.requests.create` would, and answers 409
// `approval_requested` with the request's link, so the write never reads as applied. A write that changes nothing
// applies as under `off`. A person in the console applies. On an environment that does not exist yet but starts
// protected, only a kind that creates its environment (the put) waits as a request; any other write there is refused.

import { type ActionCategory, ALL_ENVIRONMENTS, APPROVAL_REQUESTED, type CreateApprovalRequestResponse, gate } from '@fabrika/control-contract'
import type { JsonValue } from '@fabrika/provider-contract'
import { ControlApiError, fail } from '../../api/domain'
import { isConsolePerson, startsProtected } from '../human'
import { type ApprovalRequestContext, createApprovalRequestUseCase, kindsOf, refusedToNonPerson } from './api'
import type { RequestCoordinates } from './kind'
import { absentStartingProtected, type JudgedEnvironment, judging, policyOf, reachOf, refusingEnvironment } from './rules'

/** One direct write the gate judges: the procedure, which is also the kind of the request it becomes. */
export interface DirectWrite {
	readonly kind: string
	readonly category: ActionCategory
	/** Where it acts: one environment, or `ALL_ENVIRONMENTS` for the all-environments layer and an application-wide write. */
	readonly coordinates: RequestCoordinates
	/** The procedure's checked input, which the request stores as asked. */
	readonly input: JsonValue
	/**
	 * The write waits for a person whatever the environment's protection: an import of a dump (ADR-0099), whose rows no
	 * agent or key writes unseen. Every non-person's such write becomes a request.
	 */
	readonly alwaysWaits?: true
}

/**
 * Apply `write` (`apply`) when the caller is a person in the console, when no protected environment it reaches judges it,
 * when every one that does has its category `off`, or, where it would wait, when it changes nothing. Otherwise refuse it
 * (403) or store it as a request and answer 409 `approval_requested`: the write did not apply. On an environment that
 * does not exist but starts protected, a write whose kind creates the environment is stored as a request judged by the
 * protection it starts with; any other non-person's write there is refused (403), since what it writes would wait for
 * an environment nobody approved. Anything else the write names that does not exist is left to its use case.
 */
export async function gateDirectWrite<T>(c: ApprovalRequestContext, write: DirectWrite, apply: () => Promise<T>): Promise<T> {
	if (isConsolePerson(c.auth, c.admission)) return apply()
	if (write.alwaysWaits === true) return requestOnly(c, write)
	const reach = await reachOf(c.repositories.registry, write.coordinates)
	if (reach === null) {
		const { appId, env } = write.coordinates
		const registry = c.repositories.registry
		// A registration names an application that does not exist; every other write of an absent one is its use case's 404.
		const reached = kindsOf(c).get(write.kind)?.createsApplication === true || (await registry.getApp(appId)) !== null
		if (env !== ALL_ENVIRONMENTS && reached && (await startsProtected(registry, appId, env, null))) {
			if (kindsOf(c).get(write.kind)?.createsEnvironment !== true) fail(403, startsProtectedRefusal(env, write.category))
			return requestOnly(c, write)
		}
		return apply()
	}
	const refusing = refusingEnvironment(reach, [write.category])
	if (refusing !== null) fail(403, refusedToNonPerson(refusing.env, refusing.category))
	// The layer an all-environments write sets is inherited by an environment created later, which may start protected.
	const absent = write.coordinates.env === ALL_ENVIRONMENTS
		? (await absentStartingProtected(c.repositories.registry, write.coordinates.appId, reach)).find((appEnv) => holds(appEnv, write.category))
		: undefined
	if (absent === undefined && !judging(reach).some((appEnv) => holds(appEnv, write.category))) return apply()
	// A request would show no change, and a builder's put before each deploy would never reach the deploy.
	if (await changesNothing(c, write)) return apply()
	if (absent !== undefined) fail(403, absentLayerRefusal(absent.env, write.category))
	return requestOnly(c, write)
}

/**
 * A write nobody makes directly, a person in the console included: it is stored as a request of its kind (`everyoneAsks`)
 * and answered 409 `approval_requested`. There is no `apply` to run, so only the kind's execution carries it out.
 */
export async function requestOnly(c: ApprovalRequestContext, write: Pick<DirectWrite, 'kind' | 'input'>): Promise<never> {
	throw approvalRequested(await createApprovalRequestUseCase(c, { kind: write.kind, input: write.input }))
}

/** Whether an environment's modes hold back a non-person's write of `category`: it waits there, or is refused. */
function holds(appEnv: JudgedEnvironment, category: ActionCategory): boolean {
	return gate({ lines: [], actions: [category] }, policyOf(appEnv)).kind !== 'pass'
}

/** Whether the write's kind tells that it changes nothing where it acts now; a kind that cannot tell (a secret) never does. */
async function changesNothing(c: ApprovalRequestContext, write: DirectWrite): Promise<boolean> {
	const changes = kindsOf(c).get(write.kind)?.changesNothing
	return changes !== undefined && (await changes(c, write.input))
}

/** Why a non-person's write on an environment that does not exist yet but starts protected is refused. */
function startsProtectedRefusal(env: string, category: ActionCategory): string {
	return `environment \`${env}\` starts protected (it is \`prod\`, or it was protected when it was deleted) and does not exist yet, so a `
		+ `${category} write there has no request to wait in: only a person makes it, in the console, or an agent asks for the environment `
		+ 'first (apps.environments.put waits for a person) and writes it once it exists'
}

/** Why a non-person's write of the all-environments layer is refused while an environment that starts protected is absent. */
function absentLayerRefusal(env: string, category: ActionCategory): string {
	return `the all-environments ${category} layer reaches environment \`${env}\`, which starts protected (it is \`prod\`, or it was `
		+ 'protected when it was deleted) and does not exist yet: a person makes this write in the console, an agent writes it per '
		+ 'environment, or asks for it with approvals.requests.create, which that environment judges as it starts'
}

/** The answer of a routed write: it did not apply, and the message names the link, so an older client shows it too. */
function approvalRequested(created: CreateApprovalRequestResponse): ControlApiError {
	const fingerprint = created.fingerprint === undefined ? '' : `; the value's fingerprint is ${created.fingerprint}`
	return new ControlApiError(
		409,
		`the change was not made: it waits for a person, who approves or refuses it at ${created.url}${fingerprint}. `
			+ 'Hand the person that link; nothing changes until they approve it',
		{
			type: APPROVAL_REQUESTED,
			data: {
				id: created.id,
				url: created.url,
				state: created.state,
				...(created.fingerprint === undefined ? {} : { fingerprint: created.fingerprint }),
			},
		},
	)
}
