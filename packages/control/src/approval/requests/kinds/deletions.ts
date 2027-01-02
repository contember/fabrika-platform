// The deletion of an application environment, and of an application with all of them, as requests (ADR-0083 §8; ADR-0050
// §4). Each is a request of its own, never a step of another, and deciding it always takes a passkey. It executes through
// the console's own use case as the approver, under the leases the execution holds and records its outcome by.

import type { AuthContext } from '@fabrika/auth'
import { ALL_ENVIRONMENTS, type ApprovalRequestDescription, CONTROL_ACTIONS } from '@fabrika/control-contract'
import { z } from 'zod'
import { ControlApiError, fail } from '../../../api/domain'
import { assertNoDevSandboxes, assertNoExclusiveNamespace, deleteAppUseCase } from '../../../api/registry/apps'
import { deleteAppEnvUseCase } from '../../../api/registry/environments'
import { assertRemovable } from '../../../api/registry/provider-removal'
import type { AppEnvRow } from '../../../db'
import { appScope } from '../../../iam'
import { requestKind, type RequestKindContext, type RequestKindDefinition } from '../kind'
import { nowSeconds } from './access'
import { appIdField, envField, outcomeOf, ownText, registryContext } from './shared'

/** What goes with one environment, and what Control can no longer do about what stays. */
const environmentBefore = z.object({
	env: z.string(),
	generation: z.number(),
	createdAt: z.number(),
	protected: z.boolean(),
	domain: z.string().nullable(),
	/** The deployment namespace whose proxy routes to it, which ends with the deletion; null where none does. */
	routedBy: z.string().nullable(),
	/** Whether a deploy of it ever published: it may serve. */
	deployed: z.boolean(),
	secrets: z.array(z.string()),
	variables: z.array(z.string()),
	/** Whether Control lists a backup of it; not which, or the next one would close the request. */
	backups: z.boolean(),
	/** The resource names it holds: while one still exists at the provider, nothing is deleted. */
	claims: z.array(z.object({ namespaceId: z.string(), key: z.string() })),
	/** What its move into a data jurisdiction left outside it (ADR-0113 §5). */
	moved: z.object({ jurisdiction: z.string(), objects: z.array(z.string()), bucket: z.string() }).nullable(),
})
type EnvironmentBefore = z.infer<typeof environmentBefore>

async function environmentBeforeOf(c: RequestKindContext, row: AppEnvRow): Promise<EnvironmentBefore> {
	const { registry, backups, relocations, originalErasures, applicationObjects } = c.repositories
	const { app_id: appId, env } = row
	const [secrets, variables, backup, claims, move, erasure, objects] = await Promise.all([
		registry.listAppSecrets(appId),
		registry.listAppVars(appId),
		backups.listForEnvironment(appId, env, { limit: 1 }),
		registry.listNamespaceResourceClaimsForApp(appId, env),
		relocations.latestMove(appId, env),
		originalErasures.latest(appId, env),
		applicationObjects.get(appId, env),
	])
	const own = (of: readonly { readonly env: string | null; readonly name: string }[]) =>
		of.filter((entry) => entry.env === env).map(({ name }) => name).sort()
	const jurisdiction = objects?.jurisdiction ?? null
	return {
		env,
		generation: row.generation,
		createdAt: row.created_at,
		protected: row.protected === 1,
		domain: row.domain,
		routedBy: row.namespace_id,
		deployed: row.published_run_id !== null,
		secrets: own(secrets),
		variables: own(variables),
		backups: backup.length > 0,
		claims: claims.map((claim) => ({ namespaceId: claim.namespace_id, key: claim.resource_key })),
		// An erasure that succeeded left nothing of its move outside.
		moved: move === null || jurisdiction === null || (erasure?.state === 'succeeded' && erasure.operation_id === move.operation_id)
			? null
			: { jurisdiction, objects: (move.source_objects ?? '').split(',').filter((name) => name !== ''), bucket: move.source_bucket },
	}
}

