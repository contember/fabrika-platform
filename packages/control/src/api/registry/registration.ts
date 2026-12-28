import { isStructuralError } from '@fabrika/app'
import { type AppEnvDto, type RegisterAppRequest, type RegisterAppResponse, waitingCategories } from '@fabrika/control-contract'
import type {
	ControlProvider,
	ProviderApp,
	ProviderDeploymentNamespace,
	ProviderEnvelope,
	ProviderEnvironment,
	ProviderRegistration,
} from '@fabrika/provider-contract'
import { snapshotAccessMap } from '../../approval/access-map'
import { appEnvPolicy, appEnvSettings } from '../../approval/categories'
import { snapshotDeviations } from '../../approval/diff'
import { requirePersonToPointDomain, requirePersonToPointPublicOrigin, requirePersonToPointTriggerRef } from '../../approval/human'
import { writeNewEnvironmentGates } from '../../approval/iam-mirror'
import { approvedSnapshot } from '../../approval/snapshot'
import { snapshotSurface } from '../../approval/surface'
import { appEnvCrossOrigins, AppEnvDomainConflictError, appEnvMcp, type AppEnvRow, type AppRow, NamespaceResourceClaimConflictError } from '../../db'
import { normalizeRepoUrl } from '../../github/triggers/push-event'
import { fail } from '../domain'
import { parseStoredEnvelope } from '../provider-envelope'
import { assertSourceReadable, firstOwner, newAppDefaultBranch, sourceBindingFields, toAppDto } from './apps'
import { notifyCatalogChanged, type RegistryUseCaseContext } from './context'
import { assertDomainAvailable } from './domain-ownership'
import {
	assertAppEnvironmentPart,
	assertCrossOrigins,
	assertNewEnvironmentName,
	assertProxyDomain,
	canonicalOrigin,
	triggerRefInput,
} from './validation'

