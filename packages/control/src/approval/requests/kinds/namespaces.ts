// A deployment namespace created, adopted or updated by request (ADR-0083 §8). An agent asks for the application it may
// ask for, with the options of a plan and never a provider target: Control plans the target, so the proxy, the only
// enforcement point (ADR-0022), is always the installation's own. Carrying it out takes global `namespace.manage`.

import type { AuthContext } from '@fabrika/auth'
import { canonicalJson } from '@fabrika/auth-core'
import { type ApprovalRequestDescription, CONTROL_ACTIONS, type PlanDeploymentNamespaceResponse } from '@fabrika/control-contract'
import {
	type JsonValue,
	type ProviderDeploymentNamespace,
	type ProviderEnvelope,
	ProviderNamespaceError,
	type ProviderNamespaceFact,
	type ProviderNamespacePlanInput,
} from '@fabrika/provider-contract'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import {
	adoptNamespaceUseCase,
	claimingResource,
	createNamespaceUseCase,
	holdsResource,
	namespaceAppIds,
	type NamespaceUseCaseContext,
	planNamespaceUseCase,
	plannedNamespaceUpdate,
	RESOURCE_CLAIM_BUSY,
	toProviderNamespace,
	updateNamespaceUseCase,
} from '../../../api/namespaces'
import { parseStoredEnvelope } from '../../../api/provider-envelope'
import { type DeploymentNamespaceRow, isUnconfirmedNamespaceUpdate } from '../../../db'
import { jsonValueSchema } from '../../../json-value'
import { type RequestActionContext, type RequestExecution, type RequestExecutionContext, requestKind, type RequestKindContext } from '../kind'
import { jsonDigest } from '../rules'
import { agentText, appIdField, envField, newName, outcomeOf, ownText } from './shared'

const CARRIED_OUT_BY = [{ action: CONTROL_ACTIONS.NAMESPACE_MANAGE, at: 'global' }] as const

const factsField = z.array(z.object({ label: z.string(), value: z.string() }))

// ── A new namespace ───────────────────────────────────────────────────────────

const createInput = z.object({
	/** The application it is asked for, which need not exist yet; the namespace is its alone only with `exclusive`. */
	appId: newName,
	env: envField.pipe(newName),
	namespaceId: newName,
	preset: z.string().min(1),
	exclusive: z.literal(true).optional(),
	/** The provider's own options of a plan, which it checks. */
	options: z.record(jsonValueSchema).optional(),
})
type CreateInput = z.infer<typeof createInput>

/** `resource`: the provider's id of what exists already and is taken over. */
const adoptInput = createInput.extend({ resource: z.string().max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/) })

const plannedBefore = z.union([
	z.object({
		targetDigest: z.string(),
		facts: factsField,
		instructions: z.array(z.string()),
		/** What a takeover does to what the resource holds, in the provider's words. */
		effect: z.string().optional(),
	}),
	z.object({ exists: z.literal(true) }),
	z.object({ taken: z.literal(true) }),
])
type PlannedBefore = z.infer<typeof plannedBefore>

const planOf = (c: RequestActionContext, input: CreateInput, resource?: string): Promise<PlanDeploymentNamespaceResponse> => {
	const asked: ProviderNamespacePlanInput = {
		id: input.namespaceId,
		env: input.env,
		preset: input.preset,
		...(input.exclusive === undefined ? {} : { exclusiveAppId: input.appId }),
		...(input.options === undefined ? {} : { options: input.options }),
	}
	return planNamespaceUseCase(c, asked, resource)
}

/** Whether a namespace or an environment here lives in the resource: a second one over it would take its proxy and databases. */
async function isTaken(c: RequestActionContext, resource: string): Promise<boolean> {
	const { registry } = c.repositories
	const holders = [...(await registry.listDeploymentNamespaces()), ...(await registry.listAppEnvsByProvider(c.provider.id))]
	return holders.some((row) => holdsResource(c.provider, row, resource))
}

async function admitNew(c: RequestActionContext, input: CreateInput, requester: AuthContext, resource?: string): Promise<void> {
	if (c.queue === undefined) fail(503, 'this Control has no queue to provision a namespace through')
	await planOf(c, input, resource)
	if ((await c.repositories.registry.getDeploymentNamespace(input.namespaceId)) === null) return
	fail(
		409,
		requester.can(CONTROL_ACTIONS.NAMESPACE_MANAGE)
			? 'deployment namespace already exists'
			: `this installation cannot create a deployment namespace ${input.namespaceId}: choose another id`,
	)
}