const listed = (names: readonly string[]): string => names.length === 0 ? 'none' : names.join(', ')

/** What one environment loses, each label naming it where the request deletes several. */
function environmentFacts(appId: string, before: EnvironmentBefore, named: boolean): ApprovalRequestDescription['facts'] {
	const label = (text: string): string => named ? `${before.env}: ${text}` : text
	return [
		{
			label: label('Environment'),
			value: ownText(
				`${before.protected ? 'protected' : 'not protected'}, ${before.deployed ? 'deployed' : 'never deployed'}, `
					+ `${before.domain === null ? 'without a domain of its own' : `at ${before.domain}`}`,
			),
		},
		...(before.routedBy !== null
			? [{
				label: label('Stops being served'),
				value: ownText(
					before.domain === null ? "the platform's proxy no longer routes to it" : `${before.domain} no longer reaches it through the platform`,
				),
			}]
			: []),
		...(before.claims.length === 0 ? [] : [{
			label: label('Resource names it frees'),
			value: ownText(
				`${before.claims.map(({ namespaceId, key }) => `${key} in ${namespaceId}`).join(', ')}; `
					+ 'while the provider still has one of them, nothing is deleted',
			),
		}]),
	]
}

/** What cannot be done any more once `before` is deleted. */
function environmentWarnings(appId: string, before: EnvironmentBefore): ApprovalRequestDescription['facts'][number]['value'][] {
	const at = `${appId}@${before.env}`
	return [
		...(before.backups ? [ownText(`Control forgets the backups of ${at}: nothing in Fabrika can restore one of them afterwards`)] : []),
		...(before.moved === null ? [] : [ownText(
			`The move of ${at} into ${before.moved.jurisdiction} left its original data outside: object ${listed(before.moved.objects)} and bucket `
				+ `${before.moved.bucket}. Once the environment is deleted, no command of Fabrika can erase them`,
		)]),
	]
}

const GOES = 'its settings, the keys and credentials the platform handed it and its list of backups (the backup files stay in storage)'

/** An audit entry the committed deletion could not record: the person who approved it hears of it. */
const warned = (warning: string | undefined): Record<string, string> => (warning === undefined ? {} : { warning })

/** What the person is told of a deletion that committed while its end, the publication of the proxies included, was lost. */
function unseenEnd(environments: readonly EnvironmentBefore[]): Record<string, string> {
	const namespaces = [...new Set(environments.flatMap(({ routedBy }) => (routedBy === null ? [] : [routedBy])))].sort()
	return warned(
		'It was deleted, but Control did not see the end of it. What the provider kept was not recorded: check there for a credential of it, '
			+ 'such as a Hyperdrive config'
			+ (namespaces.length === 0 ? '' : `. The proxy may still route to it: reconcile the deployment namespace ${namespaces.join(', ')}`),
	)
}

const IRREVERSIBLE = ownText('This cannot be undone')

const STAYS = {
	label: 'Stays at the provider',
	value: ownText(
		'Fabrika deletes no Worker, service, database or stored file: what still runs there keeps running, with its data, until an operator '
			+ 'deletes it, even where the platform no longer routes to it. It removes only a credential of its own there, such as a Hyperdrive config, and only once its Workers are gone',
	),
}

const accessStays = (app: string) => ({
	label: 'Stays in IAM',
	value: ownText(`roles, keys and invitations given at ${app}: they count again if an application of this name comes back`),
})

/** Who may ask for a deletion and who carries it out, the same for both kinds. */
const SHARED = {
	category: 'registry',
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	carriedOutBy: [{ action: CONTROL_ACTIONS.APP_MANAGE, at: 'app' }],
	alwaysPasskey: true,
	resultToApprover: true,
} as const satisfies Partial<RequestKindDefinition<never, never>>

/** Seconds: more than the clocks of Control and its database differ by. */
const SETTLED_AFTER = 10

