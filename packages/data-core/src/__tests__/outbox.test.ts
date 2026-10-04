import type { DataCommand } from '@fabrika/data-contract'
import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { InvocationRepository } from '../invocation-repository.js'
import { outboxEventSchema } from '../outbox-schema.js'
import { type IntegrationHttpTransport, OutboxDispatcher } from '../outbox.js'
import { DataKernelError } from '../sql-seam.js'
import { invocationFixture } from './invocation.test.js'
import { equipmentCreate, id } from './sql-harness.js'

function withEffect(command = equipmentCreate()): DataCommand {
	if (command.type === 'query') throw new Error('Missing mutation')
	return { ...command, effects: [{ integrationId: id(70), payload: { message: 'Ready' } }] }
}

function barrier() {
	let release = () => {}
	const promise = new Promise<void>(resolve => {
		release = resolve
	})
	return { promise, release: () => release() }
}

describe('durable outbox on actual SQLite', () => {
	test('commits with the domain batch, uses private child authority, and dispatches after normal completion and expiry', async () => {
		const fixture = await invocationFixture()
		const result = await fixture.service.execute(fixture.request(withEffect()))
		if (result.type !== 'mutation') throw new Error('Missing receipt')
		expect(result.receipt.outboxIds).toHaveLength(1)
		const eventId = result.receipt.outboxIds[0]
		if (eventId === undefined) throw new Error('Missing event')
		const repository = new InvocationRepository(fixture.database, fixture.uuid)
		const event = await repository.event(eventId)
		expect(event?.operation_id).toBe(fixture.calls.effects[0]?.operationId)
		expect(event?.operation_id).not.toBe(eventId)
		expect(event?.authority_generation).toBe('d'.repeat(64))
		expect(JSON.stringify(result)).not.toContain(event?.authority_ref ?? 'missing')
		await fixture.service.close(fixture.opened.invocationId, 'completed')
		fixture.advance(31)
		const requests: { url: string; init: RequestInit }[] = []
		const dispatcher = new OutboxDispatcher({
			...fixture.options,
			httpTransport: async (url, init) => {
				requests.push({ url, init })
				return new Response(new Uint8Array([0xff, 0xfe]), { status: 200 })
			},
		})
		expect(await dispatcher.dispatch(eventId)).toBe('sent')
		expect(requests).toHaveLength(1)
		const sent = requests[0]
		if (sent === undefined) throw new Error('Missing request')
		expect(sent.url).toBe(fixture.integration.url)
		expect(sent.init.redirect).toBe('manual')
		expect(sent.init.credentials).toBe('omit')
		const headers = new Headers(sent.init.headers)
		expect(headers.get('idempotency-key')).toBe(eventId)
		expect(headers.get('authorization')).toBe('Bearer operator-secret')
		expect(headers.get('cookie')).toBeNull()
		expect(fixture.calls.refreshes.at(-1)).toBe(event?.authority_ref)
		expect(await dispatcher.dispatch(eventId)).toBe('sent')
		expect(requests).toHaveLength(1)
	})

	test('failed domain CAS rolls back outbox rows; unused reserved children cannot be sent', async () => {
		const fixture = await invocationFixture()
		const created = await fixture.service.execute(fixture.request(equipmentCreate()))
		if (created.type !== 'mutation') throw new Error('Missing receipt')
		const rowId = created.receipt.changes[0]?.rowId
		if (rowId === undefined) throw new Error('Missing row')
		await expect(
			fixture.service.execute(
				fixture.request(
					withEffect({
						type: 'mutate',
						idempotencyKey: 'failed',
						steps: [{ type: 'update', entityId: id(10), rowId, expectedVersion: 99, values: [{ fieldId: id(12), value: 2 }], links: [] }],
					}),
				),
			),
		).rejects.toEqual(new DataKernelError('conflict'))
		expect(fixture.calls.effects).toHaveLength(1)
		expect((await fixture.database.prepare('SELECT * FROM data_outbox_events').all()).results).toHaveLength(0)
		const dispatcher = new OutboxDispatcher({
			...fixture.options,
			httpTransport: async () => {
				throw new Error('Must not send')
			},
		})
		await expect(dispatcher.dispatch(fixture.calls.effects[0]?.eventId ?? id(80))).rejects.toEqual(new DataKernelError('not_found'))
	})

	test('fresh-invocation idempotency replay returns the original receipt without new child reservations', async () => {
		const fixture = await invocationFixture()
		const command = withEffect()
		const first = await fixture.service.execute(fixture.request(command))
		await fixture.service.close(fixture.opened.invocationId, 'completed')
		for (let attempt = 0; attempt < 3; attempt++) {
			const fresh = await fixture.service.open({ ...fixture.source, requestId: fixture.uuid() }, id(40), {})
			const replay = await fixture.service.execute(fixture.request(command, fresh.capability))
			expect(replay).toEqual(first)
			await fixture.service.close(fresh.invocationId, 'completed')
		}
		expect(fixture.calls.effects).toHaveLength(1)
		expect((await fixture.database.prepare('SELECT * FROM data_outbox_events').all()).results).toHaveLength(1)
	})

	test('parent expiry alone preserves a committed child without requiring parent completion', async () => {
		const fixture = await invocationFixture()
		const result = await fixture.service.execute(fixture.request(withEffect()))
		if (result.type !== 'mutation') throw new Error('Missing receipt')
		fixture.advance(31)
		const dispatcher = new OutboxDispatcher({ ...fixture.options, httpTransport: async () => new Response('accepted') })
		expect(await dispatcher.dispatch(result.receipt.outboxIds[0] ?? id(90))).toBe('sent')
	})

	test('revision deactivation, policy generation change and child expiry deny pending sends', async () => {
		for (const reason of ['revision', 'generation', 'expiry']) {
			const fixture = await invocationFixture()
			const result = await fixture.service.execute(fixture.request(withEffect()))
			if (result.type !== 'mutation') throw new Error('Missing receipt')
			if (reason === 'revision') {
				await fixture.database.prepare('UPDATE data_dataset_state SET active_revision = ? WHERE dataset_id = ?')
					.bind(id(999), fixture.options.binding.datasetId).run()
			} else if (reason === 'generation') {
				await fixture.database.prepare('UPDATE data_dataset_state SET generation = ? WHERE dataset_id = ?')
					.bind('e'.repeat(64), fixture.options.binding.datasetId).run()
			} else fixture.advance(601)
			let sends = 0
			const dispatcher = new OutboxDispatcher({
				...fixture.options,
				httpTransport: async () => {
					sends++
					return new Response()
				},
			})
			expect(await dispatcher.dispatch(result.receipt.outboxIds[0] ?? id(90))).toBe('cancelled')
			expect(sends).toBe(0)
		}
	})

	test('concurrent first executions commit one receipt and one outbox event', async () => {
		const fixture = await invocationFixture()
		const fresh = await fixture.service.open({ ...fixture.source, requestId: fixture.uuid() }, id(40), {})
		const command = withEffect()
		const [first, second] = await Promise.all([
			fixture.service.execute(fixture.request(command)),
			fixture.service.execute(fixture.request(command, fresh.capability)),
		])
		expect(second).toEqual(first)
		expect((await fixture.database.prepare('SELECT * FROM data_outbox_events').all()).results).toHaveLength(1)
		expect((await fixture.database.prepare('SELECT * FROM data_receipts').all()).results).toHaveLength(1)
	})

	test('cancellation tombstones pending children, even after normal parent completion', async () => {
		const fixture = await invocationFixture()
		const result = await fixture.service.execute(fixture.request(withEffect()))
		if (result.type !== 'mutation') throw new Error('Missing receipt')
		const eventId = result.receipt.outboxIds[0] ?? id(90)
		await fixture.service.close(fixture.opened.invocationId, 'completed')
		await fixture.service.close(fixture.opened.invocationId, 'cancelled')
		let sends = 0
		const dispatcher = new OutboxDispatcher({
			...fixture.options,
			httpTransport: async () => {
				sends++
				return new Response()
			},
		})
		expect(await dispatcher.dispatch(eventId)).toBe('cancelled')
		expect(sends).toBe(0)
	})

	test('live authority revocation cancels children before send', async () => {
		const fixture = await invocationFixture()
		const result = await fixture.service.execute(fixture.request(withEffect()))
		if (result.type !== 'mutation') throw new Error('Missing receipt')
		fixture.revoke()
		let sends = 0
		const dispatcher = new OutboxDispatcher({
			...fixture.options,
			httpTransport: async () => {
				sends++
				return new Response()
			},
		})
		expect(await dispatcher.dispatch(result.receipt.outboxIds[0] ?? id(90))).toBe('cancelled')
		expect(sends).toBe(0)
	})

	test('duplicate dispatch cannot take over an active sender; cancellation preserves its unknown owner', async () => {
		const fixture = await invocationFixture()
		const result = await fixture.service.execute(fixture.request(withEffect()))
		if (result.type !== 'mutation') throw new Error('Missing receipt')
		const eventId = result.receipt.outboxIds[0] ?? id(90)
		let release: ((response: Response) => void) | undefined
		let started: (() => void) | undefined
		const admitted = new Promise<void>(resolve => {
			started = resolve
		})
		let sends = 0
		const transport: IntegrationHttpTransport = async () => {
			sends++
			return new Promise<Response>(resolve => {
				release = resolve
				started?.()
			})
		}
		const first = new OutboxDispatcher({ ...fixture.options, httpTransport: transport }).dispatch(eventId)
		await admitted
		const repository = new InvocationRepository(fixture.database, fixture.uuid)
		const owner = (await repository.event(eventId))?.owner_token
		expect(await new OutboxDispatcher({ ...fixture.options, httpTransport: transport }).dispatch(eventId)).toBe('unknown')
		await fixture.service.close(fixture.opened.invocationId, 'cancelled')
		if (release === undefined) throw new Error('Missing sender')
		release(new Response('done'))
		expect(await first).toBe('unknown')
		const after = await repository.event(eventId)
		expect(after?.owner_token).toBe(owner)
		expect(after?.cancel_requested).toBe(1)
		fixture.advance(10000)
		expect(await new OutboxDispatcher({ ...fixture.options, httpTransport: transport }).dispatch(eventId)).toBe('unknown')
		expect(sends).toBe(1)
	})

	test('a paused committed admission response does not authorize sending after observed cancellation or invalidation', async () => {
		for (const reason of ['cancel', 'revision', 'generation', 'source', 'expiry']) {
			const fixture = await invocationFixture()
			const result = await fixture.service.execute(fixture.request(withEffect()))
			if (result.type !== 'mutation') throw new Error('Missing receipt')
			const eventId = result.receipt.outboxIds[0] ?? id(90)
			const committed = barrier()
			const resume = barrier()
			const pausedDatabase: SqlDatabase = {
				prepare: text => fixture.database.prepare(text),
				async batch<T>(statements: SqlStatement[]) {
					const results = await fixture.database.batch<T>(statements)
					if (
						results.some(result =>
							result.results.some(row => {
								const parsed = outboxEventSchema.safeParse(row)
								return parsed.success && parsed.data.status === 'sending'
							})
						)
					) {
						committed.release()
						await resume.promise
					}
					return results
				},
			}
			let sends = 0
			const dispatch = new OutboxDispatcher({
				...fixture.options,
				database: pausedDatabase,
				httpTransport: async () => {
					sends++
					return new Response('accepted')
				},
			}).dispatch(eventId)
			await committed.promise
			const repository = new InvocationRepository(fixture.database, fixture.uuid)
			const owner = (await repository.event(eventId))?.owner_token
			if (reason === 'cancel') {
				await fixture.service.close(fixture.opened.invocationId, 'cancelled')
				expect((await repository.event(eventId))?.status).toBe('unknown')
			} else if (reason === 'revision') {
				await fixture.database.prepare('UPDATE data_dataset_state SET active_revision = ? WHERE dataset_id = ?')
					.bind(id(999), fixture.options.binding.datasetId).run()
			} else if (reason === 'generation') {
				await fixture.database.prepare('UPDATE data_dataset_state SET generation = ? WHERE dataset_id = ?')
					.bind('e'.repeat(64), fixture.options.binding.datasetId).run()
			} else if (reason === 'source') fixture.revoke()
			else fixture.advance(601)
			resume.release()
			expect(await dispatch).toBe('cancelled')
			expect(sends).toBe(0)
			expect((await repository.event(eventId))?.owner_token).toBe(owner)
		}
	})

	test('the final local send gate observes cancellation committed during the post-admission authority refresh', async () => {
		const fixture = await invocationFixture()
		const result = await fixture.service.execute(fixture.request(withEffect()))
		if (result.type !== 'mutation') throw new Error('Missing receipt')
		const eventId = result.receipt.outboxIds[0] ?? id(90)
		const refreshed = barrier()
		const resume = barrier()
		let refreshes = 0
		const authorizer = {
			...fixture.options.authorizer,
			async refresh(input: Parameters<typeof fixture.options.authorizer.refresh>[0]) {
				const result = await fixture.options.authorizer.refresh(input)
				if (++refreshes === 2) {
					refreshed.release()
					await resume.promise
				}
				return result
			},
		}
		let sends = 0
		const dispatch = new OutboxDispatcher({
			...fixture.options,
			authorizer,
			httpTransport: async () => {
				sends++
				return new Response()
			},
		}).dispatch(eventId)
		await refreshed.promise
		await fixture.service.close(fixture.opened.invocationId, 'cancelled')
		const repository = new InvocationRepository(fixture.database, fixture.uuid)
		expect((await repository.event(eventId))?.status).toBe('unknown')
		resume.release()
		expect(await dispatch).toBe('cancelled')
		expect(sends).toBe(0)
	})

	test('authority outage defers a pending event without calling the transport', async () => {
		const fixture = await invocationFixture()
		const result = await fixture.service.execute(fixture.request(withEffect()))
		if (result.type !== 'mutation') throw new Error('Missing receipt')
		const eventId = result.receipt.outboxIds[0] ?? id(90)
		fixture.outage()
		let sends = 0
		const dispatcher = new OutboxDispatcher({
			...fixture.options,
			httpTransport: async () => {
				sends++
				return new Response()
			},
		})
		await expect(dispatcher.dispatch(eventId)).rejects.toEqual(new DataKernelError('unavailable'))
		expect(sends).toBe(0)
		expect((await new InvocationRepository(fixture.database, fixture.uuid).event(eventId))?.status).toBe('pending')
	})

	test('timeouts, failures and non-2xx outcomes retain unknown admission and prohibit restart resend', async () => {
		const transports: IntegrationHttpTransport[] = [
			async () => {
				throw new Error('Secret transport failure')
			},
			async () => new Response('upstream secret', { status: 500 }),
			async () => new Response('redirect', { status: 302, headers: { location: 'https://untrusted.example' } }),
			async () => new Response(new Uint8Array(256 * 1024 + 1), { status: 200 }),
		]
		for (const transport of transports) {
			const fixture = await invocationFixture()
			const result = await fixture.service.execute(fixture.request(withEffect()))
			if (result.type !== 'mutation') throw new Error('Missing receipt')
			const eventId = result.receipt.outboxIds[0] ?? id(90)
			let sends = 0
			const wrapped: IntegrationHttpTransport = async (url, init) => {
				sends++
				return transport(url, init)
			}
			const dispatcher = new OutboxDispatcher({ ...fixture.options, httpTransport: wrapped })
			expect(await dispatcher.dispatch(eventId)).toBe('unknown')
			fixture.advance(10000)
			const restarted = new OutboxDispatcher({ ...fixture.options, httpTransport: wrapped })
			expect(await restarted.dispatch(eventId)).toBe('unknown')
			expect(sends).toBe(1)
			const event = await new InvocationRepository(fixture.database, fixture.uuid).event(eventId)
			expect(event?.owner_token).not.toBeNull()
			expect(event?.attempts).toBe(1)
		}
	})
})
