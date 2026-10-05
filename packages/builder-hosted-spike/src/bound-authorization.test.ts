import type { AuthContext } from '@fabrika/auth'
import { type PermissionEntry, permits, scopedValues, uuidv7 } from '@fabrika/auth-core'
import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { boundCreationSchema, boundStarterFiles, type BuilderBinding } from './bindings'
import { authorizeBindingCreation, resolveBoundProjectAuthorization } from './consumer/authorization'
import { readableProjects } from './consumer/queries'
import { testAuth, testBinding, testDefinition, testPlan } from './consumer/test-harness'
import type { Project } from './model'
import type { SqlBuilderStore } from './persistence/repository'
import { sqliteHarness } from './persistence/test-harness'

function context(entries: PermissionEntry[], actor = 'reader'): AuthContext {
	return {
		...testAuth(),
		principal: { id: actor, type: 'user', label: actor },
		can: (action, scope) => permits(entries, action, scope),
		scopedTo: (action, dimension) => scopedValues(entries, action, dimension),
	}
}

function grant(action: string, bindingId: string): PermissionEntry {
	return { action, scope: { type: 'binding', value: bindingId }, source: 'grant' }
}

function harness(maxProjects = 100) {
	const h = sqliteHarness({ maxProjects })
	h.sqlite.exec(readFileSync(`${import.meta.dir}/persistence/migrations/0003_project_bindings.sql`, 'utf8'))
	return h
}

async function boundProject(store: SqlBuilderStore, preset: BuilderBinding): Promise<Project> {
	const input = boundCreationSchema.parse({
		bindingId: preset.id,
		name: preset.application.appId,
		brief: 'Authorization fixture',
		plan: testPlan,
		definition: testDefinition(),
		idempotencyKey: `create-${preset.id}`,
	})
	return store.createBoundProject(input, preset, 'fixture-creator', boundStarterFiles(input.name, input.brief, input.definition))
}

test('actual binding-scoped IAM grants authorize the new project without unscoped or project-ID grants', async () => {
	const h = harness()
	try {
		const preset = testBinding('selected')
		const actions = ['project.read', 'project.write', 'project.review', 'project.deploy', 'project.pull-request.create', 'project.pull-request.merge']
		const caller = context([grant('project.create', preset.id), ...actions.map((action) => grant(action, preset.id))])
		expect(caller.authentication?.kind).toBe('oauth')
		expect(caller.can('project.create')).toBe(false)
		expect(caller.can('project.read')).toBe(false)
		expect(caller.scopedTo('project.read', 'project')).toEqual([])
		expect(authorizeBindingCreation(caller, preset)).toBe('reader')
		const project = await boundProject(h.store, preset)
		for (const action of actions) {
			expect(caller.can(action, { type: 'project', value: project.id })).toBe(false)
			expect(await resolveBoundProjectAuthorization(h.store, caller, action, project.id)).toBe('reader')
		}
		expect(await readableProjects(h.store, caller, { limit: 2 })).toEqual({ items: [project], next: null })
	} finally {
		h.sqlite.close()
	}
})

test('creation requires create and read on the same selected binding and preserves global native grants', () => {
	const selected = testBinding('selected')
	const foreign = testBinding('foreign')
	const createOnly = context([grant('project.create', selected.id)])
	const readOnly = context([grant('project.read', selected.id)])
	const split = context([grant('project.create', selected.id), grant('project.read', foreign.id)])
	for (const caller of [createOnly, readOnly, split]) expect(() => authorizeBindingCreation(caller, selected)).toThrow('Binding not found.')
	const both = context([grant('project.create', selected.id), grant('project.read', selected.id)])
	expect(authorizeBindingCreation(both, selected)).toBe('reader')
	expect(() => authorizeBindingCreation(both, foreign)).toThrow('Binding not found.')
	const global = context([{ action: 'project.*', scope: null, source: 'grant' }])
	expect(authorizeBindingCreation(global, selected)).toBe('reader')
	expect(() => authorizeBindingCreation({ ...global, principal: null }, selected)).toThrow('Binding not found.')
})

