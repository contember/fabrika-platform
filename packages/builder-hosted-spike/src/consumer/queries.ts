import type { AuthContext } from '@fabrika/auth'
import { z } from 'zod'
import { BuilderError, idSchema, type Project, projectSchema } from '../model'
import type { Page } from '../persistence/contracts'
import type { SqlBuilderStore } from '../persistence/repository'
import { authorizedBindingIds, resolveBoundProjectAuthorization } from './authorization'

export async function readableProjects(
	store: SqlBuilderStore,
	auth: AuthContext,
	options: { after?: string; limit: number },
): Promise<Page<Project>> {
	if (!auth.principal) throw new BuilderError('A principal is required.', 403)
	if (options.after) await resolveBoundProjectAuthorization(store, auth, 'project.read', options.after)
	const scopes = auth.scopedTo('project.read', 'project')
	if (scopes === null) return store.projects(options)
	const allowed = [...new Set(scopes)].filter((id) => idSchema.safeParse(id).success && auth.can('project.read', { type: 'project', value: id }))
	const bindings = authorizedBindingIds(store, auth, 'project.read')
	if (!allowed.length && !bindings.length) return { items: [], next: null }
	const clauses = []
	if (allowed.length) clauses.push(`p.id IN (${allowed.map(() => '?').join(', ')})`)
	if (bindings.length) {
		clauses.push(
			`EXISTS (SELECT 1 FROM builder_project_bindings b WHERE b.project_id = p.id AND b.binding_id IN (${bindings.map(() => '?').join(', ')}))`,
		)
	}
	const { results } = await store.db.prepare(
		`SELECT p.document FROM builder_projects p WHERE p.id > ? AND (${clauses.join(' OR ')}) ORDER BY p.id LIMIT ?`,
	).bind(options.after ?? '', ...allowed, ...bindings, options.limit + 1).all<unknown>()
	const projects = results.map((row) => projectSchema.parse(JSON.parse(z.object({ document: z.string() }).parse(row).document)))
	for (const project of projects) await resolveBoundProjectAuthorization(store, auth, 'project.read', project.id)
	const items = projects.slice(0, options.limit)
	return { items, next: results.length > options.limit ? items.at(-1)?.id ?? null : null }
}
