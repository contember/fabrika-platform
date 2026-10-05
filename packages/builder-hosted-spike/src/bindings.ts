import type { AuthContext } from '@fabrika/auth'
import type { DataDefinition } from '@fabrika/data-contract'
import { z } from 'zod'
import { idempotencyKeySchema } from './consumer/inputs'
import { BuilderError, definitionSchema, idSchema, planSchema, type SourceFile } from './model'
import { digestSchema, providerEnvelopeSchema } from './persistence/contracts'

const referenceSchema = z.string().trim().min(1).max(200)
export const builderBindingSchema = z.object({
	id: idSchema,
	organizationId: referenceSchema,
	repository: z.object({
		owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/),
		name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
		baseBranch: referenceSchema,
		connectionId: referenceSchema,
	}).strict(),
	application: z.object({
		appId: referenceSchema,
		environment: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/),
	}).strict(),
	sourceBindingId: referenceSchema,
	executionTarget: providerEnvelopeSchema,
	dataRegistrationId: referenceSchema,
	dataConstraintsDigest: digestSchema,
}).strict()
export type BuilderBinding = z.infer<typeof builderBindingSchema>
export const projectBindingSchema = z.object({
	formatVersion: z.literal(1),
	projectId: idSchema,
	createdBy: referenceSchema,
	binding: builderBindingSchema,
}).strict()
export type ProjectBinding = z.infer<typeof projectBindingSchema>
export const boundCreationSchema = z.object({
	bindingId: idSchema,
	name: z.string().trim().min(1).max(100),
	brief: z.string().trim().min(1).max(4_000),
	plan: planSchema,
	definition: definitionSchema,
	idempotencyKey: idempotencyKeySchema,
}).strict()
export type BoundCreation = z.infer<typeof boundCreationSchema>

function freeze(value: unknown): void {
	if (typeof value !== 'object' || value === null) return
	for (const child of Object.values(value)) freeze(child)
	Object.freeze(value)
}

export function configuredBindings(bindings: readonly BuilderBinding[]): readonly BuilderBinding[] {
	const parsed = z.array(builderBindingSchema).parse(bindings)
	if (new Set(parsed.map((binding) => binding.id)).size !== parsed.length) throw new Error('Duplicate builder binding ID')
	const coordinates = parsed.map((binding) => JSON.stringify(binding.application))
	if (new Set(coordinates).size !== parsed.length) throw new Error('Duplicate builder application/environment binding')
	freeze(parsed)
	return parsed
}

export function canCreateWithBinding(auth: AuthContext, binding: BuilderBinding): boolean {
	return auth.principal?.type === 'user' && auth.can('project.create', { type: 'binding', value: binding.id })
}

export function selectBinding(auth: AuthContext, bindings: readonly BuilderBinding[], id: string): BuilderBinding {
	const binding = bindings.find((candidate) => candidate.id === id)
	if (!binding || !canCreateWithBinding(auth, binding)) throw new BuilderError('Binding not found.', 404)
	return binding
}

export function bindingView(binding: BuilderBinding) {
	return {
		id: binding.id,
		organizationId: binding.organizationId,
		repository: { owner: binding.repository.owner, name: binding.repository.name, baseBranch: binding.repository.baseBranch },
		application: { ...binding.application },
	}
}

export function boundStarterFiles(name: string, brief: string, definition: DataDefinition): SourceFile[] {
	const entities = JSON.stringify(definition.entities.map((entity) => entity.name))
	return [
		{ path: '.fabrika/intent/brief.md', content: brief },
		{
			path: 'src/app.ts',
			content: `export const title = ${JSON.stringify(name)}
export const entities: string[] = ${entities}
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

export function createApplication() {
	return {
		async fetch(request: Request): Promise<Response> {
			const path = new URL(request.url).pathname
			if (path === '/healthz' && request.method === 'GET') return Response.json({ status: 'ok' })
			if (path !== '/' || request.method !== 'GET') return new Response('Not found', { status: 404 })
			return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + escape(title) + '</title></head><body>'
				+ '<h1>' + escape(title) + '</h1><p>' + escape(${JSON.stringify(brief)}) + '</p><ul>'
				+ entities.map(entity => '<li>' + escape(entity) + '</li>').join('') + '</ul></body></html>',
				{ headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff' } })
		},
	}
}
`,
		},
		{
			path: 'src/server.ts',
			content: `import { createApplication } from './app'
export { createApplication } from './app'
const application = createApplication()
if (import.meta.main) Bun.serve({ hostname: '0.0.0.0', port: 3000, fetch: request => application.fetch(request) })
export default application
`,
		},
		{
			path: 'src/app.test.ts',
			content: `import { expect, test } from 'bun:test'
import { createApplication } from './app'
test('application responds without database or administrative credentials', async () => {
	const app = createApplication()
	expect((await app.fetch(new Request('http://app.test/'))).status).toBe(200)
	expect(await (await app.fetch(new Request('http://app.test/healthz'))).json()).toEqual({ status: 'ok' })
	expect((await app.fetch(new Request('http://app.test/unknown'))).status).toBe(404)
})
`,
		},
	]
}
