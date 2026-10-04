import type { DataAuthoritySnapshot, EstablishDataAuthorityInput, PrepareDispatchAuthorityInput } from '@fabrika/auth-core'
import type { DataCommand, DataRequest } from '@fabrika/data-contract'
import { describe, expect, test } from 'bun:test'
import type { AuthorityPort } from '../authority-port.js'
import { InvocationRepository } from '../invocation-repository.js'
import { capabilityHash, createCapability, type DataBinding } from '../invocation-schema.js'
import { DataService, type DataServiceOptions } from '../invocation.js'
import type { TrustedIntegration } from '../outbox-schema.js'
import { compileDefinitionInstall } from '../sql-schema.js'
import { DataKernelError, type TrustedOperatorPolicy } from '../sql-seam.js'
import { cursorKey, equipmentCreate, equipmentDefinition, id, query, SqliteTestDatabase } from './sql-harness.js'

export async function invocationFixture(readOnly = false) {
	const database = new SqliteTestDatabase()
	const definition = equipmentDefinition()
	const action = definition.actions[0]
	if (action === undefined) throw new Error('Missing action')
	if (readOnly) {
		action.mode = 'read'
		action.access = action.access.map(access => ({ ...access, operations: ['read'], writeFields: [] }))
		action.transitionIds = []
		definition.workflows = []
	} else action.integrationIds = [id(70)]
	const binding: DataBinding = {
		projectId: id(300),
		appId: 'equipment',
		environment: 'preview',
		datasetId: id(200),
		revisionId: id(201),
		generation: 'a'.repeat(64),
		constraintsDigest: 'c'.repeat(64),
		executionFence: 1,
	}
	const policy: TrustedOperatorPolicy = { owner: 'actor', scopes: null, entityAccess: structuredClone(action.access), integrationIds: [id(70)] }
	const integration: TrustedIntegration = {
		id: id(70),
		targetId: id(71),
		url: 'https://integration.example/notify',
		method: 'POST',
		headers: [{ name: 'authorization', value: 'Bearer operator-secret' }],
		maxPayloadBytes: 65536,
		timeoutMs: 1000,
		maxAttempts: 3,
		maxAgeSeconds: 600,
	}
	let time = 1700000000
	let next = 1000
	const uuid = () => id(next++)
	const clock = () => time
	const initial: DataAuthoritySnapshot = {
		authorityRef: createCapability(() => new Uint8Array(32).fill(7)),
		actorId: 'alice',
		principalType: 'user',
		provenance: { kind: 'session', sessionId: 'source-session' },
		grantIds: ['grant'],
		permissions: [{ action: action.permission }],
		authorityGeneration: 'b'.repeat(64),
		expiresAt: time + 30,
	}
	const calls: { proofs: EstablishDataAuthorityInput[]; effects: PrepareDispatchAuthorityInput[]; refreshes: string[] } = {
		proofs: [],
		effects: [],
		refreshes: [],
	}
	const snapshots = new Map<string, DataAuthoritySnapshot>([[initial.authorityRef, initial]])
	let denied = false
	let unavailable = false
	const authorizer: AuthorityPort = {
		async establish(input) {
			calls.proofs.push(structuredClone(input))
			return denied ? { ok: false, code: 'forbidden' } : { ok: true, authority: structuredClone(initial) }
		},
		async refresh(input) {
			calls.refreshes.push(input.authorityRef)
			if (unavailable) throw new Error('upstream private-jwt')
			const snapshot = snapshots.get(input.authorityRef)
			return denied || snapshot === undefined ? { ok: false, code: 'forbidden' } : { ok: true, authority: structuredClone(snapshot) }
		},
		async prepareDispatch(input) {
			calls.effects.push(structuredClone(input))
			const snapshot = {
				...structuredClone(initial),
				authorityRef: createCapability(() => new Uint8Array(32).fill(next++ % 256)),
				authorityGeneration: 'd'.repeat(64),
				expiresAt: input.expiresAt,
			}
			snapshots.set(snapshot.authorityRef, snapshot)
			return { ok: true, authority: snapshot }
		},
	}
	const install = await compileDefinitionInstall({ definition, dialect: 'sqlite', ...binding })
	await database.batch(install.statements.map(statement => database.prepare(statement.text).bind(...statement.values)))
	const options: DataServiceOptions = {
		database,
		binding,
		definition,
		operatorPolicy: policy,
		cursorKey: await cursorKey(),
		authorizer,
		integrations: [integration],
		clock,
		uuid,
	}
	const service = new DataService(options)
	await service.initializeCustody()
	const source = { requestId: uuid(), sourceApp: 'equipment', sourceAudience: 'https://equipment.example', sourceJwt: 'private-source-jwt', readOnly }
	const opened = await service.open(source, id(40), {})
	const request = (command: DataCommand, capability = opened.capability): DataRequest => ({ version: 1, requestId: uuid(), capability, command })
	return {
		database,
		definition,
		options,
		service,
		opened,
		request,
		source,
		calls,
		initial,
		snapshots,
		clock,
		uuid,
		integration,
		advance(seconds: number) {
			time += seconds
		},
		revoke() {
			denied = true
		},
		restore() {
			denied = false
		},
		outage() {
			unavailable = true
		},
	}
}

