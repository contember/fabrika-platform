// The registration of an application with its first environment (ADR-0083 §8): what an agent prepares and a person
// confirms. It takes the procedure's whole body and binds that neither exists yet, the protection the environment starts
// with, what the provider says the registration creates, and where the source is read from: the repository, its GitHub
// connection and its default branch. Asking takes `access.request` at the application's id, which a grant can name
// before the application exists; carrying it out takes global `app.manage`, of the person who approves. What Control
// read of the repository is shown to that person only, never to the requester.

import type { AuthContext } from '@fabrika/auth'
import { type ApprovalRequestDescription, CONTROL_ACTIONS, type RegisterAppRequest } from '@fabrika/control-contract'
import type { ControlProvider, ProviderEnvelope } from '@fabrika/provider-contract'
import { z } from 'zod'
import { ControlApiError, fail } from '../../../api/domain'
import { parseStoredEnvelope, providerEnvelopeSchema } from '../../../api/provider-envelope'
import { toProviderApp } from '../../../api/registry/environments'
import {
	assertNewApplication,
	normalizeRegistration,
	planRegistration,
	registerAppUseCase,
	type RegistrationSource,
	resolveRegistrationNamespace,
	resolveRegistrationSource,
} from '../../../api/registry/registration'
import { canonicalOrigin, triggerRefInput } from '../../../api/registry/validation'
import { appEnvCrossOrigins, type AppEnvRow, type AppRow } from '../../../db'
import { normalizeRepoUrl } from '../../../github/triggers/push-event'
import {
	type RequestActionContext,
	type RequestExecution,
	type RequestExecutionContext,
	requestKind,
	type RequestKindContext,
	type RequestOutcome,
} from '../kind'
import {
	type AbsentBefore,
	absentBefore,
	absentBeforeOf,
	afterCreation,
	envelopeDigest,
	environmentFacts,
	environmentRaw,
	fieldsOf,
} from './registry'
import { agentText, envField, newName, observed, outcomeOf, ownText, registryContext, shown } from './shared'

const SOURCE_READ_TIMEOUT_MS = 30_000

/** The procedure's body (`control-rpc.ts`), read without `.strict()` so a stored row parses again. */
export const registrationInput = z.object({
	id: newName,
	repoUrl: z.string().min(1),
	env: envField.pipe(newName),
	domain: z.string().nullable().optional(),
	publicOrigin: z.string().nullable().optional(),
	crossOrigins: z.array(z.string()).optional(),
	triggerRef: z.string().nullable().optional(),
	namespaceId: z.string().nullable().optional(),
	target: providerEnvelopeSchema,
	artifact: providerEnvelopeSchema,
	defaultBranch: z.string().optional(),
	workerDir: z.string().nullable().optional(),
	buildCmd: z.string().nullable().optional(),
	configPath: z.string().nullable().optional(),
	githubInstallationId: z.number().int().nonnegative().nullable().optional(),
	resolveInstallationId: z.boolean().optional(),
})
export type RegistrationInput = z.infer<typeof registrationInput>

/** An application that exists by now has no source to bind: its before-state only differs from every one a request holds. */
/** What a registration binds: that neither exists, the protection it starts with and where its source is read from. */
export const newRegistration = absentBefore.extend({
	source: z.object({
		repoUrl: z.string(),
		defaultBranch: z.string(),
		githubConnectionId: z.string().nullable(),
		githubInstallationId: z.number().nullable(),
		ownerConnection: z.object({ connectionId: z.string(), installationId: z.number() }).nullable(),
	}),
})

const registrationBefore = z.union([newRegistration, z.object({ exists: z.literal(true) })])
export type RegistrationBefore = z.infer<typeof registrationBefore>

/**
 * Where the source is read from now. A failure says only that it could not be read, for one who holds no global
 * `app.manage`: a reason would tell a requester which repositories the installation reaches.
 */
async function sourceOf(c: RequestActionContext, input: RegisterAppRequest, requester: AuthContext | null): Promise<RegistrationSource> {
	try {
		return await resolveRegistrationSource({
			repositories: c.repositories,
			provider: c.provider,
			signal: AbortSignal.timeout(SOURCE_READ_TIMEOUT_MS),
			...(c.commits === undefined ? {} : { commits: c.commits }),
		}, input)
	} catch (cause) {
		if (requester?.can(CONTROL_ACTIONS.APP_MANAGE) === true) throw cause
		console.warn(`registration request of ${input.id}: its source could not be read (${cause instanceof ControlApiError ? cause.httpStatus : 'error'})`)
		fail(
			409,
			`this installation cannot read ${input.repoUrl} as asked, so it cannot register it; a person who administers applications checks the `
				+ 'repository and its GitHub connection in the console (Settings → Source)',
		)
	}
}

