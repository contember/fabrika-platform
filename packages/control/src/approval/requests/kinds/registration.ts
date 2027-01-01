// The registration of an application with its first environment (ADR-0083 §8): what an agent prepares and a person
// confirms. It takes the procedure's whole body and binds that neither exists yet, the protection the environment starts
// with, what the provider says the registration creates, and where the source is read from: the repository, its GitHub
// connection and its default branch. Asking takes `access.request` at the application's id, which a grant can name
// before the application exists; carrying it out takes global `app.manage`, of the person who approves. What Control
// read of the repository is shown to that person only, never to the requester.

import type { AuthContext } from '@fabrika/auth'
import { type ApprovalRequestDescription, CONTROL_ACTIONS, type RegisterAppRequest } from '@fabrika/control-contract'
import { z } from 'zod'
import { ControlApiError, fail } from '../../../api/domain'
import { providerEnvelopeSchema } from '../../../api/provider-envelope'
import {
	assertNewApplication,
	planRegistration,
	registerAppUseCase,
	type RegistrationSource,
	resolveRegistrationSource,
} from '../../../api/registry/registration'
import { canonicalOrigin, triggerRefInput } from '../../../api/registry/validation'
import { appEnvCrossOrigins } from '../../../db'
import { type RequestActionContext, requestKind } from '../kind'
import { absentBefore, absentBeforeOf, envelopeDigest, environmentFacts, environmentRaw, fieldsOf } from './registry'
import { agentText, appIdField, envField, observed, outcomeOf, ownText, registryContext, shown } from './shared'

const SOURCE_READ_TIMEOUT_MS = 30_000

/** The procedure's body (`control-rpc.ts`), read without `.strict()` so a stored row parses again. */
const registrationInput = z.object({
	id: appIdField,
	repoUrl: z.string().min(1),
	env: envField,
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
type RegistrationInput = z.infer<typeof registrationInput>

/** An application that exists by now has no source to bind: its before-state only differs from every one a request holds. */
const registrationBefore = z.union([
	absentBefore.extend({
		source: z.object({
			repoUrl: z.string(),
			defaultBranch: z.string(),
			githubConnectionId: z.string().nullable(),
			githubInstallationId: z.number().nullable(),
		}),
	}),
	z.object({ exists: z.literal(true) }),
])
type RegistrationBefore = z.infer<typeof registrationBefore>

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

export const registerAppKind = requestKind<RegistrationInput, RegistrationBefore>({
	kind: 'register',
	category: 'registry',
	input: registrationInput,
	before: registrationBefore,
	coordinates: (input) => ({ appId: input.id, env: input.env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	carriedOutBy: { action: CONTROL_ACTIONS.APP_MANAGE, at: 'global' },
	createsEnvironment: true,
	createsApplication: true,
	admit: async (c, input, requester) => {
		await assertNewApplication(c, input)
		await planRegistration(c, input, await sourceOf(c, input, requester))
	},
	captureBefore: async (c, input) => {
		if ((await c.repositories.registry.getApp(input.id)) !== null) return { exists: true }
		return { ...(await absentBeforeOf(c, { appId: input.id, env: input.env, artifact: input.artifact })), source: await sourceOf(c, input, null) }
	},
	execute: async (c, input, execution, before) => {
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
	},
	// The application's id is unique, so what stands under it is this registration or another that came first. A failed
	// preparation takes its rows back; one cut off in the middle leaves them as they were asked.
	follow: async (c, input, _execution, before) => {
		const app = await c.repositories.registry.getApp(input.id)
		const appEnv = await c.repositories.registry.getAppEnv(input.id, input.env)
		if (app === null || appEnv === null || 'exists' in before) return observed(false, null)
		const registered = app.repo_url === before.source.repoUrl
			&& app.default_branch === before.source.defaultBranch
			&& app.github_connection_id === before.source.githubConnectionId
			&& (app.worker_dir ?? null) === (input.workerDir ?? null)
			&& (app.build_cmd ?? null) === (input.buildCmd ?? null)
			&& (app.config_path ?? null) === (input.configPath ?? null)
			&& appEnv.domain === (input.domain ?? null)
			&& appEnv.trigger_ref === triggerRefInput(input.triggerRef)
			&& appEnv.public_origin === canonicalOrigin(input.publicOrigin, null)
			&& appEnv.namespace_id === (input.namespaceId ?? null)
			&& JSON.stringify(appEnvCrossOrigins(appEnv)) === JSON.stringify(input.crossOrigins ?? [])
		if (!registered) return { state: 'failed', error: `another registration of ${input.id} came first; this one is not in effect` }
		if (c.provider?.namespaces?.prepareRegistration !== undefined && fieldsOf(appEnv).target === envelopeDigest(input.target)) {
			return {
				state: 'failed',
				error: 'the application is registered, but the provider may not have created its services: '
					+ 'ask for the environment again (apps.environments.put), which prepares them',
			}
		}
		return observed(true, { appId: input.id, env: input.env })
	},
	raw: environmentRaw,
	describe: (input, before): ApprovalRequestDescription => {
		const summary = [ownText(`Register the application ${input.id} with its environment ${input.env}`)]
		const built = [
			{ label: 'Repository', value: agentText(input.repoUrl) },
			...(input.workerDir === undefined || input.workerDir === null ? [] : [{ label: 'Worker directory', value: agentText(input.workerDir) }]),
			...(input.buildCmd === undefined || input.buildCmd === null ? [] : [{ label: 'Build command', value: agentText(input.buildCmd) }]),
			...(input.configPath === undefined || input.configPath === null ? [] : [{ label: 'Config path', value: agentText(input.configPath) }]),
		]
		if (before === null || 'exists' in before) return { summary, facts: [...built, { label: 'Domain', value: agentText(shown(input.domain ?? null)) }] }
		const source = before.source
		return {
			summary,
			facts: [
				...built,
				{
					label: 'Read through',
					value: ownText(
						source.githubConnectionId === null
							? "no connection of its own: as a public repository, or through its owner's connection"
							: `the GitHub connection of its owner, installation ${source.githubInstallationId ?? 'unknown'}`,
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
					'Control registers the application and the environment, sets its approval gates in IAM, and the provider creates its services. '
						+ 'Nothing is deployed and nobody gains access: a deploy, a secret value and a grant are each asked for afterwards.',
				),
			],
		}
	},
})
