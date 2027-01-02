import type { AppEnvDto, DeleteAppEnvResponse, ListResponse, PutAppEnvRequest, RotateTokenKeyResponse } from '@fabrika/control-contract'
import type { ControlProvider, ProviderApp, ProviderDeploymentNamespace, ProviderRegistration } from '@fabrika/provider-contract'
import {
	requireHumanForProtectedDelete,
	requirePersonToPointDomain,
	requirePersonToPointPublicOrigin,
	requirePersonToPointTriggerRef,
	startsProtected,
} from '../../approval/human'
import { writeNewEnvironmentGates } from '../../approval/iam-mirror'
import {
	AppEnvChangedError,
	appEnvCrossOrigins,
	AppEnvDomainConflictError,
	type AppEnvExpectation,
	type AppEnvRow,
	AppEnvTriggerRefConflictError,
	type AppRow,
	NamespaceResourceClaimConflictError,
} from '../../db'
import type { Lease } from '../../lease'
import { auditCommitted, committedAuditWarning } from '../committed-audit'
import { fail } from '../domain'
import { assertNamespaceHostsFree, type CommittedClaimRelease, namespaceMemberRouting, syncChangedNamespaceProxies } from '../namespaces'
import { assertNoDevSandboxes, releaseClaimsAndDelete, requireApp } from './apps'
import { notifyCatalogChanged, type RegistryUseCaseContext } from './context'
import { assertDomainAvailable } from './domain-ownership'
import { type ApprovedDeletion, approvedLeases, removeFromProvider, runLeaseFence } from './provider-removal'
import {
	assertTargetFree,
	normalizeRegistration,
	preparationFailure,
	prepareRegistration,
	registrationResourceClaims,
	resolveRegistrationNamespace,
	toAppEnvDto,
} from './registration'
import {
	assertAppEnvironmentPart,
	assertCrossOrigins,
	assertNewEnvironmentName,
	assertProxyDomain,
	canonicalOrigin,
	triggerRefInput,
} from './validation'

export async function listAppEnvsUseCase(c: RegistryUseCaseContext, appId: string): Promise<ListResponse<AppEnvDto>> {
	await requireApp(c, appId)
	return { items: (await c.repositories.registry.listAppEnvs(appId)).map(toAppEnvDto) }
}

/**
 * `bound` is what an approved request read (`kinds/registry.ts`): the put applies only to that environment, or to its
 * absence, so a change that landed after the request was judged is not overwritten by it.
 */
