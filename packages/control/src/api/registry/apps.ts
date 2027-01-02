import type { AuthContext } from '@fabrika/auth'
import type { AppDto, AppOptionalFields, CreateAppRequest, DeleteAppResponse, ListResponse, UpdateAppRequest } from '@fabrika/control-contract'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import type { ProviderSourceBinding } from '@fabrika/provider-contract'
import { gatePasses, isConsolePerson, requireHumanForProtectedDelete, requirePersonToRedirect } from '../../approval/human'
import { absentStartingProtected } from '../../approval/requests/rules'
import {
	AppEnvChangedError,
	AppEnvLeaseHeldError,
	type AppEnvRow,
	type AppRow,
	type ClaimReleaseFence,
	type NamespaceResourceClaimRow,
} from '../../db'
import { anonymousSourceRefusal, ownerConnectionBinding } from '../../github/connections/owner-source'
import { SourceFailure } from '../../github/source/failure'
import { normalizeRepoUrl, parseGitHubRepo } from '../../github/triggers/push-event'
import type { Lease } from '../../lease'
import { auditCommitted, committedAuditWarning } from '../committed-audit'
import { fail } from '../domain'
import { type CommittedClaimRelease, releaseGoneResourceClaims, type ResourceClaimOwner, syncChangedNamespaceProxies } from '../namespaces'
import { notifyCatalogChanged, type RegistryUseCaseContext } from './context'
import { type ApprovedAppDeletion, approvedLeases, removeFromProvider, runLeaseFence } from './provider-removal'
import { assertAppEnvironmentPart } from './validation'

export async function listAppsUseCase(c: RegistryUseCaseContext): Promise<ListResponse<AppDto>> {
	return { items: (await c.repositories.registry.listApps()).map(toAppDto) }
}

export async function getAppUseCase(c: RegistryUseCaseContext, id: string): Promise<AppDto> {
	const row = await c.repositories.registry.getApp(id)
	if (row === null) fail(404, 'app not found')
	return c.auth.principal?.type === 'user' ? toAppDto(row) : toBuilderAppDto(row)
}

export async function createAppUseCase(c: RegistryUseCaseContext, input: CreateAppRequest): Promise<AppDto> {
	assertAppEnvironmentPart('app id', input.id)
	if (await c.repositories.registry.getApp(input.id)) fail(409, 'an app with this id already exists')
	const normalized = normalizeRepoUrl(input.repoUrl)
	const sourceBinding = await sourceBindingFields(c, input, normalized)
	await assertSourceReadable(c, normalized, sourceBinding.githubConnectionId ?? null)
	const defaultBranch = await newAppDefaultBranch(c, input.defaultBranch, normalized, sourceBinding)
	const row = await c.repositories.registry.createApp({
		id: input.id,
		repoUrl: normalized,
		...appFields(input),
		defaultBranch,
		...sourceBinding,
		ownerId: firstOwner(c.auth),
	})
	await c.auth.audit({ action: 'app.create', resourceType: 'app', resourceId: input.id, metadata: { repoUrl: row.repo_url } })
	notifyCatalogChanged(c)
	return toAppDto(row)
}