async function plannedBeforeOf(c: RequestActionContext, input: CreateInput, resource?: string): Promise<PlannedBefore> {
	if ((await c.repositories.registry.getDeploymentNamespace(input.namespaceId)) !== null) return { exists: true }
	const { namespace, presentation } = await planOf(c, input, resource)
	if (resource !== undefined && await isTaken(c, resource)) return { taken: true }
	return {
		targetDigest: jsonDigest(canonicalJson(namespace)),
		facts: presentation.facts.map(({ label, value }) => ({ label, value })),
		instructions: [...presentation.instructions],
		...(resource === undefined
			? {}
			: {
				effect: c.provider.namespaces?.operator?.adoption?.effect({ id: input.namespaceId, env: input.env, preset: input.preset })
					?? 'the provider does not say',
			}),
	}
}

function useCaseContext(c: RequestExecutionContext, execution: RequestExecution): NamespaceUseCaseContext {
	return {
		repositories: c.repositories,
		provider: c.provider,
		auth: c.auth,
		signal: execution.signal,
		queue: c.queue ?? fail(503, 'this Control has no queue to provision a namespace through'),
		...(c.namespaceProxyChanged === undefined ? {} : { namespaceProxyChanged: c.namespaceProxyChanged }),
	}
}

const started = (row: { readonly id: string; readonly env: string }): { [key: string]: JsonValue } => ({
	namespaceId: row.id,
	env: row.env,
	started: 'the provider prepares it now, which takes minutes; an application can be registered in it once it is ready',
})

/** Whether a fact still says what the page said, the id or state that a live resource adds in brackets at its end aside. */
const stillSays = (fact: ProviderNamespaceFact, said: string) =>
	(fact.resource === true ? fact.value.replace(/ \([^()]*\)$/, '') : fact.value) === said

/** The id is unique, so what stands under it is this request's namespace, or one somebody created in the same moment. */
async function followNew(c: RequestKindContext, input: CreateInput, before: PlannedBefore, resource?: string) {
	const row = await c.repositories.registry.getDeploymentNamespace(input.namespaceId)
	const operator = c.provider?.namespaces?.operator
	const adoption = operator?.adoption
	// Only what the page said is compared: the hosts of its applications are known later.
	const now = row === null || operator === undefined ? [] : operator.present(toProviderNamespace(row)).facts
	const other = 'facts' in before && before.facts.some((was) => {
		const same = now.filter((fact) => fact.label === was.label)
		// A takeover's page named the live resource itself.
		return same.length > 0 && !same.some((fact) => resource === undefined ? stillSays(fact, was.value) : fact.value === was.value)
	})
	if (
		row === null || other || row.env !== input.env || row.exclusive_app_id !== (input.exclusive === undefined ? null : input.appId)
		|| (resource !== undefined && adoption?.resourceOf(parseStoredEnvelope(row.provider_target_json, 'a stored provider target')) !== resource)
	) {
		return { state: 'failed' as const, error: 'the namespace was not created as asked; ask again if it is still needed' }
	}
	return {
		state: 'executed' as const,
		result: {
			namespaceId: row.id,
			env: row.env,
			warning: `A namespace ${row.id} exists now, but Control did not see the end of its creation. Check on its page that it is the one asked for; `
				+ 'reconcile it if it stays pending',
		},
	}
}

/** The texts an agent wrote into the plan: a fact that repeats one is shown as the agent's. */
function textsOf(value: JsonValue | undefined): string[] {
	if (typeof value === 'string') return [value]
	if (Array.isArray(value)) return value.flatMap(textsOf)
	return typeof value === 'object' && value !== null ? Object.values(value).flatMap(textsOf) : []
}

const said = (value: string, texts: readonly string[]) =>
	texts.some((text) => text !== '' && value.includes(text)) ? agentText(value) : ownText(value)

function describeNew(input: CreateInput, before: PlannedBefore | null, resource?: string): ApprovalRequestDescription {
	const summary = [ownText(
		`${resource === undefined ? 'Create' : 'Take over an existing resource of the provider as'} the deployment namespace ${input.namespaceId} `
			+ `for ${input.appId}@${input.env}`,
	)]
	const taken = resource === undefined ? [] : [{ label: 'Takes over', value: agentText(resource) }]
	if (before === null || !('targetDigest' in before)) {
		return {
			summary,
			facts: [
				...taken,
				{ label: 'Preset', value: agentText(input.preset) },
				...(input.options === undefined ? [] : [{ label: 'Options', value: agentText(JSON.stringify(input.options)) }]),
			],
		}
	}
	const texts = textsOf([...(resource === undefined ? [] : [resource]), input.options ?? {}])
	return {
		summary,
		facts: [
			...taken,
			...before.facts.map(({ label, value }) => ({ label, value: said(value, texts) })),
			{
				label: 'Who it is for',
				value: ownText(
					input.exclusive === undefined
						? `${input.appId}, and any other application whose ${input.env} environment is placed in it later: they share what it holds`
						: `${input.appId} alone`,
				),
			},
			{
				label: 'On approval',
				value: ownText(
					resource === undefined
						? 'the provider creates what the lines above name and runs the proxy of the namespace, and charges for it from then on. No application is deployed and nobody gains access'
						: `${before.effect}. Control checked neither its name nor what is in it: open it at the provider and check that it is the one you mean`,
				),
			},
			...(resource === undefined
				? [{
					label: 'If the id was used before',
					value: ownText(
						`the provider may still hold what a removed namespace ${input.namespaceId} left. Fabrika then takes it over, its databases and their data included, unless another namespace holds it by now`,
					),
				}]
				: []),
			{ label: 'Later', value: ownText('removing the namespace deletes nothing at the provider: an operator deletes it there') },
			...before.instructions.map((instruction) => ({ label: 'Left to do', value: said(instruction, texts) })),
		],
	}
}