export async function putAppEnvUseCase(
	c: RegistryUseCaseContext,
	appId: string,
	env: string,
	input: PutAppEnvRequest,
	bound?: AppEnvExpectation,
): Promise<AppEnvDto> {
	const app = await requireApp(c, appId)
	assertAppEnvironmentPart('environment', env)
	assertProxyDomain(input.domain)
	const triggerRef = triggerRefInput(input.triggerRef)
	const existing = await c.repositories.registry.getAppEnv(appId, env)
	if (bound !== undefined && ('absent' in bound ? existing !== null : existing?.generation !== bound.generation)) {
		fail(409, `environment ${env} changed after the request was judged; ask again`)
	}
	if (existing === null) assertNewEnvironmentName(env)
	// Omitted keeps the stored list, which the new domain may now collide with, so the list in effect is what is judged.
	assertCrossOrigins(input.crossOrigins ?? (existing === null ? [] : appEnvCrossOrigins(existing)), input.domain ?? null)
	if (input.kind !== undefined && existing !== null && input.kind !== existing.kind) {
		fail(409, `environment ${env} is ${existing.kind}; an environment's kind is set when it is created`)
	}
	await requirePersonToPointTriggerRef(c, { appId, env, existing, triggerRef })
	await requirePersonToPointDomain(c, { appId, env, existing, domain: input.domain ?? null })
	const kind = await admitAppEnvPut(c, app, env, existing, input, triggerRef)
	await assertDomainAvailable(c, { appId, env, kind }, input.domain)
	const publicOrigin = canonicalOrigin(input.publicOrigin, existing?.public_origin ?? null)
	await requirePersonToPointPublicOrigin(c, { appId, env, existing, publicOrigin })
	const namespace = await resolveRegistrationNamespace(c, input.namespaceId, appId, env, existing)
	await assertNamespaceMayChange(c, appId, env, existing, namespace?.id ?? null)
	const requested = requestedRegistration(app, env, kind, input, publicOrigin, namespace)
	// Claimed from the REQUESTED registration, before the provider is called at all — the same order
	// `register` uses. A registration the provider refuses on its face — a proxy target with no domain —
	// must not reach `prepareRegistration`, which creates provider services.
	const resourceClaims = registrationResourceClaims(c.provider, requested)
	// A new environment has no approved contract, so only a put of a published one can take a routed host.
	if (existing !== null) {
		const changed = { ...existing, domain: input.domain ?? null }
		await assertNamespaceHostsFree(c, namespace?.id ?? null, await namespaceMemberRouting(c.repositories, changed, input.artifact))
	}
	await assertTargetFree(c, requested.app, env, input)
	// Before the provider prepares anything, so an environment IAM could not be told of leaves nothing behind.
	if (existing === null) await writeNewEnvironmentGates(c, appId, env)
	const preparation = c.provider.namespaces?.prepareRegistration
	let registration: ProviderRegistration
	if (preparation === undefined) {
		registration = normalizeRegistration(c.provider, requested.app, requested.environment)
	} else {
		// Unlike `register`, nothing has been written yet, so a refusal here leaves the environment as it
		// was and there is nothing to roll back.
		try {
			registration = await prepareRegistration(c, preparation, requested)
		} catch (cause) {
			return fail(502, preparationFailure(cause))
		}
	}
	const persistence = {
		appId,
		env,
		domain: registration.environment.domain ?? null,
		publicOrigin: registration.environment.publicOrigin ?? null,
		...(input.crossOrigins === undefined ? {} : { crossOrigins: input.crossOrigins }),
		triggerRef,
		...(input.authoring === undefined ? {} : { authoring: input.authoring }),
		kind,
		namespaceId: registration.environment.namespace?.id ?? null,
		provider: c.provider.id,
		providerTargetJson: JSON.stringify(registration.environment.target),
		providerArtifactJson: JSON.stringify(registration.environment.artifact),
	}
	// Every check above read `existing`; the write applies only while the environment is still that one (ADR-0050).
	const expected: AppEnvExpectation = existing === null ? { absent: true } : { generation: existing.generation }
	let row: AppEnvRow
	try {
		row = registration.environment.namespace === undefined
			? await c.repositories.registry.upsertAppEnv(persistence, expected)
			: (await c.repositories.registry.upsertAppEnvWithNamespaceResourceClaims(persistence, resourceClaims, expected)).appEnv
	} catch (cause) {
		if (cause instanceof NamespaceResourceClaimConflictError) fail(409, cause.message)
		if (cause instanceof AppEnvChangedError) fail(409, `${cause.message}; retry`)
		if (cause instanceof AppEnvTriggerRefConflictError) fail(409, cause.message)
		if (cause instanceof AppEnvDomainConflictError) fail(409, cause.message)
		throw cause
	}
	await c.auth.audit({
		action: 'app.env.upsert',
		resourceType: 'app_env',
		resourceId: `${appId}/${env}`,
		metadata: {
			triggerRef,
			kind: row.kind,
			...(input.authoring === undefined ? {} : { authoring: input.authoring }),
			...(input.crossOrigins === undefined ? {} : { crossOrigins: input.crossOrigins }),
			namespaceId: row.namespace_id,
			previousNamespaceId: existing?.namespace_id ?? null,
		},
	})
	notifyCatalogChanged(c)
	// The manifest carries the host, the namespace, the artifact's `upstream` and the cross-origin list, and this call
	// rewrites all four. A MOVE touches both proxies: the one losing the host and the one gaining it.
	if (
		(existing?.domain ?? null) !== row.domain
		|| (existing?.cross_origins_json ?? '[]') !== row.cross_origins_json
		|| (existing?.namespace_id ?? null) !== row.namespace_id
		|| existing?.provider_artifact_json !== persistence.providerArtifactJson
	) {
		await syncChangedNamespaceProxies(
			c.namespaceProxyChanged,
			[existing?.namespace_id ?? null, row.namespace_id].filter((id): id is string => id !== null),
		)
	}
	return toAppEnvDto(row)
}