/** A provider that prepares stores both as they were sent until it has: its own normalization may refuse such a target. */
function awaitsPreparation(provider: ControlProvider, appEnv: AppEnvRow, input: RegistrationInput): boolean {
	return provider.namespaces?.prepareRegistration !== undefined && fieldsOf(appEnv).target === envelopeDigest(input.target)
}

/**
 * Whether the environment holds the artifact the request names, and the target where the provider stores it as sent
 * rather than preparing one; both as the provider normalizes them.
 */
async function storesEnvelopesOf(
	repositories: RequestActionContext['repositories'],
	provider: ControlProvider,
	app: AppRow,
	appEnv: AppEnvRow,
	input: RegistrationInput,
): Promise<boolean> {
	if (awaitsPreparation(provider, appEnv, input)) return fieldsOf(appEnv).artifact === envelopeDigest(input.artifact)
	const namespace = await resolveRegistrationNamespace({ repositories, provider }, appEnv.namespace_id, app.id, appEnv.env, appEnv)
	const where = `app env ${app.id}/${appEnv.env}`
	const normalized = (target: ProviderEnvelope, artifact: ProviderEnvelope) =>
		normalizeRegistration(provider, toProviderApp(app), {
			appId: app.id,
			env: appEnv.env,
			...(namespace === undefined ? {} : { namespace }),
			target,
			artifact,
		}).environment
	const storedTarget = parseStoredEnvelope(appEnv.provider_target_json, `${where} target`)
	const stored = normalized(storedTarget, parseStoredEnvelope(appEnv.provider_artifact_json, `${where} artifact`))
	const asked = normalized(provider.namespaces?.prepareRegistration === undefined ? input.target : storedTarget, input.artifact)
	return envelopeDigest(stored.artifact) === envelopeDigest(asked.artifact) && envelopeDigest(stored.target) === envelopeDigest(asked.target)
}

/** Refuse, when it is asked for, a registration that would only fail, telling a requester no more than they may know. */
export async function admitRegistration(c: RequestActionContext, input: RegistrationInput, requester: AuthContext): Promise<void> {
	await assertNewApplication(c, input)
	const source = await sourceOf(c, input, requester)
	try {
		await planRegistration(c, input, source)
	} catch (cause) {
		if (requester.can(CONTROL_ACTIONS.APP_MANAGE) || !(cause instanceof ControlApiError) || cause.httpStatus === 400) throw cause
		// Each of these refusals tells what else the installation holds: an application, a namespace, a domain.
		fail(
			409,
			'this installation cannot register it as asked: its domain or target is taken, or it cannot use the deployment namespace it names; '
				+ 'a person who administers applications can tell which',
		)
	}
}

export async function registrationBeforeOf(c: RequestActionContext, input: RegistrationInput): Promise<RegistrationBefore> {
	if ((await c.repositories.registry.getApp(input.id)) !== null) return { exists: true }
	return { ...(await absentBeforeOf(c, { appId: input.id, env: input.env, artifact: input.artifact })), source: await sourceOf(c, input, null) }
}

export async function executeRegistration(
	c: RequestExecutionContext,
	input: RegistrationInput,
	execution: RequestExecution,
	before: RegistrationBefore,
): Promise<RequestOutcome> {
	if ('exists' in before) return { state: 'failed', error: 'an app with this id already exists' }
	try {
		return await outcomeOf(async () => {
			const { app, env } = await registerAppUseCase(registryContext(c, execution), input, { source: before.source, lease: execution.lease })
			return { appId: app.id, env: env.env, domain: env.domain, publicOrigin: env.publicOrigin, triggerRef: env.triggerRef }
		})
	} catch (cause) {
		// A provider that could not prepare it has the registration taken back, so the outcome is known.
		if (cause instanceof ControlApiError && (await c.repositories.registry.getApp(input.id)) === null) return { state: 'failed', error: cause.message }
		throw cause
	}
}

/** Whether the rows are the registration this request makes, field by field. */
export async function isRegisteredAs(
	c: RequestKindContext,
	input: RegistrationInput,
	before: z.infer<typeof newRegistration>,
	app: AppRow,
	appEnv: AppEnvRow,
): Promise<boolean> {
	if (c.provider === undefined) return false
	return app.repo_url === before.source.repoUrl
		&& app.default_branch === before.source.defaultBranch
		&& app.github_connection_id === before.source.githubConnectionId
		&& app.github_installation_id === before.source.githubInstallationId
		&& (app.worker_dir ?? null) === (input.workerDir ?? null)
		&& (app.build_cmd ?? null) === (input.buildCmd ?? null)
		&& (app.config_path ?? null) === (input.configPath ?? null)
		&& appEnv.domain === (input.domain ?? null)
		&& appEnv.trigger_ref === triggerRefInput(input.triggerRef)
		&& appEnv.public_origin === canonicalOrigin(input.publicOrigin, null)
		&& appEnv.namespace_id === (input.namespaceId ?? null)
		&& JSON.stringify(appEnvCrossOrigins(appEnv)) === JSON.stringify(input.crossOrigins ?? [])
		&& await storesEnvelopesOf(c.repositories, c.provider, app, appEnv, input)
}

