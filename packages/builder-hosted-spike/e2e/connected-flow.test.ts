import { PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import { dataResultSchema } from '@fabrika/data-contract'
import { expect, setSystemTime, test } from 'bun:test'
import { z } from 'zod'
import { parseDeliveryDecision, parseDeliveryPublishedRevision, parseDeliverySourceMutationResult } from '../../control-contract/src/index'
import { hashToken } from '../../iam/src/secret'
import { publicJobSchema, testPlan } from '../src/consumer/test-harness'
import { tokenSchema } from './connected-auth'
import { connectedProjectSchema } from './connected-builder'
import { connectedOperationSchema, connectedProduct, controlResource } from './connected-product'

type Product = Awaited<ReturnType<typeof connectedProduct>>

async function operation(h: Product, name: string, input: object) {
	const result = await h.builder.call(name, input)
	expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
	return connectedOperationSchema.parse(result.structuredContent)
}

async function checkedPreview(h: Product) {
	const { builder: b } = h
	const input = {
		bindingId: b.binding.id,
		name: 'Workshop bookings',
		brief: 'Manage an arbitrary owner-isolated booking model.',
		plan: testPlan,
		definition: h.model.definition,
		idempotencyKey: 'connected-create',
	}
	const created = await b.call('create_project', input)
	expect(created.isError, JSON.stringify(created.content)).not.toBe(true)
	const initial = connectedProjectSchema.parse(created.structuredContent)
	expect(connectedProjectSchema.parse((await b.call('create_project', input)).structuredContent).project.id).toBe(initial.project.id)
	const state = connectedProjectSchema.parse(
		(await b.call('apply_changes', {
			projectId: initial.project.id,
			baseRevision: initial.revision.id,
			plan: testPlan,
			definition: h.model.definition,
			changes: h.model.files,
		})).structuredContent,
	)
	const coordinates = { projectId: state.project.id, revisionId: state.revision.id }
	const checkInput = { ...coordinates, idempotencyKey: 'connected-check' }
	const job = publicJobSchema.parse((await b.call('check_revision', checkInput)).structuredContent)
	expect(job.status).toBe('queued')
	expect(publicJobSchema.parse((await b.call('check_revision', checkInput)).structuredContent).id).toBe(job.id)
	b.execution.loseNextObservation = true
	await expect(b.runtime.execute({ operationId: job.id })).rejects.toThrow()
	b.restart()
	await b.runtime.execute({ operationId: job.id })
	expect((await b.service.store.job(job.id)).status).toBe('passed')
	expect(b.execution.dispatches).toBe(1)
	h.preview.loseNextResponse = true
	const pending = await operation(h, 'start_preview', { ...coordinates, idempotencyKey: 'connected-preview' })
	expect(pending.status, JSON.stringify(h.enrollmentReceipts)).toBe('unknown')
	b.restart()
	const selected = await operation(h, 'reconcile_lifecycle', { projectId: coordinates.projectId, operationId: pending.id })
	expect(selected.status, JSON.stringify(h.enrollmentReceipts)).toBe('completed')
	expect(h.preview.prepares).toBe(1)
	expect((await operation(h, 'start_preview', { ...coordinates, idempotencyKey: 'connected-preview' })).id).toBe(pending.id)
	await h.enrollPreviewUsers(coordinates.projectId)
	return { state, coordinates, previewId: pending.id }
}

async function delivery(h: Product, coordinates: { projectId: string; revisionId: string }, consent: 'delivery' | 'pull-request' = 'delivery') {
	const { builder: b } = h
	const forged = await h.controlFetch(controlResource, {
		method: 'POST',
		headers: { [PROXY_TOKEN_HEADER]: b.issued.access_token, 'content-type': 'application/json' },
		body: JSON.stringify({ method: 'deliveryAutomation.decide', input: {} }),
	})
	expect(forged.status).toBe(401)
	const publication = await operation(h, 'create_publication', {
		...coordinates,
		idempotencyKey: 'connected-publication',
		commitMessage: 'Publish checked workshop revision',
	})
	expect(
		publication.status,
		JSON.stringify({ control: h.controlRequests, github: h.source.github.calls.map(call => ({ path: call.path, method: call.method })) }),
	).toBe('completed')
	const publishDecision = await operation(h, 'decide_delivery', {
		...coordinates,
		upstreamOperationId: publication.id,
		action: 'publish',
		idempotencyKey: 'connected-publish-decision',
	})
	const publishAuthority = parseDeliveryDecision(publishDecision.result)
	expect(publishAuthority.outcome).toBe('approval-required')
	const publishApproval = await h.reviewRpc.deliveryAutomation.recordApproval({ decisionId: publishAuthority.decisionId, outcome: 'approved' })
	expect(publishApproval.reviewerPrincipalId).toBe(h.reviewer.principal.id)
	h.source.github.loseNextRefResponse = true
	const publishInput = {
		...coordinates,
		upstreamOperationId: publication.id,
		decisionId: publishAuthority.decisionId,
		idempotencyKey: 'connected-publish',
	}
	const unknown = await operation(h, 'publish_revision', publishInput)
	expect(unknown.status).toBe('unknown')
	b.restart()
	const published = await operation(h, 'reconcile_lifecycle', { projectId: coordinates.projectId, operationId: unknown.id })
	expect(published.status, JSON.stringify(h.controlRequests)).toBe('completed')
	expect(parseDeliveryPublishedRevision(published.result).revision.revisionId).toBe(coordinates.revisionId)
	expect((await operation(h, 'publish_revision', publishInput)).id).toBe(published.id)
	expect(h.source.github.count('/git/refs', 'POST')).toBe(1)
	const prDecision = await operation(h, 'decide_delivery', {
		...coordinates,
		upstreamOperationId: published.id,
		action: 'pull-request',
		idempotencyKey: 'connected-pr-decision',
	})
	const prAuthority = parseDeliveryDecision(prDecision.result)
	expect(prAuthority.outcome).toBe('approval-required')
	const prInput = {
		...coordinates,
		upstreamOperationId: published.id,
		decisionId: prAuthority.decisionId,
		idempotencyKey: 'connected-pr',
		title: 'Workshop bookings',
		body: 'Checked and previewed model.',
	}
	expect((await b.call('create_pull_request', prInput)).isError).toBe(true)
	expect(h.source.github.prCreated).toBe(false)
	const humanFeedback = await fetch(`${b.server.url}api/reviews`, {
		method: 'POST',
		headers: { cookie: `__Host-px_session=${b.auth.fixture.sessionToken}`, origin: b.server.url.origin, 'content-type': 'application/json' },
		body: JSON.stringify({ ...coordinates, decision: 'approve', note: 'Developer feedback is not Control approval.' }),
	})
	expect(humanFeedback.status).toBe(200)
	expect((await b.call('create_pull_request', prInput)).isError).toBe(true)
	const approval = await h.reviewRpc.deliveryAutomation.recordApproval({ decisionId: prAuthority.decisionId, outcome: 'approved' })
	expect(approval.reviewerPrincipalId).toBe(h.reviewer.principal.id)
	expect(approval.actor.principalId).toBe(b.auth.fixture.principal.id)
	h.source.github.loseNextPrResponse = true
	const pendingPr = await operation(h, 'create_pull_request', prInput)
	expect(pendingPr.status).toBe('unknown')
	b.restart()
	const pr = await operation(h, 'reconcile_lifecycle', { projectId: coordinates.projectId, operationId: pendingPr.id })
	expect(pr.status).toBe('completed')
	expect(h.source.github.count('/pulls', 'POST')).toBe(1)
	if (!h.source.port.observations) throw new Error('Native Source observation port missing')
	const evidence = await h.source.port.observations.observe({
		sourceBinding: parseDeliveryPublishedRevision(published.result).revision.source,
		registration: h.registration,
		pullRequestNumber: parseDeliverySourceMutationResult(pr.result).pullRequest.number,
		signal: new AbortController().signal,
	})
	const checks = [...evidence.checks]
	if (consent === 'pull-request') {
		const decision = await operation(h, 'decide_delivery', {
			...coordinates,
			upstreamOperationId: pr.id,
			action: 'merge',
			method: 'squash',
			checks,
			idempotencyKey: 'unconsented-merge-decision',
		})
		expect(decision.status, JSON.stringify({ decision, control: h.controlRequests.at(-1) })).toBe('unknown')
		expect(decision.result).toBeNull()
		expect(h.controlRequests.at(-1)?.status, JSON.stringify(h.controlRequests.at(-1))).toBe(404)
		expect(h.controlRequests.at(-1)?.body).toContain('app env not found')
		const denied = await b.call('merge_pull_request', {
			...coordinates,
			upstreamOperationId: pr.id,
			decisionId: prAuthority.decisionId,
			method: 'squash',
			checks,
			idempotencyKey: 'unconsented-merge',
		})
		expect(denied.isError, JSON.stringify(denied.content)).toBe(true)
		expect(JSON.stringify(denied.content)).toContain('not consented')
		const stored = z.array(z.object({ targets: z.string(), permissions: z.string() })).parse(
			b.auth.harness.sqlite.query('SELECT targets, permissions FROM iam_delegations').all(),
		)
		expect(stored).toHaveLength(1)
		for (const action of ['source.pull-request.merge', 'deploy.trigger']) {
			expect(stored[0]?.targets).not.toContain(action)
			expect(stored[0]?.permissions).not.toContain(action)
		}
		expect(h.source.github.isMerged).toBe(false)
		expect(h.cloudDeploys).toHaveLength(0)
		return pr
	}
	const mergeDecision = await operation(h, 'decide_delivery', {
		...coordinates,
		upstreamOperationId: pr.id,
		action: 'merge',
		method: 'squash',
		checks,
		idempotencyKey: 'connected-merge-decision',
	})
	expect(mergeDecision.status, JSON.stringify(h.controlRequests.at(-1))).toBe('completed')
	const mergeAuthority = parseDeliveryDecision(mergeDecision.result)
	expect(mergeAuthority.outcome).toBe('allowed')
	const merged = await operation(h, 'merge_pull_request', {
		...coordinates,
		upstreamOperationId: pr.id,
		decisionId: mergeAuthority.decisionId,
		method: 'squash',
		checks,
		idempotencyKey: 'connected-merge',
	})
	expect(merged.status).toBe('completed')
	expect(parseDeliverySourceMutationResult(merged.result).pullRequest.mergeCommitSha).toBe(h.source.github.merged)
	const deployDecision = await operation(h, 'decide_delivery', {
		...coordinates,
		upstreamOperationId: merged.id,
		action: 'deploy',
		idempotencyKey: 'connected-deploy-decision',
	})
	expect(deployDecision.status, JSON.stringify(h.controlRequests.at(-1))).toBe('completed')
	const deployAuthority = parseDeliveryDecision(deployDecision.result)
	expect(deployAuthority.outcome).toBe('allowed')
	const deployment = await operation(h, 'deploy_revision', {
		...coordinates,
		upstreamOperationId: merged.id,
		decisionId: deployAuthority.decisionId,
		idempotencyKey: 'connected-deploy',
	})
	expect(deployment.status).toBe('completed')
	expect(z.object({ commitSha: z.string(), status: z.string() }).parse(deployment.result)).toEqual({
		commitSha: h.source.github.merged,
		status: 'pending',
	})
	expect(h.cloudDeploys).toHaveLength(0)
	const mutation = z.object({ delegation_id: z.string() }).parse(
		b.sqlite.query(
			"SELECT delegation_id FROM builder_hosted_delegations WHERE publication_operation_id = ? AND purpose = 'mutation'",
		).get(publication.id),
	)
	const delegations = z.array(z.object({ id: z.string(), targets: z.string(), permissions: z.string(), expires_at: z.number() }))
		.parse(b.auth.harness.sqlite.query('SELECT id, targets, permissions, expires_at FROM iam_delegations WHERE id = ?').all(mutation.delegation_id))
	expect(delegations).toHaveLength(1)
	const original = delegations[0]
	if (!original) throw new Error('Queued worker delegation missing')
	const mintSchema = z.array(z.object({ jti: z.string(), delegation_id: z.string(), provenance: z.string(), expires_at: z.number() }))
	const beforeWorker = mintSchema.parse(
		b.auth.harness.sqlite.query('SELECT jti, delegation_id, provenance, expires_at FROM iam_delegation_mints WHERE delegation_id = ?').all(original.id),
	)
	expect(beforeWorker.length).toBeGreaterThan(1)
	expect(new Set(beforeWorker.map(mint => mint.jti)).size).toBe(beforeWorker.length)
	expect(new Set(beforeWorker.map(mint => mint.delegation_id))).toEqual(new Set([original.id]))
	b.restart()
	expect((await h.deployQueued()).map(run => run.status)).toEqual(['succeeded'])
	const afterWorker = mintSchema.parse(
		b.auth.harness.sqlite.query('SELECT jti, delegation_id, provenance, expires_at FROM iam_delegation_mints WHERE delegation_id = ?').all(original.id),
	)
	expect(afterWorker.length).toBeGreaterThan(beforeWorker.length)
	for (const mint of afterWorker.filter(mint => !beforeWorker.some(previous => previous.jti === mint.jti))) {
		expect(mint.delegation_id).toBe(original.id)
		expect(mint.expires_at).toBeLessThanOrEqual(original.expires_at)
		expect(z.object({ targets: z.unknown() }).parse(JSON.parse(mint.provenance)).targets).toEqual(JSON.parse(original.targets))
	}
	expect(h.cloudDeploys).toHaveLength(1)
	expect(h.cloudDeploys[0]?.app.source.ref).toBe(h.source.github.merged)
	h.source.github.advanceMain('e'.repeat(40))
	const driftedDeploy = await operation(h, 'deploy_revision', {
		...coordinates,
		upstreamOperationId: merged.id,
		decisionId: deployAuthority.decisionId,
		idempotencyKey: 'deploy-after-main-advanced',
	})
	expect(driftedDeploy.status).toBe('unknown')
	expect(driftedDeploy.result).toBeNull()
	expect(h.controlRequests.at(-1)?.status, JSON.stringify(h.controlRequests.at(-1))).toBe(409)
	expect(h.queue).toHaveLength(0)
	expect(h.cloudDeploys).toHaveLength(1)
	const sqlSnapshot = JSON.stringify(b.sqlite.query('SELECT * FROM builder_hosted_delegations').all())
		+ JSON.stringify(b.sqlite.query('SELECT * FROM builder_hosted_operations').all())
		+ JSON.stringify(h.control.sqlite.query('SELECT * FROM delivery_source_operations').all())
	for (const secret of [b.issued.access_token, b.issued.refresh_token, b.auth.refreshCaller.secret, b.auth.rpcKey]) {
		expect(sqlSnapshot).not.toContain(secret)
	}
	expect(sqlSnapshot).not.toContain('"sourceJwt"')
	return deployment
}

async function crud(h: Product, projectId: string) {
	async function result(path: string, token: string, input?: object) {
		const response = await h.previewRequest(projectId, path, token, input)
		expect(response.status, await response.clone().text()).toBe(200)
		return dataResultSchema.parse(await response.json())
	}
	const created = await result('/create', h.alice.token, { title: 'Workshop A', rowId: null, version: null })
	if (created.type !== 'mutation') throw new Error('Create receipt missing')
	const row = created.receipt.changes[0]
	if (!row) throw new Error('Created booking missing')
	const hidden = await result('/list', h.bob.token)
	if (hidden.type !== 'query') throw new Error('Query missing')
	expect(hidden.page.rows).toHaveLength(0)
	const denied = await h.previewRequest(projectId, '/update', h.bob.token, { title: 'Stolen', rowId: row.rowId, version: row.version })
	expect(denied.status).toBe(503)
	const unchanged = await result('/list', h.alice.token)
	if (unchanged.type !== 'query') throw new Error('Owner query missing')
	expect(unchanged.page.rows[0]?.values).toContainEqual({ fieldId: h.model.fieldId, value: 'Workshop A' })
	const updated = await result('/update', h.alice.token, { title: 'Workshop B', rowId: row.rowId, version: row.version })
	if (updated.type !== 'mutation') throw new Error('Update missing')
	const version = updated.receipt.changes[0]?.version
	if (version === undefined) throw new Error('Version missing')
	const candidate = [...h.preview.candidates.values()][0]
	if (!candidate) throw new Error('Preview candidate missing')
	await h.preview.restart(candidate)
	const afterRestart = await result('/list', h.alice.token)
	if (afterRestart.type !== 'query') throw new Error('Recovered query missing')
	expect(afterRestart.page.rows[0]?.values).toContainEqual({ fieldId: h.model.fieldId, value: 'Workshop B' })
	await result('/delete', h.alice.token, { title: null, rowId: row.rowId, version })
	const empty = await result('/list', h.alice.token)
	if (empty.type !== 'query') throw new Error('Final query missing')
	expect(empty.page.rows).toHaveLength(0)
}

for (const provider of ['cloudflare', 'zerops']) {
	if (provider !== 'cloudflare' && provider !== 'zerops') throw new Error('Unknown acceptance provider')
	test(`${provider}: connected hosted create/check/preview/Control approval/publication/PR/merge/deploy/recovery/CRUD`, async () => {
		const h = await connectedProduct(provider)
		try {
			const { state, coordinates } = await checkedPreview(h)
			const fresh = await h.previewRequest(coordinates.projectId, '/list', h.alice.token)
			expect(fresh.status, await fresh.clone().text()).toBe(200)
			const freshRows = dataResultSchema.parse(await fresh.json())
			if (freshRows.type !== 'query') throw new Error('Fresh preview SQL query missing')
			expect(freshRows.page.rows).toHaveLength(0)
			await delivery(h, coordinates)
			await crud(h, coordinates.projectId)
			const originalServer = h.model.files.find(file => file.path === 'src/server.ts')
			if (!originalServer) throw new Error('Application server missing')
			const healthyRoute = 'const path = new URL(request.url).pathname'
			if (!originalServer.content.includes(healthyRoute)) throw new Error('Application health route missing')
			const unhealthyServer = originalServer.content.replace(
				healthyRoute,
				`${healthyRoute}\n\tif (path === '/health') return new Response('Candidate unavailable', { status: 503 })`,
			)
			const replacement = connectedProjectSchema.parse(
				(await h.builder.call('apply_changes', {
					projectId: coordinates.projectId,
					baseRevision: state.revision.id,
					plan: testPlan,
					definition: h.model.definition,
					changes: [{ ...originalServer, content: unhealthyServer }],
				})).structuredContent,
			)
			const check = publicJobSchema.parse(
				(await h.builder.call('check_revision', {
					projectId: coordinates.projectId,
					revisionId: replacement.revision.id,
					idempotencyKey: 'replacement-check',
				})).structuredContent,
			)
			await h.builder.runtime.execute({ operationId: check.id })
			expect((await h.builder.service.store.job(check.id)).status).toBe('passed')
			const failed = await operation(h, 'start_preview', {
				projectId: coordinates.projectId,
				revisionId: replacement.revision.id,
				idempotencyKey: 'unhealthy-preview',
			})
			expect(failed.status).toBe('failed')
			h.builder.restart()
			expect((await h.builder.service.lifecycle?.selection(coordinates.projectId))?.revisionId).toBe(coordinates.revisionId)
			const predecessor = await h.previewRequest(coordinates.projectId, '/list', h.alice.token)
			expect(predecessor.status, await predecessor.clone().text()).toBe(200)
			expect(dataResultSchema.parse(await predecessor.json()).type).toBe('query')
			for (const grant of h.bob.grants) await h.builder.auth.harness.repositories.grants.deleteGrant(grant)
			expect((await h.previewRequest(coordinates.projectId, '/list', h.bob.token)).status).toBe(403)
			await h.builder.auth.harness.repositories.sessions.revokeSessionByHash(await hashToken(h.alice.session))
			expect((await h.previewRequest(coordinates.projectId, '/list', h.alice.token)).status).toBe(403)
			await h.builder.auth.revoke()
			expect(
				(await h.builder.auth.token({
					grant_type: 'refresh_token',
					client_id: h.builder.auth.fixture.clientId,
					resource: `${h.builder.server.url.origin}/mcp`,
					refresh_token: h.builder.issued.refresh_token,
				})).status,
			).toBe(400)
		} finally {
			await h.close()
		}
	}, 30000)
}

test('PR-only OAuth consent supports publication and independently approved PR without merge/deploy consent', async () => {
	const h = await connectedProduct('cloudflare', 'pull-request')
	try {
		const { coordinates } = await checkedPreview(h)
		await delivery(h, coordinates, 'pull-request')
	} finally {
		await h.close()
	}
}, 30000)

test('expired delivery flow permits freshly authorized observation and a new publication but cannot replay the old unknown effect', async () => {
	const h = await connectedProduct('cloudflare', 'pull-request')
	try {
		const { coordinates } = await checkedPreview(h)
		const publication = await operation(h, 'create_publication', {
			...coordinates,
			capabilities: ['pull-request'],
			commitMessage: 'Publish an expiring delivery flow',
			idempotencyKey: 'expiring-publication',
		})
		expect(publication.status).toBe('completed')
		const decision = await operation(h, 'decide_delivery', {
			...coordinates,
			upstreamOperationId: publication.id,
			action: 'publish',
			idempotencyKey: 'expiring-decision',
		})
		const authority = parseDeliveryDecision(decision.result)
		expect(authority.outcome).toBe('approval-required')
		const approval = await h.reviewRpc.deliveryAutomation.recordApproval({ decisionId: authority.decisionId, outcome: 'approved' })
		expect(approval.reviewerPrincipalId).toBe(h.reviewer.principal.id)
		const publishInput = { ...coordinates, upstreamOperationId: publication.id, decisionId: authority.decisionId, idempotencyKey: 'expiring-publish' }
		h.source.github.loseNextRefResponse = true
		const unknown = await operation(h, 'publish_revision', publishInput)
		expect(unknown.status).toBe('unknown')
		const delegation = z.object({ id: z.string(), expires_at: z.number() }).parse(
			h.builder.auth.harness.sqlite.query('SELECT id, expires_at FROM iam_delegations').get(),
		)
		const immutable = h.builder.sqlite.query('SELECT request FROM builder_hosted_operations WHERE id = ?').get(unknown.id)
		const externalMutations = () => h.source.github.calls.filter(call => call.method !== 'GET').length
		const mutationsBeforeObservation = externalMutations()
		setSystemTime(new Date((delegation.expires_at + 1) * 1000))
		const rotatedResponse = await h.builder.auth.token({
			grant_type: 'refresh_token',
			client_id: h.builder.auth.fixture.clientId,
			refresh_token: h.builder.issued.refresh_token,
			resource: `${h.builder.server.url.origin}/mcp`,
		})
		expect(rotatedResponse.status).toBe(200)
		const rotated = tokenSchema.parse(await rotatedResponse.json())
		await h.builder.reconnect(rotated.access_token)
		h.builder.restart()
		const observed = await operation(h, 'reconcile_lifecycle', { projectId: coordinates.projectId, operationId: unknown.id })
		expect(observed.status, JSON.stringify(h.controlRequests.at(-1))).toBe('completed')
		expect(h.builder.sqlite.query('SELECT request FROM builder_hosted_operations WHERE id = ?').get(unknown.id)).toEqual(immutable)
		expect(externalMutations()).toBe(mutationsBeforeObservation)
		expect(await h.builder.auth.refreshRpc.refreshDelegation(h.builder.auth.refreshCaller, { delegationId: delegation.id })).toEqual({
			ok: false,
			code: 'forbidden',
		})
		const replay = await h.builder.call('publish_revision', publishInput)
		expect(replay.isError, JSON.stringify(replay.content)).toBe(true)
		expect(externalMutations()).toBe(mutationsBeforeObservation)
		const fresh = await operation(h, 'create_publication', {
			...coordinates,
			capabilities: ['pull-request'],
			commitMessage: 'Start a freshly consented publication flow',
			idempotencyKey: 'fresh-publication',
		})
		expect(fresh.status, JSON.stringify(h.controlRequests.at(-1))).toBe('completed')
		const identities = z.array(z.object({ id: z.string(), expires_at: z.number() })).parse(
			h.builder.auth.harness.sqlite.query('SELECT id, expires_at FROM iam_delegations').all(),
		)
		expect(identities.some(identity => identity.id !== delegation.id && identity.expires_at > delegation.expires_at)).toBe(true)
		expect(identities.find(identity => identity.id === delegation.id)?.expires_at).toBe(delegation.expires_at)
		const stored = JSON.stringify(h.builder.sqlite.query('SELECT * FROM builder_hosted_operations').all())
			+ JSON.stringify(h.builder.sqlite.query('SELECT * FROM builder_hosted_delegations').all())
		for (const secret of [rotated.access_token, rotated.refresh_token]) expect(stored).not.toContain(secret)
	} finally {
		setSystemTime()
		await h.close()
	}
}, 30000)