/** The registration a put asks the provider for, before the provider prepares it. */
function requestedRegistration(
	app: AppRow,
	env: string,
	kind: AppEnvRow['kind'],
	input: PutAppEnvRequest,
	publicOrigin: string | null,
	namespace: ProviderDeploymentNamespace | undefined,
): ProviderRegistration {
	return {
		app: toProviderApp(app),
		environment: {
			appId: app.id,
			env,
			...(kind === 'dev' ? { kind } : {}),
			...(input.domain === undefined || input.domain === null ? {} : { domain: input.domain }),
			...(publicOrigin === null ? {} : { publicOrigin }),
			...(namespace === undefined ? {} : { namespace }),
			target: input.target,
			artifact: input.artifact,
		},
	}
}

/** What the admission of a put reads: the registry and the provider, never the caller. */
type RegistryAdmissionContext = Pick<RegistryUseCaseContext, 'repositories' | 'provider'>

/**
 * The checks of a put that creates `env`, which read the registry and the provider but write nothing and call no
 * provider effect, without the person rules: an approval request of the creation runs them when it is asked for, and
 * the put runs them all again as its approver.
 */
export async function admitNewAppEnvPut(
	c: RegistryAdmissionContext & Pick<RegistryUseCaseContext, 'reservedHosts'>,
	app: AppRow,
	env: string,
	input: PutAppEnvRequest,
): Promise<void> {
	assertAppEnvironmentPart('environment', env)
	assertNewEnvironmentName(env)
	assertProxyDomain(input.domain)
	const triggerRef = triggerRefInput(input.triggerRef)
	assertCrossOrigins(input.crossOrigins ?? [], input.domain ?? null)
	const kind = await admitAppEnvPut(c, app, env, null, input, triggerRef)
	await assertDomainAvailable(c, { appId: app.id, env, kind }, input.domain)
	const publicOrigin = canonicalOrigin(input.publicOrigin, null)
	const namespace = await resolveRegistrationNamespace(c, input.namespaceId, app.id, env, null)
	await assertNamespaceMayChange(c, app.id, env, null, namespace?.id ?? null)
	const requested = requestedRegistration(app, env, kind, input, publicOrigin, namespace)
	registrationResourceClaims(c.provider, requested)
	// Pure on every provider; one that prepares instead decodes the artifact in its claims above.
	if (c.provider.namespaces?.prepareRegistration === undefined) normalizeRegistration(c.provider, requested.app, requested.environment)
	await assertTargetFree(c, requested.app, env, input)
}

/**
 * A deployed environment keeps its namespace: its provider state lives there. A new environment has none to keep, so a
 * deleted environment's finished runs under the same name do not count, but one that may still deploy (queued, running
 * or parked) would deploy into the new one.
 */
async function assertNamespaceMayChange(
	c: RegistryAdmissionContext,
	appId: string,
	env: string,
	existing: AppEnvRow | null,
	nextNamespaceId: string | null,
): Promise<void> {
	if (existing === null) {
		if (await c.repositories.registry.hasInFlightRun(appId, env)) {
			fail(409, `a deploy of the deleted environment ${env} is still in progress or waits for approval; create it again once that run has ended`)
		}
		return
	}
	if (existing.namespace_id === nextNamespaceId) return
	if (await c.repositories.registry.hasInFlightRun(appId, env)) fail(409, 'deployment namespace cannot change while a deploy is in progress')
	if (await c.repositories.registry.hasSuccessfulRun(appId, env)) fail(409, 'deployment namespace cannot change after a successful deploy')
	// The target namespace's proxy may not read the flag, and would then refuse every republish of its members.
	if (existing.suspended_at !== null) {
		fail(409, `environment ${env} is suspended; resume it before it changes deployment namespace`)
	}
}

/**
 * A put's checks of a dev environment, an authoring target and its trigger ref, which read the registry but call no
 * provider: an approval request of the put runs them when it is asked for. Answers the environment's kind.
 */