export async function updateAppUseCase(c: RegistryUseCaseContext, id: string, input: UpdateAppRequest): Promise<AppDto> {
	const existing = await c.repositories.registry.getApp(id)
	if (existing === null) fail(404, 'app not found')
	const repoUrl = input.repoUrl === undefined ? existing.repo_url : normalizeRepoUrl(input.repoUrl)
	const repoUrlChanged = repoUrl !== existing.repo_url
	// Naming the stored installation id is no change; asking Control to resolve the binding always is one.
	const bindingRequested = (input.githubInstallationId !== undefined && input.githubInstallationId !== existing.github_installation_id)
		|| input.resolveInstallationId === true
	// The repository is chosen at registration, which needs global app.manage; app-scoped authority may not move it.
	if ((repoUrlChanged || bindingRequested) && !c.auth.can(CONTROL_ACTIONS.APP_MANAGE)) {
		fail(403, 'not authorized: changing an application repository or its GitHub source binding needs global app.manage')
	}
	const sourceBinding = await sourceBindingFields(c, input, repoUrl, existing)
	const githubConnectionId = sourceBinding.githubConnectionId === undefined ? existing.github_connection_id : sourceBinding.githubConnectionId
	const githubInstallationId = sourceBinding.githubInstallationId === undefined ? existing.github_installation_id : sourceBinding.githubInstallationId
	const bindingChanged = githubConnectionId !== existing.github_connection_id || githubInstallationId !== existing.github_installation_id
	if (repoUrlChanged || bindingChanged) await assertSourceReadable(c, repoUrl, githubConnectionId)
	// The stored branch is the old repository's: a new one takes its own, read as registration reads it.
	const defaultBranch = repoUrlChanged
		? await newAppDefaultBranch(c, input.defaultBranch, repoUrl, { githubConnectionId, githubInstallationId })
		: input.defaultBranch
	// Only the fields that change are written, so a value resent from a stale read never undoes a change made since.
	const fields = changedAppFields(existing, { ...input, defaultBranch })
	const owner = input.ownerId === undefined || input.ownerId === existing.owner_id ? {} : { ownerId: input.ownerId }
	const patch = { ...(repoUrlChanged ? { repoUrl } : {}), ...fields, ...(bindingChanged ? sourceBinding : {}), ...owner }
	// Every field but the owner decides what a deploy of the app runs, or where it comes from.
	const changed = [...(repoUrlChanged ? ['repoUrl'] : []), ...(bindingChanged ? ['GitHub source binding'] : []), ...Object.keys(fields)]
	const byKey = (changed.length > 0 || owner.ownerId !== undefined) && !isConsolePerson(c.auth, c.admission)
	const judged = byKey ? await requirePersonToChangeApp(c, id, changed) : undefined
	// A key's write applies only while the protected environments are the ones judged, at the generations judged, in the
	// same statement, so a protect or a stricter mode after the check holds. An owner replaces only the one read above.
	const row = await c.repositories.registry.updateApp(id, patch, {
		...(judged === undefined ? {} : { protectedAt: judged }),
		...(owner.ownerId === undefined ? {} : { ownedBy: existing.owner_id }),
	})
	if (row === null && (await c.repositories.registry.getApp(id)) !== null) {
		if (byKey) await requirePersonToChangeApp(c, id, changed)
		failAppChanged(id)
	}
	if (row === null) fail(404, 'app not found')
	const metadata = {
		...(repoUrlChanged ? { repoUrl, previousRepoUrl: existing.repo_url } : {}),
		...(bindingChanged
			? {
				githubConnectionId,
				previousGithubConnectionId: existing.github_connection_id,
				githubInstallationId,
				previousGithubInstallationId: existing.github_installation_id,
			}
			: {}),
	}
	if (changed.length > 0 || input.ownerId === undefined) {
		await c.auth.audit({
			action: 'app.update',
			resourceType: 'app',
			resourceId: id,
			...(repoUrlChanged || bindingChanged ? { metadata } : {}),
		})
	}
	if (owner.ownerId !== undefined) {
		await c.auth.audit({
			action: 'app.owner.set',
			resourceType: 'app',
			resourceId: id,
			metadata: { ownerId: owner.ownerId, previousOwnerId: existing.owner_id },
		})
	}
	notifyCatalogChanged(c)
	return toAppDto(row)
}