/**
 * The application's id is unique, so what stands under it is this registration or another that came first. A failed
 * preparation takes its rows back; one cut off in the middle leaves them as they were asked.
 */
export async function followRegistration(
	c: RequestKindContext,
	input: RegistrationInput,
	before: RegistrationBefore,
): Promise<RequestOutcome | { readonly state: 'unknown' }> {
	const app = await c.repositories.registry.getApp(input.id)
	const appEnv = await c.repositories.registry.getAppEnv(input.id, input.env)
	if (app !== null && appEnv === null) {
		return {
			state: 'failed',
			error: `the application ${input.id} is registered without its environment ${input.env}: ask for the environment (apps.environments.put)`,
		}
	}
	if (app === null || appEnv === null || 'exists' in before) return observed(false, null)
	if (c.provider === undefined) return { state: 'unknown' }
	if (!(await isRegisteredAs(c, input, before, app, appEnv))) {
		return { state: 'failed', error: `another registration of ${input.id} came first; this one is not in effect` }
	}
	if (awaitsPreparation(c.provider, appEnv, input)) {
		return {
			state: 'failed',
			error: 'the application is registered, but the provider may not have created its services: '
				+ 'ask for the environment again (apps.environments.put), which prepares them',
		}
	}
	return observed(true, { appId: input.id, env: input.env })
}

/** What the page shows of the registration; `onApproval` is the sentence on what approving does and leaves undone. */
export function registrationFacts(
	input: RegistrationInput,
	before: RegistrationBefore | null,
	onApproval: (starting: AbsentBefore['starting']) => string,
): ApprovalRequestDescription['facts'] {
	const built = [
		{ label: 'Repository', value: agentText(normalizeRepoUrl(input.repoUrl)) },
		...(input.workerDir === undefined || input.workerDir === null ? [] : [{ label: 'Worker directory', value: agentText(input.workerDir) }]),
		...(input.buildCmd === undefined || input.buildCmd === null ? [] : [{ label: 'Build command', value: agentText(input.buildCmd) }]),
		...(input.configPath === undefined || input.configPath === null ? [] : [{ label: 'Config path', value: agentText(input.configPath) }]),
	]
	if (before === null || 'exists' in before) return [...built, { label: 'Domain', value: agentText(shown(input.domain ?? null)) }]
	const source = before.source
	return [
		...built,
		{
			label: 'Read through',
			value: ownText(
				source.githubConnectionId !== null
					? `the GitHub connection of its owner, installation ${source.githubInstallationId ?? 'unknown'}`
					: source.ownerConnection !== null
					? `no connection of its own: each deploy uses its owner's GitHub connection, now installation ${source.ownerConnection.installationId}`
					: 'no connection: as a public repository',
			),
		},
		{
			label: 'Default branch',
			value: input.defaultBranch === undefined ? ownText(`${source.defaultBranch}, as the repository names it`) : agentText(source.defaultBranch),
		},
		{ label: 'Owner', value: ownText('you, who approve it: the person others ask about the application') },
		...environmentFacts(
			input.env,
			input,
			before,
			onApproval(before.starting),
		),
	]
}

export const registerAppKind = requestKind<RegistrationInput, RegistrationBefore>({
	kind: 'register',
	category: 'registry',
	input: registrationInput,
	before: registrationBefore,
	coordinates: (input) => ({ appId: input.id, env: input.env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	carriedOutBy: [{ action: CONTROL_ACTIONS.APP_MANAGE, at: 'global' }],
	createsEnvironment: true,
	createsApplication: true,
	admit: admitRegistration,
	captureBefore: registrationBeforeOf,
	execute: executeRegistration,
	follow: (c, input, _execution, before) => followRegistration(c, input, before),
	raw: environmentRaw,
	describe: (input, before) => ({
		summary: [ownText(`Register the application ${input.id} with its environment ${input.env}`)],
		facts: registrationFacts(
			input,
			before,
			(starting) =>
				'Control registers the application and the environment, sets its approval gates in IAM, and the provider creates its services. '
				+ `Nothing is deployed and nobody gains access. ${afterCreation(starting)}`,
		),
	}),
})
