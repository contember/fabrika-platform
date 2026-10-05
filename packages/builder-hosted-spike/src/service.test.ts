import { uuidv7 } from '@fabrika/auth-core'
import { expect, spyOn, test } from 'bun:test'
import { consumerHarness, testAuth, testPlan } from './consumer/test-harness'
import type { QueueMessage } from './persistence/contracts'
import type { BuilderService } from './service'

async function testProject(service: BuilderService, auth = testAuth()) {
	if (!auth.principal) throw new Error('Expected fixture principal')
	const project = await service.store.createProject('Test project', 'Build a team request demo', testPlan, auth.principal.id)
	return service.get(auth, project.id)
}

test('check acceptance survives response loss and reads a durable result without artifact coordinates', async () => {
	const h = consumerHarness()
	try {
		const auth = testAuth()
		const state = await testProject(h.service, auth)
		const job = await h.service.check(auth, state.project.id, state.revision.id, 'check-1')
		expect(job.status).toBe('queued')
		expect(h.execution.dispatches).toBe(0)
		expect(await h.service.check(auth, state.project.id, state.revision.id, 'check-1')).toEqual(job)
		const messages: QueueMessage[] = []
		await h.store.dispatch({
			send: async (message) => {
				messages.push(message)
			},
		})
		expect(messages).toEqual([{ operationId: job.id }])
		const pending = h.runtime.execute({ operationId: job.id })
		await h.execution.admitted
		expect((await h.service.job(auth, state.project.id, job.id)).status).toBe('running')
		h.execution.release()
		await pending
		const result = await h.service.job(auth, state.project.id, job.id)
		expect(result.status).toBe('passed')
		expect(result.operation.status).toBe('passed')
		expect(result).not.toHaveProperty('artifact')
		expect(result.operation).not.toHaveProperty('artifactId')
		expect(h.blobs.values.size).toBe(1)
		expect((await h.service.get(auth, state.project.id)).job?.id).toBe(job.id)
		expect((await h.service.check(auth, state.project.id, state.revision.id, 'check-1')).id).toBe(job.id)
		await h.runtime.execute({ operationId: job.id })
		expect(h.execution.dispatches).toBe(1)
	} finally {
		h.execution.release()
		h.sqlite.close()
	}
})

test('authorization refuses inaccessible project and job scopes before SQL lookup', async () => {
	const h = consumerHarness()
	const auth = testAuth('oauth', [])
	const sql = spyOn(h.db, 'prepare')
	try {
		const projectId = uuidv7()
		await expect(h.service.get(auth, projectId)).rejects.toMatchObject({ status: 404 })
		await expect(h.service.job(auth, projectId, uuidv7())).rejects.toMatchObject({ status: 404 })
		await expect(h.service.check(auth, projectId, uuidv7(), 'check')).rejects.toMatchObject({ status: 404 })
		await expect(h.service.operations(auth, projectId)).rejects.toMatchObject({ status: 404 })
		await expect(h.service.readFiles(auth, projectId, ['src/app.ts'])).rejects.toMatchObject({ status: 404 })
		expect(await h.service.list(auth)).toEqual({ projects: [] })
		expect(sql).not.toHaveBeenCalled()
	} finally {
		sql.mockRestore()
		h.sqlite.close()
	}
})

test('failed checks remain failed in the consumer and produce no public artifact', async () => {
	const h = consumerHarness()
	try {
		const state = await testProject(h.service)
		h.execution.failChecks = true
		h.execution.release()
		const job = await h.service.check(testAuth(), state.project.id, state.revision.id, 'failing-check')
		await h.runtime.execute({ operationId: job.id })
		const result = await h.service.job(testAuth(), state.project.id, job.id)
		expect(result.status).toBe('failed')
		expect(result.log).toContain('failed')
		expect(h.blobs.values.size).toBe(0)
		expect((await h.service.get(testAuth(), state.project.id)).nextStep).toContain('Correct failures')
	} finally {
		h.sqlite.close()
	}
})

test('rights-filtered project pages expose only authorized cursors and bound SQL results', async () => {
	const h = consumerHarness()
	try {
		const projects = []
		for (let i = 0; i < 6; i++) projects.push((await testProject(h.service)).project)
		const visible = projects.filter((_project, index) => index % 2 === 1)
		const auth = testAuth('oauth', visible.map((project) => project.id))
		const first = await h.service.list(auth, { limit: 2 })
		expect(first.projects.map((project) => project.id)).toEqual(visible.slice(0, 2).map((project) => project.id))
		expect(first.next).toBe(visible[1]?.id)
		expect(first.next).toBeDefined()
		const second = await h.service.list(auth, { after: first.next, limit: 2 })
		expect(second.projects).toEqual(visible.slice(2))
		expect(second).not.toHaveProperty('next')
		await expect(h.service.list(auth, { after: projects[0]?.id })).rejects.toMatchObject({ status: 404 })
		await expect(h.service.list(auth, { limit: 101 })).rejects.toThrow()
	} finally {
		h.sqlite.close()
	}
})

test('idempotency binds the exact input and feedback never enables preview or delivery', async () => {
	const h = consumerHarness()
	try {
		const auth = testAuth()
		const state = await testProject(h.service)
		const job = await h.service.check(auth, state.project.id, state.revision.id, 'stable')
		const updated = await h.service.apply(
			auth,
			state.project.id,
			state.revision.id,
			[{ path: 'src/app.ts', content: 'export const changed = true' }],
			testPlan,
		)
		await expect(h.service.check(auth, state.project.id, updated.revision.id, 'stable')).rejects.toThrow('different input')
		for (const key of ['', 'a'.repeat(201)]) await expect(h.service.check(auth, state.project.id, updated.revision.id, key)).rejects.toThrow()
		await expect(h.service.review(auth, state.project.id, updated.revision.id, 'approve', 'Ready')).rejects.toMatchObject({ status: 403 })
		await h.service.review(testAuth('session'), state.project.id, updated.revision.id, 'approve', 'Ready')
		await expect(h.service.preview(auth, state.project.id, updated.revision.id, 'preview')).rejects.toMatchObject({ status: 503 })
		await expect(h.service.publish(auth, state.project.id, updated.revision.id)).rejects.toMatchObject({ status: 503 })
		await expect(h.service.create(auth, 'Bound', 'Brief', testPlan, 'operator-binding')).rejects.toMatchObject({ status: 503 })
		expect((await h.service.cancel(auth, state.project.id, job.id)).cancelRequested).toBe(true)
		expect((await h.service.get(auth, state.project.id)).preview).toBeNull()
	} finally {
		h.sqlite.close()
	}
})