/** Delete an application with its environments; `approved` when an approved request does, under the leases it holds and keeps. */
export async function deleteAppUseCase(c: RegistryUseCaseContext, id: string, approved?: ApprovedAppDeletion): Promise<DeleteAppResponse> {
	const registry = c.repositories.registry
	const envs = await registry.listAppEnvs(id)
	const held = approved === undefined ? null : approvedLeases(approved, envs)
	await assertNoDevSandboxes(c, envs)
	requireHumanForProtectedDelete(c.auth, c.admission, envs)
	await assertNoExclusiveNamespace(c, id)
	// Read the routed namespaces BEFORE the delete: afterwards the rows that name them are gone.
	const namespaceIds = routedNamespaceIds(envs)
	// Only the environments whose protection was checked, at those generations.
	const expected = envs.map((row) => ({ env: row.env, generation: row.generation }))
	const changed = async (): Promise<never> => {
		const now = await registry.listAppEnvs(id)
		if ((await registry.getApp(id)) === null) fail(404, 'app not found')
		await assertNoDevSandboxes(c, now)
		await assertNoExclusiveNamespace(c, id)
		fail(409, `app ${id} changed while the request ran; nothing was released or deleted, retry`)
	}
	// The provider removes first, so a refusal or failure leaves the application registered for a retry, and the delete
	// runs under the run leases the removal took, so no run deploys an environment between the two.
	const deleteUnder = async (leases: readonly Lease[] | null): Promise<readonly string[]> => {
		const seen = approved === undefined
			? undefined
			: { createdAt: approved.createdAt, repoUrl: approved.repoUrl, lease: { key: approved.lease.key, holder: approved.lease.fence().holder } }
		const claims = await registry.listNamespaceResourceClaimsForApp(id)
		if (claims.length === 0) {
			if (leases !== null) {
				if ((await registry.deleteAppReleasingClaims(id, expected, runLeaseFence(leases), seen)) === null) await changed()
				return []
			}
			try {
				if (!(await registry.deleteApp(id, expected, seen))) fail(404, 'app not found')
			} catch (cause) {
				if (cause instanceof AppEnvLeaseHeldError) fail(409, `${cause.message}; retry`)
				if (cause instanceof AppEnvChangedError) fail(409, `app ${id} changed while the request ran; retry`)
				throw cause
			}
			return []
		}
		// Every environment's run lease, not only the claimed ones': the delete takes them all.
		const leased = envs.map((row) => ({ appId: row.app_id, env: row.env }))
		const released = await releaseClaimsAndDelete(
			c,
			`app ${id}`,
			leased,
			'app.delete',
			(fence) => registry.deleteAppReleasingClaims(id, expected, fence, seen),
			leases,
		)
		if (released === null) return changed()
		return released.auditFailures
	}
	const { lines: provider, result: releaseAuditFailures } = await removeFromProvider(c, envs, deleteUnder, held)
	// Committed: every audit entry and hook runs whatever the others do; only a republish failure answers an error.
	const deleteAuditFailure = await auditCommitted('app.delete', () => c.auth.audit({ action: 'app.delete', resourceType: 'app', resourceId: id }))
	notifyCatalogChanged(c)
	await syncChangedNamespaceProxies(c.namespaceProxyChanged, namespaceIds)
	return { ok: true, ...provider, ...committedAuditWarning('The delete', [...releaseAuditFailures, deleteAuditFailure]) }
}

/** The deployment namespaces whose proxy manifest lists one of these environments. */
function routedNamespaceIds(envs: readonly AppEnvRow[]): string[] {
	const ids: string[] = []
	for (const row of envs) {
		if (row.namespace_id !== null) ids.push(row.namespace_id)
	}
	return ids
}

/** The person who creates an application, also through a client acting for them; a service key, or no principal, names nobody. */
export function firstOwner(auth: AuthContext): string | null {
	return auth.principal?.type === 'user' ? auth.principal.id : null
}

export function toAppDto(row: AppRow): AppDto {
	return {
		id: row.id,
		repoUrl: row.repo_url,
		defaultBranch: row.default_branch,
		workerDir: row.worker_dir,
		buildCmd: row.build_cmd,
		configPath: row.config_path,
		githubConnectionId: row.github_connection_id,
		githubInstallationId: row.github_installation_id,
		ownerId: row.owner_id,
		createdAt: row.created_at,
	}
}

/**
 * The application as a builder reads it, with its key and in its connection receipt: without the owner, because a
 * released builder parses both strictly and stops deploying at a field it does not know.
 */
export function toBuilderAppDto(row: AppRow): AppDto {
	const { ownerId: _ownerId, ...app } = toAppDto(row)
	return app
}

