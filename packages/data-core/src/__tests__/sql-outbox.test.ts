import type { MutateCommand } from '@fabrika/data-contract'
import type { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { digest } from '../cursor.js'
import { SharedSqlDataEngine } from '../sql-engine.js'
import { compileMutationPlan } from '../sql-mutation.js'
import type { AuthorizedOutboxEffect } from '../sql-seam.js'
import { changedId, cursorKey, equipmentCreate, equipmentDefinition, fixture, id } from './sql-harness.js'

const databases: Database[] = []
afterEach(() => {
	for (const database of databases.splice(0)) database.close()
})

async function setup() {
	const definition = equipmentDefinition()
	const action = definition.actions[0]
	if (action === undefined) throw new Error('Missing fixture action')
	action.integrationIds = [id(160)]
	const f = await fixture(definition)
	databases.push(f.sqlite)
	f.sqlite.exec(await Bun.file(new URL('../../migrations-sqlite/0002_invocation_custody.sql', import.meta.url)).text())
	const engine = new SharedSqlDataEngine({
		definition,
		database: f.database,
		operatorPolicy: { ...f.policy, integrationIds: [id(160)] },
		cursorKey: await cursorKey(),
		nowSeconds: () => 100,
	})
	const command: MutateCommand = {
		type: 'mutate',
		steps: [],
		idempotencyKey: 'emit',
		effects: [{ integrationId: id(160), payload: { ['__proto__']: { message: 'ready' } } }],
	}
	const payload = command.effects?.[0]?.payload
	if (payload === undefined) throw new Error('Missing fixture payload')
	const effect: AuthorizedOutboxEffect = {
		id: id(300),
		integrationId: id(160),
		targetId: id(301),
		payload,
		payloadDigest: await digest(payload),
		authorityRef: 'A'.repeat(43),
		authorityGeneration: 'd'.repeat(64),
		expiresAt: 300,
		maxAttempts: 3,
	}
	return { f, engine, command, effect }
}

test('standalone effects commit normalized receipts, authority and audit atomically', async () => {
	const { f, engine, command, effect } = await setup()
	const operationId = id(350)
	expect(await engine.hasReceipt({ command, access: f.access, fence: f.fence })).toBe(false)
	const result = await engine.execute({ command, access: f.access, fence: f.fence, operationId, authorizedOutboxEffects: [effect] })
	if (result.type !== 'mutation') throw new Error('Expected mutation')
	expect(result.receipt.changes).toEqual([])
	expect(result.receipt.outboxIds).toEqual([effect.id])
	expect(result.receipt.operationId).toBe(operationId)
	expect(f.sqlite.query('SELECT authority_generation FROM data_outbox_events').get()).toEqual({ authority_generation: effect.authorityGeneration })
	expect(f.sqlite.query('SELECT actor_id, dataset_id, status, attempts, max_attempts, authority_ref FROM data_outbox_events').get()).toEqual({
		actor_id: f.access.actorId,
		dataset_id: f.access.datasetId,
		status: 'pending',
		attempts: 0,
		max_attempts: 3,
		authority_ref: effect.authorityRef,
	})
	expect(await engine.hasReceipt({ command, access: f.access, fence: f.fence })).toBe(true)
	expect(await engine.execute({ command, access: f.access, fence: f.fence, operationId })).toEqual(result)
	expect(await engine.execute({ command, access: f.access, fence: f.fence, operationId, authorizedOutboxEffects: [{ ...effect, id: id(302) }] }))
		.toEqual(result)
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_outbox_events').get()).toEqual({ n: 1 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_audit').get()).toEqual({ n: 3 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_audit WHERE kind = ?').get('replay')).toEqual({ n: 2 })
})

test('unprepared, mismatched or unapproved effects cannot create a receipt or consume quota', async () => {
	const { f, engine, command, effect } = await setup()
	await expect(engine.execute({ command, access: f.access, fence: f.fence, authorizedOutboxEffects: [effect] })).rejects.toMatchObject({
		code: 'forbidden',
	})
	await expect(engine.execute({ command, access: f.access, fence: f.fence, operationId: id(350) })).rejects.toMatchObject({ code: 'forbidden' })
	await expect(
		engine.execute({
			command,
			access: f.access,
			fence: f.fence,
			operationId: id(350),
			authorizedOutboxEffects: [{ ...effect, payload: { changed: true } }],
		}),
	).rejects.toMatchObject({ code: 'forbidden' })
	await expect(f.engine.execute({ command, access: f.access, fence: f.fence, operationId: id(350), authorizedOutboxEffects: [effect] })).rejects
		.toMatchObject({ code: 'forbidden' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 32 })
})

test('failed domain guards roll back effects, receipt, audit and invocation calls', async () => {
	const { f, engine, command, effect } = await setup()
	const rowId = changedId(await f.execute(equipmentCreate()), 'item')
	command.steps.push({ type: 'update', entityId: id(10), rowId, expectedVersion: 99, values: [], links: [] })
	await expect(engine.execute({ command, access: f.access, fence: f.fence, operationId: id(350), authorizedOutboxEffects: [effect] })).rejects
		.toMatchObject({ code: 'conflict' })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_outbox_events').get()).toEqual({ n: 0 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 1 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_audit').get()).toEqual({ n: 1 })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 31 })
})