test('binding fallback is action-specific and adds no creator or organization authority', async () => {
	const h = harness()
	try {
		const selected = testBinding('selected')
		const foreign = testBinding('same-org-foreign')
		const project = await boundProject(h.store, selected)
		const other = await boundProject(h.store, foreign)
		expect(selected.organizationId).toBe(foreign.organizationId)
		const reader = context([grant('project.read', selected.id)])
		await expect(resolveBoundProjectAuthorization(h.store, reader, 'project.write', project.id)).rejects.toMatchObject({
			status: 404,
			message: 'Project not found.',
		})
		await expect(resolveBoundProjectAuthorization(h.store, reader, 'project.read', other.id)).rejects.toMatchObject({
			status: 404,
			message: 'Project not found.',
		})
		const createOnlyOwner = context([grant('project.create', selected.id)], project.createdBy)
		await expect(resolveBoundProjectAuthorization(h.store, createOnlyOwner, 'project.read', project.id)).rejects.toMatchObject({ status: 404 })
		const organization = context([{ action: 'project.read', scope: { type: 'organization', value: selected.organizationId }, source: 'grant' }])
		await expect(resolveBoundProjectAuthorization(h.store, organization, 'project.read', project.id)).rejects.toMatchObject({ status: 404 })
		const changedBinding = context([grant('project.read', uuidv7())])
		await expect(resolveBoundProjectAuthorization(h.store, changedBinding, 'project.read', project.id)).rejects.toMatchObject({ status: 404 })
		await expect(resolveBoundProjectAuthorization(h.store, reader, 'project.read', uuidv7())).rejects.toMatchObject({
			status: 404,
			message: 'Project not found.',
		})
		expect(await readableProjects(h.store, createOnlyOwner, { limit: 2 })).toEqual({ items: [], next: null })
	} finally {
		h.sqlite.close()
	}
})

test('direct project and global grants retain native semantics without binding metadata lookups', async () => {
	const h = harness()
	try {
		const legacy = await h.store.createProject('Legacy', 'Brief', testPlan, 'creator')
		const bound = await boundProject(h.store, testBinding('bound'))
		const scoped = context([{ action: 'project.*', scope: { type: 'project', value: legacy.id }, source: 'grant' }])
		const global = context([{ action: 'project.*', scope: null, source: 'grant' }])
		const lookup = spyOn(h.store, 'binding')
		try {
			expect(await resolveBoundProjectAuthorization(h.store, scoped, 'project.read', legacy.id)).toBe('reader')
			expect(await resolveBoundProjectAuthorization(h.store, scoped, 'project.write', legacy.id)).toBe('reader')
			expect(await resolveBoundProjectAuthorization(h.store, global, 'project.read', bound.id)).toBe('reader')
			expect(await readableProjects(h.store, scoped, { limit: 10 })).toEqual({ items: [legacy], next: null })
			expect(await readableProjects(h.store, global, { limit: 10 })).toEqual({ items: [legacy, bound], next: null })
			expect(lookup).not.toHaveBeenCalled()
		} finally {
			lookup.mockRestore()
		}
	} finally {
		h.sqlite.close()
	}
})

test('anonymous and ungranted callers are refused before SQL access', async () => {
	const h = harness()
	const sql = spyOn(h.db, 'prepare')
	try {
		const denied = context([])
		const anonymous = { ...context([{ action: 'project.*', scope: null, source: 'grant' }]), principal: null }
		for (const caller of [denied, anonymous]) {
			await expect(resolveBoundProjectAuthorization(h.store, caller, 'project.read', uuidv7())).rejects.toMatchObject({ status: 404 })
		}
		expect(await readableProjects(h.store, denied, { limit: 10 })).toEqual({ items: [], next: null })
		await expect(readableProjects(h.store, anonymous, { limit: 10 })).rejects.toMatchObject({ status: 403 })
		expect(sql).not.toHaveBeenCalled()
	} finally {
		sql.mockRestore()
		h.sqlite.close()
	}
})

test('authorization uses the durable snapshot rather than mutable configuration or inferred legacy bindings', async () => {
	const h = harness()
	try {
		const preset = testBinding('original')
		const project = await boundProject(h.store, preset)
		const original = await h.store.binding(project.id)
		const caller = context([grant('project.read', preset.id)])
		preset.organizationId = 'changed-org'
		preset.application.appId = 'changed-application'
		preset.application.environment = 'production'
		expect(await resolveBoundProjectAuthorization(h.store, caller, 'project.read', project.id)).toBe('reader')
		expect(await h.store.binding(project.id)).toEqual(original)
		const legacy = await h.store.createProject('Legacy', 'Brief', testPlan, project.createdBy)
		await expect(resolveBoundProjectAuthorization(h.store, caller, 'project.read', legacy.id)).rejects.toMatchObject({ status: 404 })
		await h.db.prepare('DELETE FROM builder_project_bindings WHERE project_id = ?').bind(project.id).run()
		await expect(resolveBoundProjectAuthorization(h.store, caller, 'project.read', project.id)).rejects.toMatchObject({
			status: 404,
			message: 'Project not found.',
		})
		expect(await readableProjects(h.store, caller, { limit: 10 })).toEqual({ items: [], next: null })
	} finally {
		h.sqlite.close()
	}
})