/**
 * Changing what a deploy of an app with a protected environment runs, or where it comes from, takes a person, unless
 * the `registry` mode of every one is `off` (ADR-0083 §3); one that does not exist yet but starts protected counts, as the
 * gate counts it. With nothing `changed` but the owner, the gate let the write through, so the owner or the protection
 * changed since, and it judges a retry again. Answers the protected environments that exist, at their generations.
 */
async function requirePersonToChangeApp(
	c: RegistryUseCaseContext,
	appId: string,
	changed: readonly string[],
): Promise<{ readonly env: string; readonly generation: number }[]> {
	const appEnvs = await c.repositories.registry.listAppEnvs(appId)
	const protectedEnvs = appEnvs.filter((row) => row.protected === 1)
	const absent = await absentStartingProtected(c.repositories.registry, appId, appEnvs)
	const guarded = [...protectedEnvs, ...absent].find((row) => !gatePasses(row, 'registry'))
	if (guarded !== undefined && changed.length === 0) failAppChanged(appId)
	requirePersonToRedirect(c.auth, c.admission, guarded?.env ?? null, `its application's ${changed.join(', ')}`)
	return protectedEnvs.map((row) => ({ env: row.env, generation: row.generation }))
}

function failAppChanged(appId: string): never {
	fail(409, `app ${appId} changed while the request ran; retry`)
}

/** The fields of `appFields` whose value differs from the stored one. A `null` keeps the stored value (`updateApp`). */
function changedAppFields(existing: AppRow, input: AppOptionalFields): ReturnType<typeof appFields> {
	const differs = (value: string | null | undefined, stored: string | null): value is string =>
		value !== undefined && value !== null && value !== stored
	return {
		...(differs(input.defaultBranch, existing.default_branch) ? { defaultBranch: input.defaultBranch } : {}),
		...(differs(input.workerDir, existing.worker_dir) ? { workerDir: input.workerDir } : {}),
		...(differs(input.buildCmd, existing.build_cmd) ? { buildCmd: input.buildCmd } : {}),
		...(differs(input.configPath, existing.config_path) ? { configPath: input.configPath } : {}),
	}
}

function appFields(input: AppOptionalFields): {
	defaultBranch?: string
	workerDir?: string | null
	buildCmd?: string | null
	configPath?: string | null
} {
	return {
		...(input.defaultBranch === undefined ? {} : { defaultBranch: input.defaultBranch }),
		...(input.workerDir === undefined ? {} : { workerDir: input.workerDir }),
		...(input.buildCmd === undefined ? {} : { buildCmd: input.buildCmd }),
		...(input.configPath === undefined ? {} : { configPath: input.configPath }),
	}
}

/** What resolving an application's source reads: the connections, the provider and GitHub, never the caller. */
export type SourceReadContext = Pick<RegistryUseCaseContext, 'repositories' | 'provider' | 'commits' | 'signal'>

export async function sourceBindingFields(
	c: SourceReadContext,
	input: AppOptionalFields,
	repoUrl: string,
	existing?: AppRow,
): Promise<{ githubConnectionId?: string | null; githubInstallationId?: number | null }> {
	const bindsSource = input.githubInstallationId !== undefined || input.resolveInstallationId === true
	if (c.provider.source === undefined) {
		if (input.githubInstallationId === null) return { githubInstallationId: null }
		if (bindsSource) fail(409, `provider ${c.provider.id} deploys public sources only`)
		return {}
	}
	if (existing?.github_connection_id !== null && existing?.github_connection_id !== undefined) {
		if (repoOwnerChanged(existing.repo_url, repoUrl) || input.githubInstallationId === null) {
			fail(409, 'an application source connection cannot be reassigned')
		}
	}
	if (input.githubInstallationId === null) return { githubConnectionId: null, githubInstallationId: null }
	if (!bindsSource) return {}
	const repository = parseGitHubRepo(repoUrl)
	if (repository === null) fail(400, 'a private source must be a GitHub repository')
	const connection = await c.repositories.githubConnections.getConnectionByOwner(repository.owner)
	if (connection === null) fail(409, 'the repository owner has no GitHub source connection')
	if (
		existing?.github_connection_id !== null && existing?.github_connection_id !== undefined
		&& existing.github_connection_id !== connection.connectionId
	) {
		fail(409, 'an application source connection cannot be reassigned')
	}
	if (input.githubInstallationId !== undefined && input.githubInstallationId !== connection.installationId) {
		fail(409, 'the GitHub installation does not match the repository owner')
	}
	return { githubConnectionId: connection.connectionId, githubInstallationId: connection.installationId }
}

