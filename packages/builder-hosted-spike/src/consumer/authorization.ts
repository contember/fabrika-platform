import type { AuthContext, DownstreamDelegationGrant } from '@fabrika/auth'
import { fitsDownstreamDelegationGrant } from '@fabrika/auth-core'
import { z } from 'zod'
import type { BuilderBinding } from '../bindings'
import { BuilderError, idSchema } from '../model'
import type { SqlBuilderStore } from '../persistence/repository'

export function requireInteractiveSession(auth: AuthContext): string {
	if (auth.principal?.type !== 'user' || auth.authentication?.kind !== 'session') {
		throw new BuilderError('A verified interactive session is required.', 403)
	}
	return auth.principal.id
}

export function requireMcpOAuth(auth: AuthContext): string {
	if (!auth.principal || auth.authentication?.kind !== 'oauth') {
		throw new BuilderError('A builder-resource OAuth credential is required.', 403)
	}
	return auth.principal.id
}

export function requireCreationPermission(auth: AuthContext, organization: string): string {
	const actor = requireMcpOAuth(auth)
	if (!auth.can('project.create', { type: 'organization', value: organization })) {
		throw new BuilderError('You do not have permission to create a project in this organization.', 403)
	}
	return actor
}

export function requireDownstreamConsent(auth: AuthContext, requested: DownstreamDelegationGrant): string {
	const actor = requireMcpOAuth(auth)
	if (auth.authentication?.kind !== 'oauth' || !fitsDownstreamDelegationGrant(requested, auth.authentication.downstream)) {
		throw new BuilderError('The selected binding requires consent for these exact application and environment coordinates.', 403)
	}
	return actor
}

export function authorizeProject(auth: AuthContext, action: string, projectId: string): string {
	if (!auth.principal || !auth.can(action, { type: 'project', value: projectId })) {
		throw new BuilderError('Project not found.', 404)
	}
	return auth.principal.id
}

export function authorizeBindingCreation(auth: AuthContext, binding: BuilderBinding): string {
	const scope = { type: 'binding', value: binding.id }
	if (auth.principal?.type !== 'user' || !auth.can('project.create', scope) || !auth.can('project.read', scope)) {
		throw new BuilderError('Binding not found.', 404)
	}
	return auth.principal.id
}

export function authorizedBindingIds(store: SqlBuilderStore, auth: AuthContext, action: string): string[] {
	const scopes = auth.scopedTo(action, 'binding')
	const ids = [...new Set(scopes ?? [])].filter((id) => idSchema.safeParse(id).success && auth.can(action, { type: 'binding', value: id }))
	if (ids.length > store.limits.maxProjects) throw new BuilderError('Binding scope count exceeds the configured project limit.', 400)
	return ids
}

export async function resolveBoundProjectAuthorization(
	store: SqlBuilderStore,
	auth: AuthContext,
	action: string,
	projectId: string,
): Promise<string> {
	if (!auth.principal) throw new BuilderError('Project not found.', 404)
	if (auth.can(action, { type: 'project', value: projectId })) return auth.principal.id
	if (!idSchema.safeParse(projectId).success || !authorizedBindingIds(store, auth, action).length) {
		throw new BuilderError('Project not found.', 404)
	}
	try {
		const project = await store.project(projectId)
		if (project.bindingId === undefined) throw new BuilderError('Project not found.', 404)
		const metadata = await store.binding(projectId)
		if (!metadata || !auth.can(action, { type: 'binding', value: metadata.binding.id })) throw new BuilderError('Project not found.', 404)
		return auth.principal.id
	} catch (error) {
		if (error instanceof BuilderError || error instanceof z.ZodError || error instanceof SyntaxError) {
			throw new BuilderError('Project not found.', 404)
		}
		throw error
	}
}