export async function registerAppUseCase(c: RegistryUseCaseContext, input: RegisterAppRequest): Promise<RegisterAppResponse> {
	const { id, repoUrl, env } = input
	assertAppEnvironmentPart('app id', id)
	assertAppEnvironmentPart('environment', env)
	assertNewEnvironmentName(env)
	if (await c.repositories.registry.getApp(id)) fail(409, 'an app with this id already exists')
	assertProxyDomain(input.domain)
	const triggerRef = triggerRefInput(input.triggerRef)
	await requirePersonToPointTriggerRef(c, { appId: id, env, existing: null, triggerRef })
	await requirePersonToPointDomain(c, { appId: id, env, existing: null, domain: input.domain ?? null })
	await assertDomainAvailable(c, { appId: id, env, kind: 'standard' }, input.domain)
	const crossOrigins = input.crossOrigins ?? []
	assertCrossOrigins(crossOrigins, input.domain ?? null)
	const normalized = normalizeRepoUrl(repoUrl)
	const sourceBinding = await sourceBindingFields(c, input, normalized)
	await assertSourceReadable(c, normalized, sourceBinding.githubConnectionId ?? null)
	if ((sourceBinding.githubConnectionId ?? null) === null) await assertAnonymouslyReadable(c, normalized)
	const publicOrigin = canonicalOrigin(input.publicOrigin, null)
	await requirePersonToPointPublicOrigin(c, { appId: id, env, existing: null, publicOrigin })
	const defaultBranch = await newAppDefaultBranch(c, input.defaultBranch, normalized, sourceBinding)
	const providerApp: ProviderApp = {
		id,
		source: {
			repoUrl: normalized,
			ref: defaultBranch,
			...(input.workerDir === undefined || input.workerDir === null ? {} : { workerDir: input.workerDir }),
			...(input.buildCmd === undefined || input.buildCmd === null ? {} : { buildCommand: input.buildCmd }),
			...(input.configPath === undefined || input.configPath === null ? {} : { configPath: input.configPath }),
		},
	}
	const namespace = await resolveRegistrationNamespace(c, input.namespaceId, id, env, null)
	const preparation = c.provider.namespaces?.prepareRegistration
	let registration: ProviderRegistration = {
		app: providerApp,
		environment: {
			appId: id,
			env,
			...(input.domain === undefined || input.domain === null ? {} : { domain: input.domain }),
			...(publicOrigin === null ? {} : { publicOrigin }),
			...(namespace === undefined ? {} : { namespace }),
			target: input.target,
			artifact: input.artifact,
		},
	}
	if (preparation === undefined) registration = normalizeRegistration(c.provider, providerApp, registration.environment)
	const resourceClaims = registrationResourceClaims(c.provider, registration)
	const source = registration.app.source
	const appInput = {
		id: registration.app.id,
		repoUrl: source.repoUrl,
		defaultBranch: source.ref,
		workerDir: source.workerDir ?? null,
		buildCmd: source.buildCommand ?? null,
		configPath: source.configPath ?? null,
		githubConnectionId: sourceBinding.githubConnectionId ?? null,
		githubInstallationId: sourceBinding.githubInstallationId ?? null,
		ownerId: firstOwner(c.auth),
	}
	const environmentInput = {
		appId: registration.app.id,
		env: registration.environment.env,
		domain: registration.environment.domain ?? null,
		publicOrigin: registration.environment.publicOrigin ?? null,
		crossOrigins,
		triggerRef,
		namespaceId: registration.environment.namespace?.id ?? null,
		provider: c.provider.id,
		providerTargetJson: JSON.stringify(registration.environment.target),
		providerArtifactJson: JSON.stringify(registration.environment.artifact),
	}
	await assertTargetFree(c, providerApp, env, input)
	await writeNewEnvironmentGates(c, registration.app.id, registration.environment.env)
	let app: AppRow
	let appEnv: AppEnvRow
	try {
		if (registration.environment.namespace === undefined) {
			app = await c.repositories.registry.createApp(appInput)
			try {
				appEnv = await c.repositories.registry.upsertAppEnv(environmentInput)
			} catch (cause) {
				// Two writes, so a lost domain race takes back the app the first one created.
				if (cause instanceof AppEnvDomainConflictError) await c.repositories.registry.deleteApp(id)
				throw cause
			}
		} else {
			const created = await c.repositories.registry.createAppWithEnvironmentAndNamespaceResourceClaims(appInput, environmentInput, resourceClaims)
			app = created.app
			appEnv = created.appEnv
		}
	} catch (cause) {
		if (cause instanceof NamespaceResourceClaimConflictError) fail(409, cause.message)
		if (cause instanceof AppEnvDomainConflictError) fail(409, cause.message)
		throw cause
	}
	if (preparation !== undefined) {
		try {
			registration = await prepareRegistration(c, preparation, registration)
			appEnv = (await c.repositories.registry.upsertAppEnvWithNamespaceResourceClaims({
				...environmentInput,
				domain: registration.environment.domain ?? null,
				publicOrigin: registration.environment.publicOrigin ?? null,
				namespaceId: registration.environment.namespace?.id ?? null,
				providerTargetJson: JSON.stringify(registration.environment.target),
				providerArtifactJson: JSON.stringify(registration.environment.artifact),
			}, resourceClaims)).appEnv
		} catch (cause) {
			if (namespace !== undefined) await c.repositories.registry.deleteNamespaceResourceClaimsForOwner(namespace.id, id, env)
			await c.repositories.registry.deleteApp(id)
			fail(502, preparationFailure(cause))
		}
	}
	await c.auth.audit({
		action: 'app.create',
		resourceType: 'app',
		resourceId: id,
		metadata: { repoUrl, env, namespaceId: appEnv.namespace_id, onboarding: true },
	})
	notifyCatalogChanged(c)
	return { app: toAppDto(app), env: toAppEnvDto(appEnv) }
}

/**
 * An app without a GitHub connection is deployed from an anonymous source, which a private repository is not. The
 * deploy would only fail later as `ref_not_found`, so a repository GitHub hides from an anonymous caller is refused
 * here. A probe that could not answer leaves the registration to the deploy.
 */