export async function admitAppEnvPut(
	c: RegistryAdmissionContext,
	app: AppRow,
	env: string,
	existing: AppEnvRow | null,
	input: Pick<PutAppEnvRequest, 'kind' | 'authoring' | 'domain'>,
	triggerRef: string | null,
): Promise<AppEnvRow['kind']> {
	const kind = existing?.kind ?? input.kind ?? 'standard'
	if (kind === 'dev') await assertDevEnvironment(c, app, env, existing, input.authoring === true, triggerRef, input.domain ?? null)
	if (input.authoring === true) {
		assertAuthoringTarget(c.provider, app)
		await assertUnprotectedAuthoringTarget(c, app.id, env, existing)
		// ADR-0049: one stage environment per app.
		const other = (await c.repositories.registry.listAppEnvs(app.id)).find((row) => row.authoring === 1 && row.env !== env)
		if (other !== undefined) fail(409, `app ${app.id} already authors environment ${other.env}; clear its authoring flag first`)
	}
	await assertTriggerRefFree(c, app.id, env, triggerRef)
	return kind
}

/**
 * An app's environments deploy on distinct trigger refs. Checked before the provider prepares anything, because
 * preparation creates provider services; the write repeats the check for a concurrent put.
 */
async function assertTriggerRefFree(c: RegistryAdmissionContext, appId: string, env: string, triggerRef: string | null): Promise<void> {
	if (triggerRef === null) return
	const holder = await c.repositories.registry.getAppEnvByTriggerRef(appId, triggerRef)
	if (holder !== null && holder.env !== env) fail(409, new AppEnvTriggerRefConflictError(appId, env, triggerRef, holder.env).message)
}

/** Delete an environment; `approved` when an approved request does, under the lease it holds and keeps. */
export async function deleteAppEnvUseCase(
	c: RegistryUseCaseContext,
	appId: string,
	env: string,
	approved?: ApprovedDeletion,
): Promise<DeleteAppEnvResponse> {
	const registry = c.repositories.registry
	const existing = await registry.getAppEnv(appId, env)
	if (existing !== null) await assertNoDevSandboxes(c, [existing])
	requireHumanForProtectedDelete(c.auth, c.admission, existing === null ? [] : [existing])
	if (existing === null) fail(404, 'app env not found')
	const held = approved === undefined ? null : approvedLeases(approved, [existing])
	const routed = existing.namespace_id
	const changed = async (): Promise<never> => {
		const now = await registry.getAppEnv(appId, env)
		if (now === null) fail(404, 'app env not found')
		await assertNoDevSandboxes(c, [now])
		fail(409, `app env ${appId}/${env} changed while the request ran; nothing was released or deleted, retry`)
	}
	// The provider removes first, so a refusal or failure leaves the environment registered for a retry, and the delete
	// runs under the run lease the removal took, so no run deploys the environment between the two.
	const deleteUnder = async (leases: readonly Lease[] | null): Promise<CommittedClaimRelease> => {
		if ((await registry.listNamespaceResourceClaimsForApp(appId, env)).length === 0) {
			// At the generation whose protection was checked: a protection change in between refuses the delete.
			if (leases !== null) {
				if ((await registry.deleteAppEnvReleasingClaims(appId, env, existing.generation, runLeaseFence(leases), held !== null)) === null) await changed()
				return { released: [], auditFailures: [] }
			}
			try {
				if (!(await registry.deleteAppEnv(appId, env, existing.generation))) fail(404, 'app env not found')
			} catch (cause) {
				if (cause instanceof AppEnvChangedError) fail(409, `${cause.message}; retry`)
				throw cause
			}
			return { released: [], auditFailures: [] }
		}
		// One transaction releases the claims and deletes, at the generation whose protection was checked.
		const done = await releaseClaimsAndDelete(
			c,
			`app env ${appId}/${env}`,
			[{ appId, env }],
			'app.env.delete',
			(fence) => registry.deleteAppEnvReleasingClaims(appId, env, existing.generation, fence, held !== null),
			leases,
		)
		return done ?? changed()
	}
	const { lines: provider, result: committed } = await removeFromProvider(c, [existing], deleteUnder, held)
	// Committed: every audit entry and hook runs whatever the others do; only a republish failure answers an error.
	const deleteAuditFailure = await auditCommitted(
		'app.env.delete',
		() => c.auth.audit({ action: 'app.env.delete', resourceType: 'app_env', resourceId: `${appId}/${env}` }),
	)
	notifyCatalogChanged(c)
	await syncChangedNamespaceProxies(c.namespaceProxyChanged, routed === null ? [] : [routed])
	return {
		ok: true,
		released: committed.released.map((entry) => ({ namespaceId: entry.namespaceId, resourceKeys: entry.released })),
		...provider,
		...committedAuditWarning('The delete', [...committed.auditFailures, deleteAuditFailure]),
	}
}