/**
 * A provider that refuses anonymous reads takes a repository without a binding only when its owner has a connection to
 * read it through (ADR-0029), which it answers; null where the repository is read through its own binding or as public.
 */
export async function assertSourceReadable(
	c: SourceReadContext,
	repoUrl: string,
	githubConnectionId: string | null,
): Promise<ProviderSourceBinding | null> {
	if (githubConnectionId !== null || c.provider.source?.anonymous !== 'refused') return null
	if (parseGitHubRepo(repoUrl) === null) fail(400, "this installation reads only GitHub repositories, each through its owner's GitHub App connection")
	return (await ownerConnectionBinding(c.repositories.githubConnections, repoUrl)) ?? fail(409, anonymousSourceRefusal(repoUrl))
}

/**
 * The branch a manual deploy of a new app, or of an app moved to another repository, resolves: the one the request names,
 * else the repository's default branch on GitHub, read through the binding the app gets. Only a source Control has no
 * reader for keeps `main`.
 */
export async function newAppDefaultBranch(
	c: SourceReadContext,
	requested: string | undefined,
	repoUrl: string,
	binding: { readonly githubConnectionId?: string | null; readonly githubInstallationId?: number | null },
): Promise<string> {
	if (requested !== undefined) return requested
	if (c.commits === undefined || parseGitHubRepo(repoUrl) === null) return 'main'
	const connectionId = binding.githubConnectionId ?? null
	const installationId = binding.githubInstallationId ?? null
	try {
		return await c.commits.defaultBranch({
			repoUrl,
			...(connectionId === null || installationId === null ? {} : { sourceBinding: { connectionId, installationId } }),
			signal: c.signal,
		})
	} catch (cause) {
		if (!(cause instanceof SourceFailure)) throw cause
		fail(...defaultBranchFailure(cause, repoUrl))
	}
}

/** A refusal a retry cannot change is a 409 that names the remedy; a failure that may pass on retry is a 502. */
function defaultBranchFailure(cause: SourceFailure, repoUrl: string): [409 | 502, string] {
	const instead = 'or name the branch with defaultBranch'
	const refusal = sourceRefusal(cause, repoUrl)
	return refusal === null
		? [502, `could not read the default branch of ${repoUrl} from GitHub (${cause.code}); retry, ${instead}`]
		: [409, `${refusal}, ${instead}`]
}

/** What a source read GitHub refused for good says to do; `null` for a failure that may pass on retry. */
export function sourceRefusal(cause: SourceFailure, repoUrl: string): string | null {
	switch (cause.code) {
		// The message is Control's own (`anonymousSourceRefusal`), never GitHub's text.
		case 'connection_required':
			return cause.message
		case 'installation_not_found':
			return `the GitHub App installation of the repository's owner does not cover ${repoUrl}: add the repository to it`
		case 'credentials_invalid':
			return `GitHub refused the source connection's App key for ${repoUrl}: reconcile the connection in Settings → Source`
		case 'ref_not_found':
			return `GitHub shows no repository ${repoUrl} to this installation: check the URL and the GitHub App's access`
		default:
			return null
	}
}

function repoOwnerChanged(currentRepoUrl: string, nextRepoUrl: string): boolean {
	const current = parseGitHubRepo(currentRepoUrl)
	const next = parseGitHubRepo(nextRepoUrl)
	if (current === null || next === null) return currentRepoUrl !== nextRepoUrl
	return current.owner.toLowerCase() !== next.owner.toLowerCase()
}

