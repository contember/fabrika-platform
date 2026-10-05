import { PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { expect, setSystemTime } from 'bun:test'
import { z } from 'zod'
import { parseDeliveryDecision, parseDeliveryPublishedRevision, parseDeliverySourceMutationResult } from '../../control-contract/src/index'
import { hostedOperationSchema } from '../src/hosted-lifecycle-contracts'
import { tokenSchema } from './connected-auth'
import { connectedOperationSchema, type ConnectedProduct, controlResource } from './connected-product'

export async function connectedDefaultOperation(h: ConnectedProduct, name: string, input: object) {
	if (h.composition !== 'services-only') throw new Error('Default-root acceptance requires actual production preview and deployment composition')
	const result = await h.builder.call(name, input)
	expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
	return connectedOperationSchema.parse(result.structuredContent)
}

export async function connectedDefaultExpiredDelivery(options: {
	h: ConnectedProduct
	builderDatabase: SqlDatabase
	coordinates: { projectId: string; revisionId: string }
}) {
	const { h, coordinates, builderDatabase } = options, b = h.builder
	const operation = (name: string, input: object) => connectedDefaultOperation(h, name, input)
	try {
		const publication = await operation('create_publication', {
			...coordinates,
			capabilities: ['pull-request'],
			commitMessage: 'Publish an expiring checked revision',
			idempotencyKey: 'default-expiring-publication',
		})
		expect(publication.status).toBe('completed')
		const decision = await operation('decide_delivery', {
			...coordinates,
			upstreamOperationId: publication.id,
			action: 'publish',
			idempotencyKey: 'default-expiring-decision',
		})
		const authority = parseDeliveryDecision(decision.result)
		expect(authority.outcome).toBe('approval-required')
		const approval = await h.reviewRpc.deliveryAutomation.recordApproval({ decisionId: authority.decisionId, outcome: 'approved' })
		expect(approval.reviewerPrincipalId).toBe(h.reviewer.principal.id)
		const input = {
			...coordinates,
			upstreamOperationId: publication.id,
			decisionId: authority.decisionId,
			idempotencyKey: 'default-expiring-publish',
		}
		h.source.github.loseNextRefResponse = true
		const unknown = await operation('publish_revision', input)
		expect(unknown.status).toBe('unknown')
		const mutation = z.object({ delegation_id: z.string() }).parse(
			await builderDatabase.prepare(
				"SELECT delegation_id FROM builder_hosted_delegations WHERE publication_operation_id = ? AND purpose = 'mutation'",
			).bind(publication.id).first(),
		)
		const delegation = z.object({ id: z.string(), expires_at: z.number() }).parse(
			b.auth.harness.sqlite.query('SELECT id, expires_at FROM iam_delegations WHERE id = ?').get(mutation.delegation_id),
		)
		async function storedRequest() {
			const row = z.object({ document: z.string() }).strict().parse(
				await builderDatabase.prepare('SELECT document FROM builder_hosted_operations WHERE id = ?').bind(unknown.id).first(),
			)
			return hostedOperationSchema.parse(JSON.parse(row.document)).request
		}
		const request = await storedRequest()
		setSystemTime(new Date((delegation.expires_at + 1) * 1000))
		const refreshedResponse = await b.auth.token({
			grant_type: 'refresh_token',
			client_id: b.auth.fixture.clientId,
			refresh_token: b.issued.refresh_token,
			resource: `${b.server.url.origin}/mcp`,
		})
		expect(refreshedResponse.status).toBe(200)
		const refreshed = tokenSchema.parse(await refreshedResponse.json())
		await b.reconnect(refreshed.access_token)
		b.restart()
		const observed = await operation('reconcile_lifecycle', { projectId: coordinates.projectId, operationId: unknown.id })
		expect(observed.status, JSON.stringify(h.controlRequests.at(-1))).toBe('completed')
		expect(await storedRequest()).toBe(request)
		expect(h.source.github.count('/git/refs', 'POST')).toBe(1)
		expect(await b.auth.refreshRpc.refreshDelegation(b.auth.refreshCaller, { delegationId: delegation.id })).toEqual({ ok: false, code: 'forbidden' })
		expect((await b.call('publish_revision', input)).isError).toBe(true)
		expect(h.source.github.count('/git/refs', 'POST')).toBe(1)
		const fresh = await operation('create_publication', {
			...coordinates,
			capabilities: ['pull-request'],
			commitMessage: 'Start a newly authorized publication flow',
			idempotencyKey: 'default-fresh-publication',
		})
		expect(fresh.status, JSON.stringify(h.controlRequests.at(-1))).toBe('completed')
		const identities = z.array(z.object({ id: z.string(), expires_at: z.number() })).parse(
			b.auth.harness.sqlite.query('SELECT id, expires_at FROM iam_delegations').all(),
		)
		expect(identities.some(identity => identity.id !== delegation.id && identity.expires_at > delegation.expires_at)).toBe(true)
		expect(identities.find(identity => identity.id === delegation.id)?.expires_at).toBe(delegation.expires_at)
		const stored = JSON.stringify(await builderDatabase.prepare('SELECT * FROM builder_hosted_operations').all())
			+ JSON.stringify(await builderDatabase.prepare('SELECT * FROM builder_hosted_delegations').all())
			+ JSON.stringify(await h.sourceDatabase.prepare('SELECT * FROM source_mutation_intents').all())
		for (const token of [b.issued.access_token, b.issued.refresh_token, refreshed.access_token, refreshed.refresh_token]) {
			expect(stored).not.toContain(token)
		}
		expect(stored).not.toContain('"sourceJwt"')
		expect(h.queue).toHaveLength(0)
		expect(h.cloudDeploys).toHaveLength(0)
	} finally {
		setSystemTime()
	}
}

export async function connectedDefaultDelivery(options: {
	h: ConnectedProduct
	builderDatabase: SqlDatabase
	coordinates: { projectId: string; revisionId: string }
	consent?: 'delivery' | 'pull-request'
}) {
	const { h, coordinates, builderDatabase } = options, b = h.builder
	const operation = (name: string, input: object) => connectedDefaultOperation(h, name, input)
	const forged = await h.controlFetch(controlResource, {
		method: 'POST',
		headers: { [PROXY_TOKEN_HEADER]: b.issued.access_token, 'content-type': 'application/json' },
		body: JSON.stringify({ method: 'deliveryAutomation.decide', input: {} }),
	})
	expect(forged.status).toBe(401)
	const publication = await operation('create_publication', {
		...coordinates,
		idempotencyKey: 'default-publication',
		commitMessage: 'Publish checked workshop revision',
		...(options.consent === 'pull-request' ? { capabilities: ['pull-request'] } : {}),
	})
	expect(publication.status, JSON.stringify(h.controlRequests)).toBe('completed')
	const publishDecision = await operation('decide_delivery', {
		...coordinates,
		upstreamOperationId: publication.id,
		action: 'publish',
		idempotencyKey: 'default-publish-decision',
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
		idempotencyKey: 'default-publish',
	}
	const unknown = await operation('publish_revision', publishInput)
	expect(unknown.status).toBe('unknown')
	b.restart()
	const published = await operation('reconcile_lifecycle', { projectId: coordinates.projectId, operationId: unknown.id })
	expect(published.status, JSON.stringify(h.controlRequests)).toBe('completed')
	const publishedRevision = parseDeliveryPublishedRevision(published.result).revision
	expect(publishedRevision.revisionId).toBe(coordinates.revisionId)
	expect((await operation('publish_revision', publishInput)).id).toBe(published.id)
	expect(h.source.github.count('/git/refs', 'POST')).toBe(1)
	const prDecision = await operation('decide_delivery', {
		...coordinates,
		upstreamOperationId: published.id,
		action: 'pull-request',
		idempotencyKey: 'default-pr-decision',
	})
	expect(prDecision.status, JSON.stringify(h.controlRequests.slice(-3))).toBe('completed')
	const prAuthority = parseDeliveryDecision(prDecision.result)
	expect(prAuthority.outcome).toBe('approval-required')
	const prInput = {
		...coordinates,
		upstreamOperationId: published.id,
		decisionId: prAuthority.decisionId,
		idempotencyKey: 'default-pr',
		title: 'Workshop bookings',
		body: 'Checked and previewed model.',
	}
	expect((await b.call('create_pull_request', prInput)).isError).toBe(true)
	expect(h.source.github.prCreated).toBe(false)
	const feedback = await fetch(`${b.server.url}api/reviews`, {
		method: 'POST',
		headers: { cookie: `__Host-px_session=${b.auth.fixture.sessionToken}`, origin: b.server.url.origin, 'content-type': 'application/json' },
		body: JSON.stringify({ ...coordinates, decision: 'approve', note: 'Developer feedback is not Control approval.' }),
	})
	expect(feedback.status).toBe(200)
	expect((await b.call('create_pull_request', prInput)).isError).toBe(true)
	const approval = await h.reviewRpc.deliveryAutomation.recordApproval({ decisionId: prAuthority.decisionId, outcome: 'approved' })
	expect(approval.reviewerPrincipalId).toBe(h.reviewer.principal.id)
	expect(approval.actor.principalId).toBe(b.auth.fixture.principal.id)
	h.source.github.loseNextPrResponse = true
	const pendingPr = await operation('create_pull_request', prInput)
	expect(pendingPr.status).toBe('unknown')
	b.restart()
	const pr = await operation('reconcile_lifecycle', { projectId: coordinates.projectId, operationId: pendingPr.id })
	expect(pr.status, JSON.stringify(h.controlRequests)).toBe('completed')
	expect(h.source.github.count('/pulls', 'POST')).toBe(1)
	if (!h.source.port.observations) throw new Error('Actual Source observation port required')
	const evidence = await h.source.port.observations.observe({
		sourceBinding: publishedRevision.source,
		registration: h.registration,
		pullRequestNumber: parseDeliverySourceMutationResult(pr.result).pullRequest.number,
		signal: AbortSignal.timeout(30_000),
	})
	const checks = [...evidence.checks]
	if (options.consent === 'pull-request') {
		const refusedDecision = await operation('decide_delivery', {
			...coordinates,
			upstreamOperationId: pr.id,
			action: 'merge',
			method: 'squash',
			checks,
			idempotencyKey: 'default-unconsented-merge-decision',
		})
		expect(refusedDecision.status).toBe('unknown')
		expect(refusedDecision.result).toBeNull()
		expect(h.controlRequests.at(-1)?.status).toBe(404)
		expect(h.controlRequests.at(-1)?.body).toContain('app env not found')
		const refusedMerge = await b.call('merge_pull_request', {
			...coordinates,
			upstreamOperationId: pr.id,
			decisionId: prAuthority.decisionId,
			method: 'squash',
			checks,
			idempotencyKey: 'default-unconsented-merge',
		})
		expect(refusedMerge.isError).toBe(true)
		expect(JSON.stringify(refusedMerge.content)).toContain('not consented')
		const delegations = z.array(z.object({ targets: z.string(), permissions: z.string() }))
			.parse(b.auth.harness.sqlite.query('SELECT targets, permissions FROM iam_delegations').all())
		for (const delegation of delegations) {
			for (const action of ['source.pull-request.merge', 'deploy.trigger']) {
				expect(delegation.targets).not.toContain(action)
				expect(delegation.permissions).not.toContain(action)
			}
		}
		expect(h.source.github.isMerged).toBe(false)
		expect(h.queue).toHaveLength(0)
		expect(h.cloudDeploys).toHaveLength(0)
		return pr
	}
	const mergeDecision = await operation('decide_delivery', {
		...coordinates,
		upstreamOperationId: pr.id,
		action: 'merge',
		method: 'squash',
		checks,
		idempotencyKey: 'default-merge-decision',
	})
	const mergeAuthority = parseDeliveryDecision(mergeDecision.result)
	expect(mergeAuthority.outcome).toBe('allowed')
	const merged = await operation('merge_pull_request', {
		...coordinates,
		upstreamOperationId: pr.id,
		decisionId: mergeAuthority.decisionId,
		method: 'squash',
		checks,
		idempotencyKey: 'default-merge',
	})
	expect(merged.status).toBe('completed')
	expect(parseDeliverySourceMutationResult(merged.result).pullRequest.mergeCommitSha).toBe(h.source.github.merged)
	const deployDecision = await operation('decide_delivery', {
		...coordinates,
		upstreamOperationId: merged.id,
		action: 'deploy',
		idempotencyKey: 'default-deploy-decision',
	})
	const deployAuthority = parseDeliveryDecision(deployDecision.result)
	expect(deployAuthority.outcome).toBe('allowed')
	const deployment = await operation('deploy_revision', {
		...coordinates,
		upstreamOperationId: merged.id,
		decisionId: deployAuthority.decisionId,
		idempotencyKey: 'default-deploy',
	})
	expect(deployment.status).toBe('completed')
	expect(z.object({ commitSha: z.string(), status: z.string() }).parse(deployment.result)).toEqual({
		commitSha: h.source.github.merged,
		status: 'pending',
	})
	expect(h.cloudDeploys).toHaveLength(0)
	const mutation = z.object({ delegation_id: z.string() }).parse(
		await builderDatabase.prepare(
			"SELECT delegation_id FROM builder_hosted_delegations WHERE publication_operation_id = ? AND purpose = 'mutation'",
		).bind(publication.id).first(),
	)
	const original = z.object({ id: z.string(), targets: z.string(), expires_at: z.number() }).parse(
		b.auth.harness.sqlite.query('SELECT id, targets, expires_at FROM iam_delegations WHERE id = ?').get(mutation.delegation_id),
	)
	const mints = () =>
		z.array(z.object({ jti: z.string(), delegation_id: z.string(), provenance: z.string(), expires_at: z.number() })).parse(
			b.auth.harness.sqlite.query('SELECT jti, delegation_id, provenance, expires_at FROM iam_delegation_mints WHERE delegation_id = ?').all(
				original.id,
			),
		)
	const beforeWorker = mints()
	expect(beforeWorker.length).toBeGreaterThan(1)
	expect(new Set(beforeWorker.map(mint => mint.jti)).size).toBe(beforeWorker.length)
	b.restart()
	expect((await h.deployQueued()).map(run => run.status)).toEqual(['succeeded'])
	const afterWorker = mints()
	expect(afterWorker.length).toBeGreaterThan(beforeWorker.length)
	for (const mint of afterWorker.filter(mint => !beforeWorker.some(previous => previous.jti === mint.jti))) {
		expect(mint.delegation_id).toBe(original.id)
		expect(mint.expires_at).toBeLessThanOrEqual(original.expires_at)
		expect(z.object({ targets: z.unknown() }).parse(JSON.parse(mint.provenance)).targets).toEqual(JSON.parse(original.targets))
	}
	expect(h.cloudDeploys).toHaveLength(1)
	expect(h.cloudDeploys[0]?.app.source.ref).toBe(h.source.github.merged)
	h.source.github.advanceMain('e'.repeat(40))
	const drifted = await operation('deploy_revision', {
		...coordinates,
		upstreamOperationId: merged.id,
		decisionId: deployAuthority.decisionId,
		idempotencyKey: 'default-deploy-main-drift',
	})
	expect(drifted.status).toBe('unknown')
	expect(drifted.result).toBeNull()
	expect(h.controlRequests.at(-1)?.status).toBe(409)
	expect(h.queue).toHaveLength(0)
	expect(h.cloudDeploys).toHaveLength(1)
	const snapshot = JSON.stringify(await builderDatabase.prepare('SELECT * FROM builder_hosted_delegations').all())
		+ JSON.stringify(await builderDatabase.prepare('SELECT * FROM builder_hosted_operations').all())
		+ JSON.stringify(await h.sourceDatabase.prepare('SELECT * FROM source_mutation_intents').all())
	for (const secret of [b.issued.access_token, b.issued.refresh_token, b.auth.refreshCaller.secret, b.auth.rpcKey]) {
		expect(snapshot).not.toContain(secret)
	}
	expect(snapshot).not.toContain('"sourceJwt"')
	return deployment
}