async function assertAnonymouslyReadable(c: RegistryUseCaseContext, repoUrl: string): Promise<void> {
	// A provider that refuses anonymous reads reads the repository through its owner's connection instead.
	if (c.commits === undefined || c.provider.source?.anonymous === 'refused') return
	if ((await c.commits.anonymousReadability({ repoUrl, signal: c.signal })) !== 'unreadable') return
	fail(
		409,
		`${repoUrl} is not publicly readable — connect the GitHub App in the console (Settings → Source) and register it through that connection, or make the repository public`,
	)
}

/**
 * Run the provider's registration preparation and normalise what it hands back.
 *
 * A provider that has one OWNS the target envelope: on Zerops the target is a service id the provider
 * discovers by importing the app's provisioning document, and a caller cannot know it. Both the
 * create path and the update path go through here, or the two disagree about who builds the target —
 * which is how `apps.environments.put` came to refuse every Zerops manifest whose artifact codec had
 * moved on, while `register` accepted it.
 */
export async function prepareRegistration(
	c: RegistryUseCaseContext,
	preparation: NonNullable<NonNullable<ControlProvider['namespaces']>['prepareRegistration']>,
	requested: ProviderRegistration,
): Promise<ProviderRegistration> {
	const prepared = await preparation({ registration: requested, signal: c.signal })
	if (
		prepared.app.id !== requested.app.id
		|| prepared.environment.appId !== requested.app.id
		|| prepared.environment.env !== requested.environment.env
		|| prepared.environment.publicOrigin !== requested.environment.publicOrigin
		|| prepared.environment.domain !== requested.environment.domain
		|| !sameNamespaceCoordinates(prepared.environment.namespace, requested.environment.namespace, c.provider.id)
	) throw new Error('provider returned a prepared registration for different coordinates')
	return normalizeRegistration(c.provider, prepared.app, prepared.environment)
}

/**
 * Refuse a target that names what belongs to another application (`ControlProvider.targetRefusal`). It writes nothing and
 * calls no provider effect; the deploy asks again, which decides a race between two saves.
 */
export async function assertTargetFree(
	c: Pick<RegistryUseCaseContext, 'repositories' | 'provider'>,
	app: ProviderApp,
	env: string,
	input: { readonly target: ProviderEnvelope; readonly artifact: ProviderEnvelope },
): Promise<void> {
	if (c.provider.targetRefusal === undefined) return
	const { target } = normalizeRegistration(c.provider, app, { appId: app.id, env, target: input.target, artifact: input.artifact }).environment
	const registered = (await c.repositories.registry.listAppEnvsByProvider(c.provider.id)).map((row) => ({
		appId: row.app_id,
		env: row.env,
		target: parseStoredEnvelope(row.provider_target_json, `target for ${row.app_id}/${row.env}`),
	}))
	const applications = (await c.repositories.registry.listApps()).map(({ id }) => id)
	const refusal = c.provider.targetRefusal({ appId: app.id, target, registered, applications })
	if (refusal !== null) fail(409, refusal)
}

export function normalizeRegistration(provider: ControlProvider, app: ProviderApp, environment: ProviderEnvironment): ProviderRegistration {
	try {
		const registration = provider.normalizeRegistration?.({ app, environment }) ?? { app, environment }
		if (
			registration.app.id !== app.id
			|| registration.environment.appId !== app.id
			|| registration.environment.env !== environment.env
			|| registration.environment.publicOrigin !== environment.publicOrigin
			|| registration.environment.domain !== environment.domain
			|| registration.environment.target.provider !== provider.id
			|| registration.environment.artifact.provider !== provider.id
			|| !sameNamespaceCoordinates(registration.environment.namespace, environment.namespace, provider.id)
		) fail(400, 'provider returned a registration for different coordinates')
		return registration
	} catch (cause) {
		if (isStructuralError(cause)) throw cause
		fail(400, cause instanceof Error ? cause.message : 'invalid provider registration')
	}
}

function sameNamespaceCoordinates(
	actual: ProviderDeploymentNamespace | undefined,
	expected: ProviderDeploymentNamespace | undefined,
	providerId: string,
): boolean {
	if (actual === undefined || expected === undefined) return actual === expected
	return actual.id === expected.id
		&& actual.env === expected.env
		&& actual.exclusiveAppId === expected.exclusiveAppId
		&& actual.target.provider === providerId
}