const newNamespace = {
	category: 'registry',
	before: plannedBefore,
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	carriedOutBy: CARRIED_OUT_BY,
	precedesEnvironment: true,
	coordinates: ({ appId, env }: CreateInput) => ({ appId, env }),
} as const

export const createNamespaceKind = requestKind<CreateInput, PlannedBefore>({
	...newNamespace,
	kind: 'namespaces.create',
	input: createInput,
	admit: admitNew,
	captureBefore: plannedBeforeOf,
	execute: (c, input, execution) =>
		outcomeOf(async () => {
			const { namespace } = await planOf(c, input)
			return started(await createNamespaceUseCase(useCaseContext(c, execution), namespace))
		}),
	follow: (c, input, _execution, before) => followNew(c, input, before),
	describe: (input, before) => describeNew(input, before),
})

export const adoptNamespaceKind = requestKind<z.infer<typeof adoptInput>, PlannedBefore>({
	...newNamespace,
	kind: 'namespaces.adopt',
	input: adoptInput,
	admit: (c, input, requester) => admitNew(c, input, requester, input.resource),
	admitBefore: async (_input, before) => {
		if ('taken' in before) fail(409, 'this installation cannot take that resource over: it is in use here already')
	},
	captureBefore: (c, input) => plannedBeforeOf(c, input, input.resource),
	execute: (c, input, execution) =>
		outcomeOf(async () => {
			const { namespace } = await planOf(c, input, input.resource)
			// Two takeovers approved together hold different environments' leases, so this one decides between them.
			return claimingResource(c.repositories.registry.namespaceLocks(), execution.signal, async (lease) => {
				if (await isTaken(c, input.resource)) fail(409, 'the resource is in use here already, so it was not taken over')
				lease.assertHeld()
				return started(await adoptNamespaceUseCase(useCaseContext(c, execution), namespace.id, namespace))
			}).catch((cause: unknown) => {
				if (cause instanceof ProviderNamespaceError && cause.code === RESOURCE_CLAIM_BUSY) {
					fail(409, `${cause.message}, so nothing was taken over; ask again`)
				}
				throw cause
			})
		}),
	follow: (c, input, _execution, before) => followNew(c, input, before, input.resource),
	describe: (input, before) => describeNew(input, before, input.resource),
})

// ── A change of one that exists ───────────────────────────────────────────────

const updateInput = z.object({
	/** An application with this environment in the namespace. */
	appId: appIdField,
	env: envField,
	namespaceId: z.string().min(1),
	/** The fields of the provider's target that change: the provider accepts only what it changes in place. */
	change: z.record(jsonValueSchema),
})
type UpdateInput = z.infer<typeof updateInput>

const updateBefore = z.union([
	z.object({
		createdAt: z.number(),
		change: z.object({ field: z.string(), from: z.string().nullable(), to: z.string() }).nullable(),
		unconfirmed: z.boolean(),
		/** Every application whose environment is in it. */
		members: z.array(z.string()),
		facts: factsField,
		/** The facts once the change is made, by which an interrupted one is settled. */
		then: factsField,
	}),
	z.object({ gone: z.literal(true) }),
])
type UpdateBefore = z.infer<typeof updateBefore>

/** The namespace, where the application has its environment in it; an absent one and another's answer the same. */
async function namespaceOf(c: RequestKindContext, input: UpdateInput): Promise<DeploymentNamespaceRow | null> {
	const row = await c.repositories.registry.getDeploymentNamespace(input.namespaceId)
	const appEnv = await c.repositories.registry.getAppEnv(input.appId, input.env)
	return row !== null && appEnv !== null && appEnv.namespace_id === row.id ? row : null
}

/** The change as `namespaces.update` takes it, under the provider and version of the stored target. */
function requestedTarget(row: DeploymentNamespaceRow, input: UpdateInput): ProviderEnvelope {
	return { ...parseStoredEnvelope(row.provider_target_json, `target for namespace ${row.id}`), payload: input.change }
}

