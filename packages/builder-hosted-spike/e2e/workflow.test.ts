import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { fileSchema, jobSchema, projectSchema, reviewSchema } from '../src/model'
import { BUILDER_APP_ID, BUILDER_ORIGIN } from '../src/schema'
import { humanSession, stateCredential, stateDirectory } from './support'

const enabled = process.env['FABRIKA_BUILDER_E2E'] === '1'
if (!enabled) console.info('Hosted builder E2E skipped. Run bun run builder:spike:up, then bun run builder:spike:e2e.')
const projectStateSchema = z.object({
	project: projectSchema,
	revision: z.object({ id: z.string().uuid(), digest: z.string() }),
	reviews: z.array(reviewSchema),
	preview: z.object({ url: z.string(), revisionId: z.string() }).nullable(),
	staging: z.object({ url: z.string(), revisionId: z.string() }).nullable(),
	reviewUrl: z.string(),
})
const visibleJobSchema = jobSchema.omit({ artifact: true })
const plan = {
	summary: 'A small internal application for equipment requests.',
	decisions: ['Use Bun and SQLite.', 'Keep preview and staging data separate.'],
	acceptance: ['Submitting a request persists it.', 'A reviewed code change appears on staging.'],
}

test.skipIf(!enabled)('MCP → isolated checks → preview → human feedback → staging → subsequent update → recovery', async () => {
	const key = stateCredential('machine.env', 'FABRIKA_LOCAL_MACHINE_KEY')
	const client = new Client({ name: 'fabrika-spike-e2e', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
	const transport = new StreamableHTTPClientTransport(new URL(`${BUILDER_ORIGIN}/mcp`), {
		requestInit: { headers: { authorization: `Bearer ${key}` } },
	})
	await client.connect(transport)
	try {
		const unauthenticated = await fetch(`${BUILDER_ORIGIN}/mcp`, { headers: { 'sec-fetch-mode': 'cors' }, redirect: 'manual' })
		expect(unauthenticated.status).toBe(401)
		expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('approve_review')
		const call = (name: string, input: object) => client.callTool({ name, arguments: { ...input } })
		const created = await call('create_project', { name: 'Team equipment requests', brief: 'Let coworkers submit equipment requests.', plan })
		expect(created.isError).not.toBe(true)
		let state = projectStateSchema.parse(created.structuredContent)
		const projectId = state.project.id
		const filesResult = await call('read_files', { projectId, paths: ['src/app.ts', 'src/app.test.ts'] })
		const files = z.object({ files: z.array(fileSchema) }).parse(filesResult.structuredContent).files
		const appSource = files.find((file) => file.path === 'src/app.ts')?.content
		const testSource = files.find((file) => file.path === 'src/app.test.ts')?.content
		if (!appSource || !testSource) throw new Error('Starter source missing.')
		const blocked = await call('publish_staging', { projectId, revisionId: state.revision.id })
		expect(blocked.isError).toBe(true)
		const traversing = await call('read_files', { projectId, paths: ['../../iam.env'] })
		expect(traversing.isError).toBe(true)

		async function waitForCheck(revisionId: string) {
			const started = await call('check_revision', { projectId, revisionId })
			const job = visibleJobSchema.parse(started.structuredContent)
			for (let attempt = 0; attempt < 180; attempt++) {
				const result = visibleJobSchema.parse((await call('get_job', { jobId: job.id })).structuredContent)
				if (result.status !== 'running') return result
				await Bun.sleep(250)
			}
			throw new Error('Check did not finish within the E2E deadline.')
		}
		state = projectStateSchema.parse(
			(await call('apply_changes', {
				projectId,
				baseRevision: state.revision.id,
				changes: [{ path: 'src/app.ts', content: 'This is invalid TypeScript !!!' }],
				plan,
			})).structuredContent,
		)
		expect((await waitForCheck(state.revision.id)).status).toBe('failed')
		expect((await call('start_preview', { projectId, revisionId: state.revision.id })).isError).toBe(true)
		const isolationTests = `${testSource}\n
test('workspace receives neither platform credentials nor host mounts', async () => {
	expect(process.env['FABRIKA_IAM_RPC_KEY']).toBeUndefined()
	expect(process.env['FABRIKA_LOCAL_MACHINE_KEY']).toBeUndefined()
	expect(await Bun.file('/var/run/docker.sock').exists()).toBe(false)
	expect(await Bun.file('/workspace/package.json').exists()).toBe(false)
})\n`
		state = projectStateSchema.parse(
			(await call('apply_changes', {
				projectId,
				baseRevision: state.revision.id,
				changes: [{ path: 'src/app.ts', content: appSource }, { path: 'src/app.test.ts', content: isolationTests }],
				plan,
			})).structuredContent,
		)
		const firstCheck = await waitForCheck(state.revision.id)
		expect(firstCheck.status, firstCheck.log).toBe('passed')
		state = projectStateSchema.parse((await call('start_preview', { projectId, revisionId: state.revision.id })).structuredContent)
		if (!state.preview) throw new Error('Preview did not start.')
		const machineFetch = (url: string, init: RequestInit = {}) => {
			const headers = new Headers(init.headers)
			headers.set('authorization', `Bearer ${key}`)
			return fetch(url, { ...init, headers, redirect: 'manual' })
		}
		expect(await (await machineFetch(state.preview.url)).text()).toContain('Team requests')
		const previewForm = new FormData()
		previewForm.set('title', 'Only in preview')
		expect((await machineFetch(`${state.preview.url}requests`, { method: 'POST', body: previewForm })).status).toBe(303)
		expect(await (await machineFetch(state.preview.url)).text()).toContain('Only in preview')

		const humanFetch = await humanSession()
		const reviewPage = await humanFetch(state.reviewUrl)
		expect(reviewPage.status).toBe(200)
		expect(await reviewPage.text()).toContain('Review this revision')
		const reviewInput = { projectId, revisionId: state.revision.id, decision: 'changes_requested', note: 'Rename the heading to Equipment requests.' }
		const submitReview = (input: object, origin = BUILDER_ORIGIN) =>
			humanFetch(`${BUILDER_ORIGIN}/api/reviews`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin },
				body: JSON.stringify(input),
			})
		expect((await submitReview(reviewInput, 'http://untrusted.example.test')).status).toBe(403)
		expect(
			(await machineFetch(`${BUILDER_ORIGIN}/api/reviews`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: BUILDER_ORIGIN },
				body: JSON.stringify(reviewInput),
			})).status,
		).toBe(403)
		expect((await submitReview(reviewInput)).status).toBe(200)
		state = projectStateSchema.parse((await call('get_project', { projectId })).structuredContent)
		expect(state.reviews.at(-1)?.note).toBe(reviewInput.note)
		expect((await call('publish_staging', { projectId, revisionId: state.revision.id })).isError).toBe(true)
		state = projectStateSchema.parse(
			(await call('apply_changes', {
				projectId,
				baseRevision: state.revision.id,
				changes: [{ path: 'src/app.ts', content: appSource.replace("'Team requests'", "'Equipment requests'") }],
				plan: { ...plan, summary: "Apply the reviewer's requested heading." },
			})).structuredContent,
		)
		expect((await waitForCheck(state.revision.id)).status).toBe('passed')
		state = projectStateSchema.parse((await call('start_preview', { projectId, revisionId: state.revision.id })).structuredContent)
		expect((await submitReview({ projectId, revisionId: state.revision.id, decision: 'approve', note: 'Tried the form; ready for staging.' })).status)
			.toBe(200)
		state = projectStateSchema.parse((await call('publish_staging', { projectId, revisionId: state.revision.id })).structuredContent)
		if (!state.staging) throw new Error('Staging did not start.')
		const firstStagingRevision = state.staging.revisionId
		const stagePage = await (await machineFetch(state.staging.url)).text()
		expect(stagePage).toContain('Equipment requests')
		expect(stagePage).not.toContain('Only in preview')
		const stagingForm = new FormData()
		stagingForm.set('title', 'Preserve this staging request')
		expect((await machineFetch(`${state.staging.url}requests`, { method: 'POST', body: stagingForm })).status).toBe(303)

		const oldRevision = state.revision.id
		state = projectStateSchema.parse(
			(await call('apply_changes', {
				projectId,
				baseRevision: oldRevision,
				changes: [{ path: 'src/app.ts', content: appSource.replace("'Team requests'", "'Equipment requests v2'") }],
				plan: { ...plan, summary: 'Update the existing application without recreating it.' },
			})).structuredContent,
		)
		expect(state.project.id).toBe(projectId)
		expect((await call('apply_changes', { projectId, baseRevision: oldRevision, changes: [{ path: 'src/app.ts', content: appSource }], plan })).isError)
			.toBe(true)
		expect((await submitReview({ projectId, revisionId: oldRevision, decision: 'approve', note: 'Stale approval' })).status).toBe(409)
		expect((await call('publish_staging', { projectId, revisionId: oldRevision })).isError).toBe(true)
		expect((await call('publish_staging', { projectId, revisionId: state.revision.id })).isError).toBe(true)
		expect(state.staging?.revisionId).toBe(firstStagingRevision)
		expect(await (await humanFetch(state.reviewUrl)).text()).toContain('This preview is an earlier revision.')
		if (!state.staging) throw new Error('Previous staging disappeared.')
		expect(await (await machineFetch(state.staging.url)).text()).not.toContain('Equipment requests v2')
		expect((await waitForCheck(state.revision.id)).status).toBe('passed')
		state = projectStateSchema.parse((await call('start_preview', { projectId, revisionId: state.revision.id })).structuredContent)
		expect(state.preview?.revisionId).toBe(state.revision.id)
		expect((await submitReview({ projectId, revisionId: state.revision.id, decision: 'approve', note: 'Approve v2.' })).status).toBe(200)
		state = projectStateSchema.parse((await call('publish_staging', { projectId, revisionId: state.revision.id })).structuredContent)
		if (!state.staging) throw new Error('Updated staging did not start.')
		const updatedPage = await (await machineFetch(state.staging.url)).text()
		expect(updatedPage).toContain('Equipment requests v2')
		expect(updatedPage).toContain('Preserve this staging request')
		expect(state.reviews).toHaveLength(3)

		const provisioningKey = stateCredential('iam.env', 'FABRIKA_IAM_PROVISIONING_KEY')
		const issued = await fetch('http://iam.fabrika.localhost:18080/admin/api-keys', {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${provisioningKey}`, origin: 'http://iam.fabrika.localhost:18080' },
			body: JSON.stringify({ app: BUILDER_APP_ID, label: 'spike read-only witness', type: 'service', permissions: ['project.read'] }),
		})
		expect(issued.status).toBe(201)
		const readOnlyKey = z.object({ apiKey: z.string() }).parse(await issued.json()).apiKey
		const reader = new Client({ name: 'spike-readonly', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
		await reader.connect(
			new StreamableHTTPClientTransport(new URL(`${BUILDER_ORIGIN}/mcp`), { requestInit: { headers: { authorization: `Bearer ${readOnlyKey}` } } }),
		)
		try {
			expect((await reader.callTool({ name: 'get_project', arguments: { projectId } })).isError).not.toBe(true)
			expect((await reader.callTool({ name: 'create_project', arguments: { name: 'Unauthorized', brief: 'Refuse creation.', plan } })).isError).toBe(
				true,
			)
			expect((await reader.callTool({ name: 'check_revision', arguments: { projectId, revisionId: state.revision.id } })).isError).toBe(true)
		} finally {
			await reader.close()
		}

		const restart = Bun.spawn(['docker', 'restart', 'fabrika-builder-spike-builder-1'], { stdout: 'ignore', stderr: 'ignore' })
		expect(await restart.exited).toBe(0)
		let recovered = false
		for (let attempt = 0; attempt < 60; attempt++) {
			try {
				const result = await call('get_project', { projectId })
				if (result.isError !== true) {
					state = projectStateSchema.parse(result.structuredContent)
					recovered = true
					break
				}
			} catch {}
			await Bun.sleep(250)
		}
		expect(recovered).toBe(true)
		expect(state.reviews).toHaveLength(3)
		expect(state.staging?.revisionId).toBe(state.revision.id)
		if (!state.staging) throw new Error('Staging state was not recovered.')
		expect(await (await machineFetch(state.staging.url)).text()).toContain('Preserve this staging request')
		await Bun.write(
			`${stateDirectory}/builder-witness.json`,
			JSON.stringify({ projectId, revisionId: state.revision.id, reviewUrl: state.reviewUrl, stagingUrl: state.staging.url }, null, '\t'),
		)
		console.info(`Hosted builder E2E application: ${state.reviewUrl}`)
	} finally {
		await client.close()
	}
}, 180_000)