describe('trusted invocation custody on actual SQLite', () => {
	test('stores only the capability hash and verified identity, never the source JWT', async () => {
		const fixture = await invocationFixture()
		const rows = await fixture.database.prepare('SELECT * FROM data_invocation_custody').all()
		const encoded = JSON.stringify(rows)
		expect(encoded).not.toContain(fixture.opened.capability)
		expect(encoded).not.toContain(fixture.source.sourceJwt)
		expect(encoded).toContain(await capabilityHash(fixture.opened.capability))
		expect(encoded).toContain('alice')
		expect(fixture.calls.proofs[0]?.sourceJwt).toBe(fixture.source.sourceJwt)
	})

	test('rejects forged request context and unknown capabilities before authority inspection', async () => {
		const fixture = await invocationFixture()
		const valid = fixture.request({ type: 'query', query: query() })
		const forged = { ...valid, actorId: 'admin' }
		await expect(fixture.service.execute(forged)).rejects.toEqual(new DataKernelError('invalid_input'))
		await expect(fixture.service.execute(fixture.request(valid.command, createCapability()))).rejects.toEqual(new DataKernelError('forbidden'))
		expect(fixture.calls.refreshes).toHaveLength(0)
	})

	test('enforces actor ownership and refuses opaque stale write versions', async () => {
		const fixture = await invocationFixture()
		await fixture.service.execute(fixture.request(equipmentCreate()))
		const result = await fixture.service.execute(fixture.request({ type: 'query', query: query() }))
		expect(result.type).toBe('query')
		if (result.type !== 'query') throw new Error('Missing query')
		expect(result.page.rows).toHaveLength(1)
		const row = result.page.rows[0]
		if (row === undefined) throw new Error('Missing row')
		await fixture.database.prepare('UPDATE e_0000000000004000800000000000000a SET owner_id = ?').bind('bob').run()
		const hidden = await fixture.service.execute(fixture.request({ type: 'query', query: query() }))
		if (hidden.type !== 'query') throw new Error('Missing query')
		expect(hidden.page.rows).toHaveLength(0)
		expect(hidden.page.count).toBe(0)
		await expect(
			fixture.service.execute(
				fixture.request({
					type: 'mutate',
					idempotencyKey: 'hidden',
					steps: [{ type: 'update', entityId: id(10), rowId: row.rowId, expectedVersion: 1, values: [{ fieldId: id(12), value: 2 }], links: [] }],
				}),
			),
		).rejects.toEqual(new DataKernelError('not_found'))
	})

	test('expiry and completion reject subsequent calls', async () => {
		const expired = await invocationFixture()
		expired.advance(30)
		await expect(expired.service.execute(expired.request({ type: 'query', query: query() }))).rejects.toEqual(new DataKernelError('forbidden'))
		const completed = await invocationFixture()
		await completed.service.close(completed.opened.invocationId, 'completed')
		await expect(completed.service.execute(completed.request({ type: 'query', query: query() }))).rejects.toEqual(new DataKernelError('forbidden'))
	})

	test('persists read-only admission and copies mutable definitions', async () => {
		const fixture = await invocationFixture(true)
		const action = fixture.definition.actions[0]
		if (action === undefined) throw new Error('Missing action')
		action.mode = 'write'
		await expect(fixture.service.execute(fixture.request(equipmentCreate()))).rejects.toEqual(new DataKernelError('forbidden'))
		expect((await fixture.service.execute(fixture.request({ type: 'query', query: query() }))).type).toBe('query')
		const writable = await invocationFixture()
		await expect(writable.service.open({ ...writable.source, readOnly: true }, id(40), {})).rejects.toEqual(new DataKernelError('forbidden'))
	})

	test('serializes 32-call quota without a separate pre-use race', async () => {
		const fixture = await invocationFixture()
		const calls = await Promise.allSettled(
			Array.from({ length: 34 }, () => fixture.service.execute(fixture.request({ type: 'query', query: query() }))),
		)
		expect(calls.filter(result => result.status === 'fulfilled')).toHaveLength(32)
		expect(calls.filter(result => result.status === 'rejected')).toHaveLength(2)
		const repository = new InvocationRepository(fixture.database, fixture.uuid)
		expect((await repository.byId(fixture.opened.invocationId))?.calls_remaining).toBe(0)
	})

	test('live revocation is monotonic locally; later authority cannot restore or widen the invocation', async () => {
		const fixture = await invocationFixture()
		fixture.revoke()
		await expect(fixture.service.execute(fixture.request({ type: 'query', query: query() }))).rejects.toEqual(new DataKernelError('forbidden'))
		fixture.restore()
		await expect(fixture.service.execute(fixture.request({ type: 'query', query: query() }))).rejects.toEqual(new DataKernelError('forbidden'))
		const widened = await invocationFixture()
		widened.initial.permissions.push({ action: 'other.action' })
		await expect(widened.service.execute(widened.request({ type: 'query', query: query() }))).rejects.toEqual(new DataKernelError('forbidden'))
	})

	test('authority outages fail closed without leaking upstream errors', async () => {
		const fixture = await invocationFixture()
		fixture.outage()
		await expect(fixture.service.execute(fixture.request({ type: 'query', query: query() }))).rejects.toEqual(new DataKernelError('unavailable'))
	})
})