/**
 * Refuse when asked what a deletion would refuse after a person confirmed it. What holds it is named only to a requester
 * who may manage the application: one who may only ask learns that something does.
 */
async function admitDeletion(requester: AuthContext, appId: string, refuse: () => Promise<void>): Promise<void> {
	try {
		await refuse()
	} catch (cause) {
		if (!(cause instanceof ControlApiError) || cause.httpStatus !== 409 || requester.can(CONTROL_ACTIONS.APP_MANAGE, appScope(appId))) throw cause
		fail(
			409,
			'it cannot be deleted now: something of it still runs or exists at the provider, a deploy run, a workspace or a namespace still needs it, '
				+ `or it was registered less than ${SETTLED_AFTER} seconds ago; who manages the application can see which`,
		)
	}
}

/**
 * A creation time, in whole seconds, tells what the page shows from what takes its name later: only once that second is
 * past, so nothing registered just now is deleted by request.
 */
function assertSettled(requester: AuthContext, appId: string, what: string, captured: readonly { readonly createdAt: number }[]): Promise<void> {
	return admitDeletion(requester, appId, async () => {
		if (captured.some(({ createdAt }) => createdAt > nowSeconds() - SETTLED_AFTER)) {
			fail(409, `${what} was registered a moment ago; ask again in ${SETTLED_AFTER} seconds`)
		}
	})
}

const generationsOf = (environments: readonly EnvironmentBefore[]): Record<string, number> =>
	Object.fromEntries(environments.map(({ env, generation }) => [env, generation]))

const NOT_DELETED = 'it was not deleted, though what it holds at the provider may be gone already; ask again'

const deleteEnvInput = z.object({ appId: appIdField, env: envField })

export const deleteAppEnvKind = requestKind<z.infer<typeof deleteEnvInput>, EnvironmentBefore>({
	...SHARED,
	kind: 'apps.environments.delete',
	input: deleteEnvInput,
	before: environmentBefore,
	coordinates: (input) => input,
	admit: async (c, { appId, env }, requester) => {
		const row = await c.repositories.registry.getAppEnv(appId, env) ?? fail(404, 'app env not found')
		await admitDeletion(requester, appId, async () => {
			await assertNoDevSandboxes(c, [row])
			await assertRemovable(c, [row])
		})
	},
	admitBefore: ({ appId }, before, requester) => assertSettled(requester, appId, 'the environment', [before]),
	captureBefore: async (c, { appId, env }) =>
		environmentBeforeOf(c, await c.repositories.registry.getAppEnv(appId, env) ?? fail(404, 'app env not found')),
	execute: (c, { appId, env }, execution, before) =>
		outcomeOf(async () => {
			const { removed = [], kept = [], released = [], warning } = await deleteAppEnvUseCase(registryContext(c, execution), appId, env, {
				lease: execution.lease,
				generations: generationsOf([before]),
			})
			return { appId, env, removed: [...removed], kept: [...kept], released: released.flatMap(({ resourceKeys }) => resourceKeys), ...warned(warning) }
		}),
	follow: async (c, { appId, env }, _execution, before) => {
		const row = await c.repositories.registry.getAppEnv(appId, env)
		return row !== null && row.created_at === before.createdAt
			? { state: 'failed', error: NOT_DELETED }
			: { state: 'executed', result: { appId, env, ...unseenEnd([before]) } }
	},
	describe: ({ appId, env }, before) => ({
		summary: [ownText(`Delete the environment ${appId}@${env}`)],
		facts: before === null ? [] : [
			...environmentFacts(appId, before, false),
			{ label: 'Goes with it', value: ownText(`${GOES}, and workspaces of it that hold no sandbox`) },
			{
				label: 'Stays in Control',
				value: ownText(`its deploy history, its secrets (${listed(before.secrets)}) and its variables (${listed(before.variables)})`),
			},
			STAYS,
			accessStays(`${appId}@${env}`),
			{
				label: 'If it comes back',
				value: ownText(
					'an environment of this name starts with those secrets and variables, and with the protection and approval modes this one has now',
				),
			},
		],
		warnings: [IRREVERSIBLE, ...(before === null ? [] : environmentWarnings(appId, before))],
	}),
})