/**
 * Asks the environment's next deploy to rotate the key its signed tokens are signed with. The retired key keeps verifying
 * until the last token it signed may expire; a platform upgrade rotates nothing. `requested` is `false` when the
 * environment has not deployed a contract with a token purpose yet, so it has no key to rotate.
 */
export async function rotateTokenKeyUseCase(c: RegistryUseCaseContext, appId: string, env: string, now: number): Promise<RotateTokenKeyResponse> {
	if ((await c.repositories.registry.getAppEnv(appId, env)) === null) fail(404, 'app env not found')
	const requested = await c.repositories.tokenKeys.requestRotation(appId, env, now)
	await c.auth.audit({ action: 'app.env.token_key.rotate', resourceType: 'app_env', resourceId: `${appId}/${env}` })
	return { requested }
}

/** ADR-0049: only a provider that declares authoring, and Source reaches the repository only through the app's GitHub connection. */
function assertAuthoringTarget(provider: ControlProvider, app: AppRow): void {
	if (provider.authoring === undefined) fail(409, `a ${provider.id} environment cannot be an authoring target`)
	if (app.github_connection_id === null || app.github_installation_id === null) {
		fail(409, 'only an environment of an app with a GitHub connection can be an authoring target')
	}
}

/**
 * ADR-0049 rule 7: `deploy_stage` deploys unreviewed workspace heads to the authoring target, and only a person deploys
 * to a protected environment, so the two never meet.
 */
async function assertUnprotectedAuthoringTarget(c: RegistryAdmissionContext, appId: string, env: string, existing: AppEnvRow | null): Promise<void> {
	if (await startsProtected(c.repositories.registry, appId, env, existing)) {
		fail(
			409,
			`environment \`${env}\` is protected, so it cannot be an authoring target: an agent deploys unreviewed workspace heads there, `
				+ 'and only a person deploys to a protected environment; author another environment, such as stage',
		)
	}
}

/**
 * ADR-0049: one `dev` environment per app, on a provider that runs one, for an app whose workspaces Control can read.
 * It is never production, never protected (ADR-0050), never an authoring target, and deploys only through `bind_dev`.
 * Each workspace gets its own sandbox, served at `<workspace id>.<domain>`, so its domain is that wildcard base.
 */
async function assertDevEnvironment(
	c: RegistryAdmissionContext,
	app: AppRow,
	env: string,
	existing: AppEnvRow | null,
	authoring: boolean,
	triggerRef: string | null,
	domain: string | null,
): Promise<void> {
	if (c.provider.devSandboxes === undefined) fail(409, `the ${c.provider.id} provider runs no dev environment; it runs on Zerops only`)
	if (domain === null || domain === '') {
		fail(409, 'a dev environment serves each workspace at <workspace id>.<domain>, so it needs a domain: the wildcard base, such as dev.example.com')
	}
	if (app.github_connection_id === null || app.github_installation_id === null) {
		fail(409, 'a dev environment follows a workspace, so its app needs a GitHub connection')
	}
	if (env === 'prod') fail(409, 'a dev environment is never production; give it another name, such as dev')
	if (authoring) fail(409, "a dev environment is not an authoring target: bind_dev binds a workspace of the app's authoring environment to it")
	if (triggerRef !== null) fail(409, 'a dev environment deploys only through bind_dev, so it has no trigger ref')
	if (existing === null && (await c.repositories.registry.getKeptProtection(app.id, env)) === 1) {
		fail(409, `environment ${env} was protected before it was deleted, and a dev environment never is; give it another name`)
	}
	const other = (await c.repositories.registry.listAppEnvs(app.id)).find((row) => row.kind === 'dev' && row.env !== env)
	if (other !== undefined) fail(409, `app ${app.id} already has the dev environment ${other.env}`)
}

export const toProviderApp = (row: AppRow): ProviderApp => ({
	id: row.id,
	source: {
		repoUrl: row.repo_url,
		ref: row.default_branch,
		...(row.worker_dir === null ? {} : { workerDir: row.worker_dir }),
		...(row.build_cmd === null ? {} : { buildCommand: row.build_cmd }),
		...(row.config_path === null ? {} : { configPath: row.config_path }),
	},
})