export function registrationResourceClaims(provider: ControlProvider, registration: ProviderRegistration): readonly string[] {
	if (registration.environment.namespace === undefined) return []
	const capabilities = provider.namespaces
	if (capabilities === undefined) fail(409, `provider ${provider.id} does not support deployment namespaces`)
	try {
		return capabilities.registrationResourceClaims(registration)
	} catch (cause) {
		fail(400, cause instanceof Error ? cause.message : 'invalid namespace resource claims')
	}
}

export async function resolveRegistrationNamespace(
	c: Pick<RegistryUseCaseContext, 'repositories' | 'provider'>,
	namespaceIdInput: string | null | undefined,
	appId: string,
	env: string,
	existing: AppEnvRow | null,
): Promise<ProviderDeploymentNamespace | undefined> {
	const namespaceId = namespaceIdInput === undefined ? existing?.namespace_id ?? null : namespaceIdInput
	if (namespaceId === '') fail(400, 'namespaceId must be a non-empty string or null')
	if (c.provider.namespaces === undefined) {
		if (namespaceId === null) return undefined
		fail(409, `provider ${c.provider.id} does not support deployment namespaces`)
	}
	if (namespaceId === null) fail(400, 'namespaceId is required by this provider')
	const row = await c.repositories.registry.getDeploymentNamespace(namespaceId)
	if (row === null) fail(404, 'deployment namespace not found')
	if (row.provider !== c.provider.id) fail(409, `deployment namespace belongs to provider ${row.provider}`)
	if (row.env !== env) fail(409, `deployment namespace belongs to environment ${row.env}`)
	if (row.exclusive_app_id !== null && row.exclusive_app_id !== appId) fail(409, `deployment namespace is exclusive to app ${row.exclusive_app_id}`)
	if (existing?.namespace_id !== namespaceId && row.state !== 'ready') fail(409, `deployment namespace is ${row.state}`)
	return {
		id: row.id,
		env: row.env,
		...(row.exclusive_app_id === null ? {} : { exclusiveAppId: row.exclusive_app_id }),
		target: parseStoredEnvelope(row.provider_target_json, `target for namespace ${row.id}`),
	}
}

/** The response stays opaque (provider detail must not escape); the log names the refusal so an operator can act. */
export function preparationFailure(cause: unknown): string {
	const reason = cause instanceof Error && cause.message !== '' ? cause.message.slice(0, 300) : 'unknown error'
	console.error(`provider registration preparation failed: ${reason}`)
	return 'provider registration preparation failed'
}

export function toAppEnvDto(row: AppEnvRow): AppEnvDto {
	const { snapshot } = approvedSnapshot(row)
	return {
		appId: row.app_id,
		env: row.env,
		kind: row.kind,
		domain: row.domain,
		publicOrigin: row.public_origin,
		crossOrigins: appEnvCrossOrigins(row),
		triggerRef: row.trigger_ref,
		authoring: row.authoring === 1,
		protected: row.protected === 1,
		approvalCategories: waitingCategories(appEnvPolicy(row)),
		approvalPolicy: appEnvPolicy(row),
		approvalSettings: appEnvSettings(row),
		publishedRunId: row.published_run_id,
		deviationSubjects: snapshotDeviations(snapshot),
		surface: snapshotSurface(snapshot),
		accessMap: snapshotAccessMap(snapshot),
		...(row.suspended_at === null ? {} : { suspendedAt: row.suspended_at }),
		mcp: appEnvMcp(row),
		...(snapshot.storage === undefined ? {} : { storage: snapshot.storage }),
		...(snapshot.framework === undefined ? {} : { framework: snapshot.framework }),
		namespaceId: row.namespace_id,
		provider: row.provider,
		target: parseStoredEnvelope(row.provider_target_json, `target for ${row.app_id}/${row.env}`),
		artifact: parseStoredEnvelope(row.provider_artifact_json, `artifact for ${row.app_id}/${row.env}`),
		createdAt: row.created_at,
	}
}
