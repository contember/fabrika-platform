// A template deployed into a resource group (`Microsoft.Resources/deployments`), as the operator's command applies the
// platform's templates with the operator's own token. Control deploys no template.
//
// - **Incremental, always**: what the group holds beside the template stays. `Complete` would delete it, the database
//   with it.
// - **One name for one template**, so a run finds the deployment an earlier one left. Azure refuses a second deployment
//   of a name still running, so one found running is waited for and its result dropped, and then this run's own starts:
//   the earlier one may be of an older template.
// - **This run's deployment is told by its correlation id.** One that changes while it is waited for is somebody else's,
//   and the run stops instead of taking its result.
// - **A failure is its error codes alone**, the nested ones too. Azure's messages can quote what was sent, so the error
//   names the deployment, whose messages the operator reads in the portal.
//
// A lost answer to the `PUT` fails the run. Running it again is safe: it waits for the deployment that started, if one
// did, and deploys once more.
//
// UNVERIFIED, from Microsoft's REST reference and never called: the states a deployment passes through (any but the
// three final ones is read as running), and that a deployment's correlation id stays the same from the `PUT`'s answer on.

import { z } from 'zod'
import type { AzureGroupTemplate } from '../installation/group-template'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope, AzureError, isNotFound } from './arm'

export const DEPLOYMENTS_API_VERSION = '2025-04-01'
export const DEPLOYMENT_POLL_MS = 10_000

const NAME = /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/
const CODE = /^[A-Za-z][A-Za-z0-9_.]{0,127}$/
/** How deep and how many of an error's nested codes are read. */
const MAX_ERROR_DEPTH = 6
const MAX_ERROR_CODES = 8

const answerSchema = z.object({
	properties: z.object({
		provisioningState: z.string().min(1).max(64),
		correlationId: z.string().min(1).max(128),
		error: z.unknown().optional(),
	}),
})
type Deployment = z.infer<typeof answerSchema>['properties']

export interface DeployInput {
	readonly name: string
	/** One without parameters: a template with some is refused, because this client takes no values for them. */
	readonly template: AzureGroupTemplate
	/** How long this run's deployment, and before it one found running, is each waited for. */
	readonly timeoutMs: number
	readonly signal?: AbortSignal
}

export interface DeploymentsClient {
	/** Deploys `template` into the group and waits for it to succeed. Throws an `AzureError` when it does not. */
	deploy(input: DeployInput): Promise<void>
}

export interface DeploymentsOptions extends ArmClientOptions {
	readonly sleep?: (ms: number) => Promise<void>
	readonly now?: () => number
}

/** The codes of an error and of the ones inside it, outermost first, each once; one of another form is left out. */
function errorCodes(error: unknown): readonly string[] {
	const codes = new Set<string>()
	const visit = (value: unknown, depth: number): void => {
		if (typeof value !== 'object' || value === null || depth > MAX_ERROR_DEPTH || codes.size >= MAX_ERROR_CODES) return
		const code: unknown = Reflect.get(value, 'code')
		if (typeof code === 'string' && CODE.test(code)) codes.add(code)
		const details: unknown = Reflect.get(value, 'details')
		if (Array.isArray(details)) { for (const detail of details) visit(detail, depth + 1) }
	}
	visit(error, 0)
	return [...codes]
}

const isFinal = (deployment: Deployment): boolean => ['Succeeded', 'Failed', 'Canceled'].includes(deployment.provisioningState)

export function deploymentsClient(options: DeploymentsOptions, scope: ArmScope): DeploymentsClient {
	const arm = armClient(options)
	const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms))
	const now = options.now ?? Date.now
	const read = async (path: string, signal?: AbortSignal): Promise<Deployment> =>
		(await arm.call('Deployments.Get', { method: 'GET', path, apiVersion: DEPLOYMENTS_API_VERSION }, answerSchema, signal)).value.properties

	/** The deployment once it is final. A read that failed for a moment is repeated; one that lasts ends at the deadline. */
	const finished = async (path: string, first: Deployment, input: DeployInput): Promise<Deployment> => {
		const deadline = now() + input.timeoutMs
		let current = first
		while (!isFinal(current)) {
			if (now() >= deadline) throw new AzureError('Deployments.Wait', 'timeout', 0, null, true, input.name)
			await sleep(DEPLOYMENT_POLL_MS)
			try {
				current = await read(path, input.signal)
			} catch (error) {
				if (error instanceof AzureError && error.retryable) continue
				throw error
			}
			if (current.correlationId !== first.correlationId) {
				throw new AzureError('Deployments.Wait', 'replaced', 0, null, false, `another run deploys ${input.name}`)
			}
		}
		return current
	}

	return {
		async deploy(input) {
			if (!NAME.test(input.name)) throw new Error("Azure deployments: the deployment's name is not one")
			// A credential written into the template in place of its parameter would stay in the deployment's history.
			if (Object.keys(input.template.parameters).length > 0) throw new Error(`Azure deployments: ${input.name}'s template takes parameters`)
			const path = armResourcePath(scope, 'Microsoft.Resources', ['deployments', input.name])
			try {
				await finished(path, await read(path, input.signal), input)
			} catch (error) {
				if (!isNotFound(error)) throw error
			}
			const request = {
				method: 'PUT',
				path,
				apiVersion: DEPLOYMENTS_API_VERSION,
				body: { properties: { mode: 'Incremental', template: input.template, parameters: {} } },
			} as const
			const started = await arm.call('Deployments.CreateOrUpdate', request, answerSchema, input.signal)
			const result = await finished(path, started.value.properties, input)
			if (result.provisioningState !== 'Succeeded') {
				const codes = errorCodes(result.error)
				const code = result.provisioningState === 'Canceled' ? 'canceled' : 'failed'
				throw new AzureError('Deployments.Wait', code, 0, null, false, `${input.name}: ${codes.length === 0 ? 'no code' : codes.join(', ')}`)
			}
		},
	}
}
