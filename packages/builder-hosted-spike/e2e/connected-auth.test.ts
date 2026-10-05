import { TokenVerifier } from '@fabrika/auth'
import { type DownstreamDelegationGrant, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { expect, setSystemTime, test } from 'bun:test'
import { z } from 'zod'
import { connectedAuth, tokenSchema } from './connected-auth'
import { connectedBuilder } from './connected-builder'

test('real IAM exact delegation retries mint fresh JTIs and private Control refresh preserves the original ceiling', async () => {
	const downstream: DownstreamDelegationGrant = {
		app: 'vozka',
		resource: 'https://control.example.test/api/automation/rpc',
		permissions: ['delivery.decide', 'source.pull-request.create'].map(action => ({ action, scope: { type: 'app', value: 'acceptance-app' } })),
		targets: ['delivery.decide', 'source.pull-request.create'].map(action => ({ action, target: { appId: 'acceptance-app', env: 'preview' } })),
	}
	const h = await connectedAuth('https://builder.example.test/mcp', [{
		action: 'builder.read',
		scope: { type: 'binding', value: 'acceptance-binding' },
	}], { downstream: [downstream] })
	try {
		const issued = await h.approve(), requestId = uuidv7()
		await expect(
			h.delegate(issued.access_token, {
				...downstream,
				targets: downstream.targets.map(entry =>
					entry.action === 'delivery.decide' ? { ...entry, target: { ...entry.target, env: 'production' } } : entry
				),
			}),
		).rejects.toThrow('not_allowed')
		const first = await h.delegate(issued.access_token, downstream, requestId)
		const retry = await h.delegate(issued.access_token, downstream, requestId)
		expect(retry.delegationId).toBe(first.delegationId)
		const verifier = new TokenVerifier(h.rpc, h.fixture.env.ISSUER, { kind: 'resource', app: downstream.app, resource: downstream.resource })
		const initial = await verifier.verify(first.token), repeated = await verifier.verify(retry.token)
		if (!initial.ok || !repeated.ok) throw new Error('Real delegation token verification failed')
		expect(repeated.claims.jti).not.toBe(initial.claims.jti)
		await h.harness.repositories.grants.createGrant({
			principalId: h.fixture.principal.id,
			app: downstream.app,
			permissions: ['deploy.trigger'],
			scopeType: 'app',
			scopeValue: 'acceptance-app',
		})
		const rejected = await h.refreshRpc.refreshDelegation({ ...h.refreshCaller, secret: 'caller-forged-private-refresh-secret' }, {
			delegationId: first.delegationId,
		})
		expect(rejected.ok).toBe(false)
		const refreshed = await h.refreshRpc.refreshDelegation(h.refreshCaller, { delegationId: first.delegationId })
		if (!refreshed.ok) throw new Error(`Real Control worker refresh failed: ${refreshed.code}`)
		const checked = await verifier.verify(refreshed.token)
		if (!checked.ok || checked.claims.authentication?.kind !== 'delegation') throw new Error('Refreshed delegation verification failed')
		expect(checked.claims.jti).not.toBe(repeated.claims.jti)
		expect(checked.claims.authentication.delegationId).toBe(first.delegationId)
		expect(checked.claims.authentication.targets).toEqual(downstream.targets)
		expect(checked.claims.perms).toEqual(initial.claims.perms)
		expect(checked.claims.exp).toBeLessThanOrEqual(initial.claims.exp)
		const snapshot = JSON.stringify(h.harness.sqlite.query('SELECT * FROM iam_delegations').all())
		for (const secret of [issued.access_token, issued.refresh_token, first.token, retry.token, refreshed.token]) expect(snapshot).not.toContain(secret)
		await h.revoke()
		expect((await h.refreshRpc.refreshDelegation(h.refreshCaller, { delegationId: first.delegationId })).ok).toBe(false)
	} finally {
		await h.close()
	}
})

test('OAuth refresh after delegation expiry starts a new flow without extending or replaying the original effect', async () => {
	const downstream: DownstreamDelegationGrant = {
		app: 'vozka',
		resource: 'https://control.example.test/api/automation/rpc',
		permissions: ['delivery.decide', 'source.pull-request.create'].map(action => ({ action, scope: { type: 'app', value: 'acceptance-app' } })),
		targets: ['delivery.decide', 'source.pull-request.create'].map(action => ({ action, target: { appId: 'acceptance-app', env: 'preview' } })),
	}
	const h = await connectedAuth('https://builder.example.test/mcp', [{
		action: 'builder.read',
		scope: { type: 'binding', value: 'acceptance-binding' },
	}], {
		downstream: [downstream],
	})
	try {
		const issued = await h.approve(), requestId = uuidv7()
		const original = await h.delegate(issued.access_token, downstream, requestId)
		const verifier = new TokenVerifier(h.rpc, h.fixture.env.ISSUER, { kind: 'resource', app: downstream.app, resource: downstream.resource })
		const originalClaims = await verifier.verify(original.token)
		if (!originalClaims.ok) throw new Error('Original delegation verification failed')
		const stored = h.harness.sqlite.query('SELECT * FROM iam_delegations ORDER BY id').all()
		setSystemTime(new Date((original.expiresAt + 1) * 1000))
		expect((await verifier.verify(original.token)).ok).toBe(false)
		expect(await h.refreshRpc.refreshDelegation(h.refreshCaller, { delegationId: original.delegationId })).toEqual({ ok: false, code: 'forbidden' })
		const response = await h.token({
			grant_type: 'refresh_token',
			client_id: h.fixture.clientId,
			refresh_token: issued.refresh_token,
			resource: 'https://builder.example.test/mcp',
		})
		expect(response.status).toBe(200)
		const refreshed = tokenSchema.parse(await response.json())
		await expect(h.delegate(refreshed.access_token, downstream, requestId)).rejects.toThrow('IAM delegation failed')
		expect(h.harness.sqlite.query('SELECT * FROM iam_delegations ORDER BY id').all()).toEqual(stored)
		const nextRequestId = uuidv7()
		const next = await h.delegate(refreshed.access_token, downstream, nextRequestId)
		expect(next.delegationId).not.toBe(original.delegationId)
		const verified = await verifier.verify(next.token)
		if (!verified.ok) throw new Error('New flow delegation verification failed')
		expect(verified.claims.authentication).toMatchObject({ kind: 'delegation', delegationId: next.delegationId, targets: downstream.targets })
		expect(verified.claims.perms).toEqual(originalClaims.claims.perms)
		expect(verified.claims.exp).toBeGreaterThan(original.expiresAt)
		const retry = await h.delegate(refreshed.access_token, downstream, nextRequestId)
		expect(retry.delegationId).toBe(next.delegationId)
		expect(retry.expiresAt).toBe(next.expiresAt)
		expect((await h.refreshRpc.refreshDelegation(h.refreshCaller, { delegationId: original.delegationId })).ok).toBe(false)
		const snapshot = JSON.stringify(h.harness.sqlite.query('SELECT * FROM iam_delegations ORDER BY id').all())
		for (const secret of [issued.access_token, issued.refresh_token, refreshed.access_token, refreshed.refresh_token, original.token, next.token]) {
			expect(snapshot).not.toContain(secret)
		}
	} finally {
		setSystemTime()
		await h.close()
	}
})

test('real browser OAuth consent/PKCE → proxy → modern MCP SDK rejects header forgery and refresh after session revocation', async () => {
	const h = await connectedBuilder()
	try {
		const listed = await h.call('list_bindings', {})
		expect(listed.isError).not.toBe(true)
		expect(z.object({ bindings: z.array(z.object({ id: z.string() })) }).parse(listed.structuredContent).bindings.map(binding => binding.id)).toEqual([
			h.binding.id,
		])
		expect((await fetch(`${h.server.url}mcp`, { headers: { [PROXY_TOKEN_HEADER]: h.issued.access_token } })).status).toBe(401)
		expect((await h.auth.token(h.issued.exchange)).status).toBe(400)
		const refreshed = await h.auth.token({
			grant_type: 'refresh_token',
			client_id: h.auth.fixture.clientId,
			resource: `${h.server.url.origin}/mcp`,
			refresh_token: h.issued.refresh_token,
		})
		expect(refreshed.status).toBe(200)
		const next = z.object({ refresh_token: z.string() }).parse(await refreshed.json())
		await h.auth.revoke()
		expect(
			(await h.auth.token({
				grant_type: 'refresh_token',
				client_id: h.auth.fixture.clientId,
				resource: `${h.server.url.origin}/mcp`,
				refresh_token: next.refresh_token,
			})).status,
		).toBe(400)
	} finally {
		await h.close()
	}
})