/**
 * Release a delete's claims in its own transaction (`write`) once the provider confirms each resource gone; null when it
 * did not apply. A name freed over a gone resource makes nothing adoptable (ADR-0034), so `app.manage` suffices.
 */
export async function releaseClaimsAndDelete(
	c: RegistryUseCaseContext,
	subject: string,
	leased: readonly ResourceClaimOwner[],
	via: 'app.env.delete' | 'app.delete',
	write: (fence: ClaimReleaseFence) => Promise<readonly NamespaceResourceClaimRow[] | null>,
	/** The run leases of `leased` the caller already holds (`releaseGoneResourceClaims`' `runLeases`); null takes them. */
	runLeases: readonly Lease[] | null = null,
): Promise<CommittedClaimRelease | null> {
	if (c.provider.namespaces?.claimedResources === undefined) {
		const claims = (await Promise.all(leased.map((owner) => c.repositories.registry.listNamespaceResourceClaimsForApp(owner.appId, owner.env)))).flat()
		const byNamespace = new Map<string, string[]>()
		for (const claim of claims) {
			const keys = byNamespace.get(claim.namespace_id) ?? []
			keys.push(claim.resource_key)
			byNamespace.set(claim.namespace_id, keys)
		}
		const held = [...byNamespace].map(([namespaceId, keys]) => `${namespaceId} (${keys.join(', ')})`).join(', ')
		fail(
			409,
			`${subject} still holds deployment namespace resource claims: ${held}; provider ${c.provider.id} cannot confirm that a claimed resource is gone, so it releases no claim`,
		)
	}
	return releaseGoneResourceClaims(c, subject, leased, { via, write, ...(runLeases === null ? {} : { runLeases }) })
}

/** A namespace exclusive to the app names it (`ON DELETE RESTRICT`), so the app outlives the namespace's removal. */
export async function assertNoExclusiveNamespace(c: Pick<RegistryUseCaseContext, 'repositories'>, id: string): Promise<void> {
	const exclusive = (await c.repositories.registry.listDeploymentNamespaces()).filter((row) => row.exclusive_app_id === id).map((row) => row.id)
	if (exclusive.length === 0) return
	fail(
		409,
		`app ${id} has the exclusive deployment namespace ${exclusive.join(', ')}; delete its environments, remove the namespace `
			+ `(fabrika control namespaces remove --namespace=${exclusive[0]}), then delete the app`,
	)
}

/**
 * Deleting a `dev` environment would drop its sandbox records and leave their Box sandboxes, proxy secrets and source
 * keys behind, and deleting the environment the workspaces belong to (the authoring one) would delete workspaces that a
 * sandbox row still names. Either waits until each workspace sandbox was removed: by abandoning the workspace, or by
 * maintenance.
 */
export async function assertNoDevSandboxes(c: Pick<RegistryUseCaseContext, 'repositories'>, envs: readonly AppEnvRow[]): Promise<void> {
	for (const appEnv of envs) {
		const sandboxes = appEnv.kind === 'dev'
			? await c.repositories.devSandboxes.listByEnvironment(appEnv.app_id, appEnv.env)
			: await c.repositories.devSandboxes.listByWorkspaceEnvironment(appEnv.app_id, appEnv.env)
		if (sandboxes.length === 0) continue
		const holder = appEnv.kind === 'dev' ? 'dev environment' : 'the workspaces of environment'
		fail(
			409,
			`${holder} ${appEnv.app_id}/${appEnv.env} still ${appEnv.kind === 'dev' ? 'has' : 'have'} ${sandboxes.length} workspace sandbox(es) (workspaces `
				+ `${sandboxes.map((row) => row.workspace_id).join(', ')}); delete those workspaces with delete_workspace, or wait for `
				+ 'maintenance to remove idle ones, then retry',
		)
	}
}

export async function requireApp(c: RegistryUseCaseContext, appId: string): Promise<AppRow> {
	const app = await c.repositories.registry.getApp(appId)
	if (app === null) fail(404, 'app not found')
	return app
}