test('binding ID, organization and app/environment mismatches fail closed with the same public error', async () => {
	const h = harness()
	try {
		const preset = testBinding('selected')
		const project = await boundProject(h.store, preset)
		const caller = context([grant('project.read', preset.id)])
		const columns = [
			{ name: 'binding_id', original: preset.id, changed: uuidv7() },
			{ name: 'organization_id', original: preset.organizationId, changed: 'another-org' },
			{ name: 'app_id', original: preset.application.appId, changed: 'another-application' },
			{ name: 'environment', original: preset.application.environment, changed: 'production' },
		]
		for (const column of columns) {
			await h.db.prepare(`UPDATE builder_project_bindings SET ${column.name} = ? WHERE project_id = ?`).bind(column.changed, project.id).run()
			await expect(resolveBoundProjectAuthorization(h.store, caller, 'project.read', project.id))
				.rejects.toMatchObject({ status: 404, message: 'Project not found.' })
			await h.db.prepare(`UPDATE builder_project_bindings SET ${column.name} = ? WHERE project_id = ?`).bind(column.original, project.id).run()
		}
		await h.db.prepare('UPDATE builder_project_bindings SET document = ? WHERE project_id = ?').bind('{invalid JSON', project.id).run()
		await expect(resolveBoundProjectAuthorization(h.store, caller, 'project.read', project.id)).rejects.toMatchObject({
			status: 404,
			message: 'Project not found.',
		})
		await expect(readableProjects(h.store, caller, { limit: 1 })).rejects.toMatchObject({ status: 404, message: 'Project not found.' })
	} finally {
		h.sqlite.close()
	}
})

test('mixed binding/project grants filter before the SQL limit and paginate only authorized cursors', async () => {
	const h = harness()
	try {
		const projects: Project[] = []
		const permissions: PermissionEntry[] = []
		for (let index = 0; index < 8; index++) {
			if (index === 4) {
				const project = await h.store.createProject('Direct legacy', 'Brief', testPlan, 'creator')
				projects.push(project)
				permissions.push({ action: 'project.read', scope: { type: 'project', value: project.id }, source: 'grant' })
			} else {
				const preset = testBinding(`application-${index}`)
				projects.push(await boundProject(h.store, preset))
				if ([1, 3, 6].includes(index)) permissions.push(grant('project.read', preset.id))
			}
		}
		const caller = context(permissions)
		const visible = projects.filter((_project, index) => [1, 3, 4, 6].includes(index))
		const first = await readableProjects(h.store, caller, { limit: 2 })
		expect(first.items).toEqual(visible.slice(0, 2))
		expect(first.next).toBe(visible[1]?.id ?? null)
		if (!first.next) throw new Error('Expected authorized cursor')
		const second = await readableProjects(h.store, caller, { after: first.next, limit: 2 })
		expect(second).toEqual({ items: visible.slice(2), next: null })
		const hidden = projects[0]
		if (!hidden) throw new Error('Expected hidden project')
		await expect(readableProjects(h.store, caller, { after: hidden.id, limit: 2 })).rejects.toMatchObject({
			status: 404,
			message: 'Project not found.',
		})
		await expect(readableProjects(h.store, caller, { after: uuidv7(), limit: 2 })).rejects.toMatchObject({ status: 404, message: 'Project not found.' })
	} finally {
		h.sqlite.close()
	}
})

test('binding scope SQL parameters respect the configured project bound', async () => {
	const h = harness(2)
	const sql = spyOn(h.db, 'prepare')
	try {
		const caller = context([grant('project.read', uuidv7()), grant('project.read', uuidv7()), grant('project.read', uuidv7())])
		await expect(readableProjects(h.store, caller, { limit: 1 })).rejects.toMatchObject({ status: 400 })
		expect(sql).not.toHaveBeenCalled()
	} finally {
		sql.mockRestore()
		h.sqlite.close()
	}
})