const deleteAppInput = z.object({ appId: appIdField })

const applicationBefore = z.object({
	createdAt: z.number(),
	repoUrl: z.string(),
	environments: z.array(environmentBefore),
	/** Every one the application has, each with its environment, one it no longer has included. */
	secrets: z.array(z.string()),
	variables: z.array(z.string()),
})

export const deleteAppKind = requestKind<z.infer<typeof deleteAppInput>, z.infer<typeof applicationBefore>>({
	...SHARED,
	kind: 'apps.delete',
	input: deleteAppInput,
	before: applicationBefore,
	coordinates: ({ appId }) => ({ appId, env: ALL_ENVIRONMENTS }),
	admit: async (c, { appId }, requester) => {
		const rows = await c.repositories.registry.listAppEnvs(appId)
		await admitDeletion(requester, appId, async () => {
			await assertNoExclusiveNamespace(c, appId)
			await assertNoDevSandboxes(c, rows)
			await assertRemovable(c, rows)
		})
	},
	admitBefore: ({ appId }, before, requester) =>
		assertSettled(requester, appId, 'the application, or an environment of it,', [before, ...before.environments]),
	captureBefore: async (c, { appId }) => {
		const { registry } = c.repositories
		const app = await registry.getApp(appId) ?? fail(404, 'app not found')
		const [rows, secrets, variables] = await Promise.all([registry.listAppEnvs(appId), registry.listAppSecrets(appId), registry.listAppVars(appId)])
		const named = (of: readonly { readonly env: string | null; readonly name: string }[]) =>
			of.map(({ env, name }) => (env === null ? name : `${name} (${env})`)).sort()
		return {
			createdAt: app.created_at,
			repoUrl: app.repo_url,
			environments: (await Promise.all(rows.map((row) => environmentBeforeOf(c, row)))).sort((a, b) => (a.env < b.env ? -1 : 1)),
			secrets: named(secrets),
			variables: named(variables),
		}
	},
	execute: (c, { appId }, execution, before) =>
		outcomeOf(async () => {
			const { removed = [], kept = [], warning } = await deleteAppUseCase(registryContext(c, execution), appId, {
				lease: execution.lease,
				generations: generationsOf(before.environments),
				createdAt: before.createdAt,
				repoUrl: before.repoUrl,
			})
			return { appId, removed: [...removed], kept: [...kept], ...warned(warning) }
		}),
	follow: async (c, { appId }, _execution, before) => {
		const app = await c.repositories.registry.getApp(appId)
		return app !== null && app.created_at === before.createdAt
			? { state: 'failed', error: NOT_DELETED }
			: { state: 'executed', result: { appId, ...unseenEnd(before.environments) } }
	},
	describe: ({ appId }, before) => ({
		summary: [ownText(`Delete the application ${appId} with every environment it has`)],
		facts: before === null ? [] : [
			{ label: 'Repository', value: ownText(`${before.repoUrl}, which stays`) },
			{ label: 'Goes with it', value: ownText(`its deploy history, its workspaces, and of each environment ${GOES}`) },
			{ label: 'Secrets it loses', value: ownText(`${listed(before.secrets)}. A value the provider keeps stays there`) },
			{ label: 'Variables it loses', value: ownText(listed(before.variables)) },
			...before.environments.flatMap((environment) => environmentFacts(appId, environment, true)),
			STAYS,
			accessStays(appId),
			...(before.environments.length === 0 ? [] : [{
				label: 'If it comes back',
				value: ownText('an environment of one of these names starts with the protection and approval modes it has now'),
			}]),
		],
		warnings: [IRREVERSIBLE, ...(before === null ? [] : before.environments.flatMap((environment) => environmentWarnings(appId, environment)))],
	}),
})
