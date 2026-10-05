import { PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { publicJobSchema, testDefinition, testPlan } from '../src/consumer/test-harness'
import { fileSchema } from '../src/model'
import { connectedBuilder, connectedProjectSchema } from './connected-builder'

test('binding-scoped OAuth authority can create and immediately read its newly assigned project', async () => {
	const h = await connectedBuilder()
	try {
		const created = await h.call('create_project', {
			name: 'New workshop',
			brief: 'Create a project before its opaque ID exists.',
			plan: testPlan,
			bindingId: h.binding.id,
			definition: testDefinition('Workshop'),
			idempotencyKey: 'create-new-workshop',
		})
		expect(created.isError, JSON.stringify(created.content)).not.toBe(true)
		const state = connectedProjectSchema.parse(created.structuredContent)
		expect((await h.call('get_project', { projectId: state.project.id })).isError).not.toBe(true)
	} finally {
		await h.close()
	}
})

test('real IAM OAuth and modern MCP create an arbitrary SQL-bound project, recover checks, save feedback and revoke refresh', async () => {
	const h = await connectedBuilder()
	try {
		const definition = testDefinition('WorkshopReservation')
		const input = {
			name: 'Workshop reservations',
			brief: 'Track an arbitrary workshop reservation model.',
			plan: testPlan,
			bindingId: h.binding.id,
			definition,
			idempotencyKey: 'create-workshop',
		}
		const toolNames = (await h.client.listTools()).tools.map(tool => tool.name)
		expect(toolNames).toContain('create_project')
		expect(toolNames).not.toContain('approve_review')
		expect((await fetch(`${h.server.url}mcp`, { headers: { [PROXY_TOKEN_HEADER]: h.issued.access_token } })).status).toBe(401)
		expect((await h.auth.token(h.issued.exchange)).status).toBe(400)
		const created = await h.call('create_project', input)
		expect(created.isError, JSON.stringify(created.content)).not.toBe(true)
		let state = connectedProjectSchema.parse(created.structuredContent)
		expect(connectedProjectSchema.parse((await h.call('create_project', input)).structuredContent).project.id).toBe(state.project.id)
		expect((await h.store.revision(state.revision.id)).definition).toEqual(definition)
		expect((await h.call('create_project', { ...input, bindingId: uuidv7() })).isError).toBe(true)
		const source = z.object({ files: z.array(fileSchema) }).parse(
			(await h.call('read_files', {
				projectId: state.project.id,
				paths: ['src/app.ts', 'src/server.ts'],
			})).structuredContent,
		)
		expect(source.files.find(file => file.path === 'src/app.ts')?.content).toContain('WorkshopReservation')
		const checkInput = { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'check-workshop' }
		const accepted = publicJobSchema.parse((await h.call('check_revision', checkInput)).structuredContent)
		expect(accepted.status).toBe('queued')
		expect(publicJobSchema.parse((await h.call('check_revision', checkInput)).structuredContent).id).toBe(accepted.id)
		h.execution.loseNextObservation = true
		await expect(h.runtime.execute({ operationId: accepted.id })).rejects.toThrow()
		expect((await h.store.job(accepted.id)).status).toBe('running')
		h.restart()
		await h.runtime.execute({ operationId: accepted.id })
		await h.runtime.execute({ operationId: accepted.id })
		const passed = publicJobSchema.parse((await h.call('get_job', { projectId: state.project.id, jobId: accepted.id })).structuredContent)
		expect(passed.status).toBe('passed')
		expect(h.execution.dispatches).toBe(1)
		const checked = await h.service.store.checkedJob(state.project.id, state.revision.id)
		if (!checked.artifact) throw new Error('Passed check has no artifact')
		expect((await h.service.store.artifact(checked.artifact)).revisionDigest).toBe(state.revision.digest)
		const feedback = {
			projectId: state.project.id,
			revisionId: state.revision.id,
			decision: 'changes_requested',
			note: 'Use the Workshop booking heading.',
		}
		const response = await fetch(`${h.server.url}api/reviews`, {
			method: 'POST',
			headers: { cookie: `__Host-px_session=${h.auth.fixture.sessionToken}`, origin: h.server.url.origin, 'content-type': 'application/json' },
			body: JSON.stringify(feedback),
		})
		expect(response.status, await response.clone().text()).toBe(200)
		expect(
			z.object({ reviews: z.array(z.object({ note: z.string() })) }).parse(
				(await h.call('get_project', { projectId: state.project.id })).structuredContent,
			).reviews.at(-1)?.note,
		).toBe(feedback.note)
		state = connectedProjectSchema.parse(
			(await h.call('apply_changes', {
				projectId: state.project.id,
				baseRevision: state.revision.id,
				plan: testPlan,
				definition,
				changes: [{ path: 'src/app.ts', content: 'invalid TypeScript !!!' }],
			})).structuredContent,
		)
		const failed = publicJobSchema.parse(
			(await h.call('check_revision', { ...checkInput, revisionId: state.revision.id, idempotencyKey: 'bad-source' })).structuredContent,
		)
		await h.drain()
		expect((await h.service.store.job(failed.id)).status).toBe('failed')
		await h.auth.revoke()
		expect(
			(await h.auth.token({
				grant_type: 'refresh_token',
				client_id: h.auth.fixture.clientId,
				resource: `${h.server.url.origin}/mcp`,
				refresh_token: h.issued.refresh_token,
			})).status,
		).toBe(400)
	} finally {
		await h.close()
	}
})
