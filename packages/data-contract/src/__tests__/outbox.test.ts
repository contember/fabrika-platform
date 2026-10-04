import { describe, expect, test } from 'bun:test'
import {
	type DataRequest,
	dataRequestSchema,
	type MutateCommand,
	mutateCommandSchema,
	mutationReceiptSchema,
	type OutboxEffect,
	outboxEffectSchema,
	type TransitionCommand,
	transitionCommandSchema,
} from '../index.js'
import { id } from './fixtures.js'

const effect = { integrationId: id(160), payload: { event: 'course.complete', score: '92.50' } } satisfies OutboxEffect
const mutate = { type: 'mutate', idempotencyKey: 'course:notify:1', steps: [] } satisfies MutateCommand
const transition = {
	type: 'transition',
	idempotencyKey: 'course:complete:1',
	transitionId: id(151),
	rowId: id(90),
	expectedVersion: 4,
} satisfies TransitionCommand

describe('bounded outbox effect contract', () => {
	test('preserves every JSON payload key and value through both command variants', () => {
		const payload: unknown = JSON.parse(
			'{"__proto__":{"marker":"business-value"},"constructor":"course","prototype":null,"details":{"toString":"label","lessons":[1,true,null,{"name":"final"}]}}',
		)
		const input = { integrationId: id(160), payload }
		const parsedEffect = outboxEffectSchema.parse(input)
		expect(payload).toEqual(parsedEffect.payload)
		expect(Object.hasOwn(parsedEffect.payload, '__proto__')).toBe(true)
		expect(JSON.stringify(parsedEffect)).toBe(JSON.stringify(input))
		for (const command of [mutate, transition]) {
			const request = {
				version: 1,
				capability: 'A'.repeat(43),
				requestId: id(1),
				command: { ...command, effects: [parsedEffect] },
			} satisfies DataRequest
			const parsed = dataRequestSchema.parse(request)
			expect(parsed).toEqual(request)
			expect(JSON.stringify(parsed)).toBe(JSON.stringify(request))
		}
	})

	test('allows distinct effects for the same integration under one command idempotency key', () => {
		const effects: readonly OutboxEffect[] = [effect, { ...effect, payload: { event: 'course.complete', score: '88.00' } }]
		expect(mutateCommandSchema.parse({ ...mutate, effects }).effects).toEqual(effects)
		expect(transitionCommandSchema.parse({ ...transition, effects }).effects).toEqual(effects)
	})

	test('accepts 32 effects and rejects present empty or oversized lists for both commands', () => {
		const effects = Array.from({ length: 32 }, (_, index) => ({ ...effect, payload: { sequence: index } }))
		for (const command of [mutate, transition]) {
			const request = { version: 1, capability: 'A'.repeat(43), requestId: id(1), command: { ...command, effects } } satisfies DataRequest
			expect(dataRequestSchema.parse(request)).toEqual(request)
			for (const invalid of [[], [...effects, effect], null, effect]) {
				expect(dataRequestSchema.safeParse({ ...request, command: { ...command, effects: invalid } }).success).toBe(false)
			}
		}
	})

	test.each([
		{ label: 'missing integration ID', value: { payload: {} } },
		{ label: 'malformed integration ID', value: { ...effect, integrationId: 'mail.send' } },
		{ label: 'missing payload', value: { integrationId: id(160) } },
		{ label: 'array payload', value: { ...effect, payload: [] } },
		{ label: 'null payload', value: { ...effect, payload: null } },
		{ label: 'scalar payload', value: { ...effect, payload: 'message' } },
		{ label: 'nonfinite payload number', value: { ...effect, payload: { score: Number.POSITIVE_INFINITY } } },
		{ label: 'undefined payload property', value: { ...effect, payload: { score: undefined } } },
		{ label: 'non-JSON object', value: { ...effect, payload: new Date(0) } },
	])('rejects $label', ({ label, value }) => {
		expect(outboxEffectSchema.safeParse(value).success).toBe(false)
		expect(mutateCommandSchema.safeParse({ ...mutate, effects: [value] }).success).toBe(false)
		expect(transitionCommandSchema.safeParse({ ...transition, effects: [value] }).success).toBe(false)
	})

	test.each([
		'url',
		'sourceURL',
		'targetId',
		'targetRef',
		'credentials',
		'headers',
		'actorId',
		'actor',
		'authority',
		'dispatchAuthority',
		'payloadDigest',
		'requestDigest',
		'eventId',
		'outboxId',
		'idempotencyKey',
	])('rejects caller-supplied %s on effect envelopes', field => {
		const value = { ...effect, [field]: 'caller-supplied' }
		expect(outboxEffectSchema.safeParse(value).success).toBe(false)
		expect(mutateCommandSchema.safeParse({ ...mutate, effects: [value] }).success).toBe(false)
		expect(transitionCommandSchema.safeParse({ ...transition, effects: [value] }).success).toBe(false)
	})

	test('accepts effect-only receipt shapes with no domain changes', () => {
		const receipt = { operationId: id(80), requestDigest: 'a'.repeat(64), changes: [], outboxIds: [id(81)] }
		expect(mutationReceiptSchema.parse(receipt)).toEqual(receipt)
	})
})