export const updateNamespaceKind = requestKind<UpdateInput, UpdateBefore>({
	kind: 'namespaces.update',
	category: 'registry',
	input: updateInput,
	before: updateBefore,
	coordinates: ({ appId, env }) => ({ appId, env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	carriedOutBy: CARRIED_OUT_BY,
	alsoReaches: (registry, { namespaceId }) => registry.listAppEnvsByNamespace(namespaceId),
	admit: async (c, input) => {
		if ((await namespaceOf(c, input)) === null) fail(404, `${input.appId}@${input.env} is in no deployment namespace ${input.namespaceId}`)
	},
	captureBefore: async (c, input) => {
		const placed = await namespaceOf(c, input)
		if (placed === null) return { gone: true }
		const { row, plan } = await plannedNamespaceUpdate(c, placed.id, { target: requestedTarget(placed, input) })
		const factsOf = (namespace: ProviderDeploymentNamespace) =>
			(c.provider.namespaces?.operator?.present(namespace).facts ?? []).map(({ label, value }) => ({ label, value }))
		return {
			createdAt: row.created_at,
			change: plan.change === null ? null : { ...plan.change },
			unconfirmed: isUnconfirmedNamespaceUpdate(row),
			members: await namespaceAppIds(c.repositories.registry, row.id),
			facts: factsOf(toProviderNamespace(row)),
			then: factsOf(plan.namespace),
		}
	},
	admitBefore: async (_input, before) => {
		if ('gone' in before) fail(409, 'the deployment namespace changed while it was asked for; ask again')
		if (before.unconfirmed) fail(409, 'an earlier update of the deployment namespace is not confirmed: a person who manages it finishes that one first')
		if (before.change === null) fail(409, 'the deployment namespace is so already; nothing to approve')
	},
	execute: async (c, input, execution, before) => {
		if ('gone' in before || before.change === null) return { state: 'failed', error: 'there is nothing to change' }
		const approved = { createdAt: before.createdAt, change: before.change, members: before.members }
		const placed = await namespaceOf(c, input)
		if (placed === null) return { state: 'failed', error: 'the deployment namespace it was to change is gone' }
		const outcome = await outcomeOf(async () => {
			const updated = await updateNamespaceUseCase(useCaseContext(c, execution), placed.id, { target: requestedTarget(placed, input) }, approved)
			return { namespaceId: updated.id, state: updated.state }
		})
		// A refusal after the provider was called leaves the update unconfirmed: what it did is not known yet.
		if (outcome.state === 'failed') {
			const row = await c.repositories.registry.getDeploymentNamespace(input.namespaceId)
			if (row !== null && isUnconfirmedNamespaceUpdate(row)) throw new Error('the update is not confirmed')
		}
		return outcome
	},
	follow: async (c, input, _execution, before) => {
		const row = await c.repositories.registry.getDeploymentNamespace(input.namespaceId)
		if (row === null || 'gone' in before || before.change === null || row.created_at !== before.createdAt) {
			return { state: 'failed', error: 'the deployment namespace it was to change is gone' }
		}
		const operator = c.provider?.namespaces?.operator
		const changed = before.then.filter((fact) => !before.facts.some((was) => was.label === fact.label && was.value === fact.value))
		if (isUnconfirmedNamespaceUpdate(row) || operator === undefined || changed.length === 0) return { state: 'unknown' }
		const now = operator.present(toProviderNamespace(row)).facts
		return changed.every((fact) => now.some((is) => is.label === fact.label && is.value === fact.value))
			? {
				state: 'executed',
				result: {
					namespaceId: row.id,
					state: row.state,
					...(row.state === 'ready'
						? {}
						: {
							warning: `The change is stored, and the namespace is ${row.state}, not ready yet. Reconcile ${row.id} on its page if it stays so`,
						}),
				},
			}
			: { state: 'failed', error: 'the change is not in effect: it did not apply, or a later one replaced it; ask again if it is still needed' }
	},
	describe: (input, before) => {
		const summary = [ownText(`Change the deployment namespace ${input.namespaceId}, asked for ${input.appId}@${input.env}`)]
		if (before === null || 'gone' in before) return { summary, facts: [{ label: 'Asked', value: agentText(JSON.stringify(input.change)) }] }
		return {
			summary,
			facts: [
				{
					label: 'Change',
					value: ownText(before.change === null ? 'none' : `${before.change.field}: from ${before.change.from ?? 'none'} to ${before.change.to}`),
				},
				{ label: 'Applications it reaches', value: ownText(before.members.join(', ')) },
				{
					label: 'On approval',
					value: ownText(
						'the provider changes it in place. A new proxy source rebuilds the proxy every one of these applications is reached through; '
							+ 'a change of a shared database may interrupt it for all of them, and may cost more',
					),
				},
				...before.facts.map(({ label, value }) => ({ label: `Now: ${label}`, value: ownText(value) })),
			],
		}
	},
})