test('receipt hints consume no quota and cannot authorize a fresh effect after receipt removal', async () => {
	const { f, engine, command, effect } = await setup()
	await engine.execute({ command, access: f.access, fence: f.fence, operationId: id(350), authorizedOutboxEffects: [effect] })
	expect(await engine.hasReceipt({ command, access: f.access, fence: f.fence })).toBe(true)
	const changed = { ...command, idempotencyKey: 'another-key' }
	expect(await engine.hasReceipt({ command: changed, access: f.access, fence: f.fence })).toBe(false)
	f.sqlite.exec('DELETE FROM data_outbox_events')
	f.sqlite.exec('DELETE FROM data_receipts')
	await expect(engine.execute({ command, access: f.access, fence: f.fence, operationId: id(351) })).rejects.toMatchObject({ code: 'forbidden' })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 0 })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 31 })
})

test('32 prepared effects count toward the same 64-statement budget as domain writes and guards', async () => {
	const { f, engine, command, effect } = await setup()
	const prepared = Array.from({ length: 32 }, (_, index) => ({ ...effect, id: id(400 + index) }))
	command.effects = prepared.map(item => ({ integrationId: item.integrationId, payload: item.payload }))
	const plan = await compileMutationPlan({
		definition: f.definition,
		operatorPolicy: { ...f.policy, integrationIds: [effect.integrationId] },
		access: f.access,
		fence: f.fence,
		command,
		authorizedOutboxEffects: prepared,
		operationId: id(350),
		uuid: () => crypto.randomUUID(),
	})
	expect(plan.statements.length).toBeLessThanOrEqual(64)
	expect(plan.statements.every(statement => statement.values.length <= 100)).toBe(true)
	const first = await engine.execute({ command, access: f.access, fence: f.fence, operationId: id(350), authorizedOutboxEffects: prepared })
	if (first.type !== 'mutation') throw new Error('Expected mutation')
	expect(first.receipt.outboxIds).toHaveLength(32)
	const large: MutateCommand = {
		...command,
		idempotencyKey: 'effects-and-domain',
		steps: Array.from({ length: 4 }, (_, index) => ({
			type: 'create',
			key: `item-${index}`,
			entityId: id(10),
			values: [{ fieldId: id(11), value: 'Item' }, { fieldId: id(12), value: 1 }],
			links: [],
		})),
	}
	await expect(engine.execute({ command: large, access: f.access, fence: f.fence, operationId: id(351), authorizedOutboxEffects: prepared })).rejects
		.toMatchObject({ code: 'quota' })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_outbox_events').get()).toEqual({ n: 32 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 1 })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 31 })
})
