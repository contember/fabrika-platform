// Approving an environment's waiting secrets and variables together: what may be ticked, what a press sends and how each
// request ended, and what keeps the page from leading on to the deploy.

import { RpcError } from '@fabrika/app'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import type { ApprovalRequestDto, ConsoleAccessDto } from '../lib/api'
import {
	approvedSinceTicked,
	approveInTurn,
	deployHolds,
	type ItemResult,
	latest,
	standing,
	tickedRequests,
	togetherGroups,
	type TogetherView,
	whyNotTicked,
} from '../lib/approve-together'

const NOW = 1_800_000_000
const ME = 'p-bob'

function request(id: string, over: Partial<ApprovalRequestDto> = {}): ApprovalRequestDto {
	return {
		id,
		kind: 'apps.secrets.put',
		category: 'secrets',
		appId: 'notes',
		env: 'prod',
		state: 'pending',
		requester: { principal: { id: 'p-ada', type: 'user', label: 'ada@example.test' }, credential: 'oauth', personId: 'p-ada' },
		description: { summary: [{ text: `Set secret ${id}`, agent: false }], facts: [] },
		described: true,
		target: { type: 'secret', name: id.toUpperCase() },
		inputDigest: `sha256:${id}`,
		approvers: 1,
		requesterMayApprove: true,
		stepUp: 'none',
		deadline: NOW + 3600,
		createdAt: NOW - 60,
		updatedAt: NOW - 60,
		...over,
	}
}

function access(actions: readonly string[], scope?: { type: string; value: string }): ConsoleAccessDto {
	return {
		principal: { id: ME, type: 'user', label: 'bob@example.test' },
		global: scope === undefined ? [...actions] : [],
		scopes: scope === undefined ? [] : [{ ...scope, actions: [...actions] }],
	}
}

const ALL = access([CONTROL_ACTIONS.SECRET_MANAGE, CONTROL_ACTIONS.APP_MANAGE])

function view(pending: readonly ApprovalRequestDto[], over: Partial<TogetherView> = {}): TogetherView {
	return { pending, results: new Map(), access: ALL, me: ME, now: NOW, ...over }
}

const results = (...items: ItemResult[]) => new Map(items.map((item) => [item.request.id, item]))
const why = (item: ApprovalRequestDto, over: Partial<TogetherView> = {}) => whyNotTicked(item, view([item], over))

describe('what may be ticked', () => {
	test('the four kinds that write a value', () => {
		for (const kind of ['apps.secrets.put', 'vault.set', 'vault.rotate']) expect(why(request('a', { kind }))).toBeNull()
		expect(why(request('a', { kind: 'apps.variables.put', category: 'variables', target: { type: 'variable', name: 'A' } }))).toBeNull()
	})

	test('no other kind, whatever its category, and none without its target', () => {
		const others = [
			'apps.environments.rotateTokenKey',
			'apps.secrets.delete',
			'vault.delete',
			'apps.variables.delete',
			'apps.environments.put',
			'vault.future',
		]
		for (const kind of others) expect(why(request('a', { kind }))).not.toBeNull()
		const { target: _, ...unnamed } = request('a')
		expect(why(unnamed)).not.toBeNull()
		expect(why(request('a', { target: { type: 'variable', name: 'A' } }))).not.toBeNull()
		expect(why(request('a', { described: false }))).not.toBeNull()
	})

	test('only by a person who sees all of it: the action at the application, or globally', () => {
		expect(why(request('a'), { access: access([CONTROL_ACTIONS.ACCESS_APPROVE, CONTROL_ACTIONS.APP_MANAGE]) })).toContain('secret.manage')
		expect(why(request('a'), { access: access([CONTROL_ACTIONS.SECRET_MANAGE], { type: 'app', value: 'notes' }) })).toBeNull()
		expect(why(request('a'), { access: access([CONTROL_ACTIONS.SECRET_MANAGE], { type: 'app', value: 'shop' }) })).not.toBeNull()
		expect(why(request('a'), { access: access([CONTROL_ACTIONS.SECRET_MANAGE], { type: 'environment', value: 'prod' }) })).not.toBeNull()
		const variable = request('a', { kind: 'apps.variables.put', target: { type: 'variable', name: 'A' } })
		expect(why(variable, { access: access([CONTROL_ACTIONS.SECRET_MANAGE]) })).toContain('app.manage')
		// Unknown access offers nothing here, unlike a control elsewhere in the console.
		expect(why(request('a'), { access: null })).not.toBeNull()
	})

	test('not one this person may not approve, one that takes a passkey, or one past its deadline', () => {
		expect(why(request('a', { approvers: 2, partialApproval: { principalId: ME, label: 'bob', at: NOW } }))).not.toBeNull()
		expect(why(request('a', { approvers: 2, partialApproval: { principalId: 'p-cy', label: 'cy', at: NOW } }))).toBeNull()
		const own = request('a').requester
		expect(why(request('a', { requesterMayApprove: false, requester: { ...own, personId: ME } }))).not.toBeNull()
		expect(why(request('a', { requesterMayApprove: false, requester: { ...own, personId: null } }))).not.toBeNull()
		expect(why(request('a', { stepUp: 'webauthn' }))).not.toBeNull()
		expect(why(request('a', { deadline: NOW }))).not.toBeNull()
	})

	test('only the newest of the requests for one secret, whatever kinds they are', () => {
		const name = { target: { type: 'secret' as const, name: 'API_KEY' } }
		const older = request('a', { ...name, createdAt: NOW - 60 })
		const newer = request('b', { ...name, kind: 'vault.set', createdAt: NOW - 60 })
		expect(whyNotTicked(older, view([newer, older]))).toContain('newer request')
		expect(whyNotTicked(newer, view([newer, older]))).toBeNull()
		// A newer delete counts, one that expired does not, and neither does another environment or a variable of the name.
		expect(whyNotTicked(older, view([older, request('b', { ...name, kind: 'apps.secrets.delete' })]))).toContain('newer request')
		expect(whyNotTicked(older, view([older, { ...newer, deadline: NOW }]))).toBeNull()
		expect(whyNotTicked(older, view([older, { ...newer, env: '*' }]))).toBeNull()
		expect(whyNotTicked(older, view([older, { ...newer, target: { type: 'variable', name: 'API_KEY' } }]))).toBeNull()
		// Once the newer one was carried out here it has left the list, and the older one still may not follow it.
		expect(whyNotTicked(older, view([older], { results: results({ request: { ...newer, state: 'executed' } }) }))).toContain('newer request')
	})

	test('a tick holds only for the request as it was shown, while it may still be ticked', () => {
		const one = request('a')
		const ticks = new Map([['a', one], ['gone', request('gone')]])
		expect(tickedRequests(ticks, view([one, request('b')])).map(({ id }) => id)).toEqual(['a'])
		expect(tickedRequests(ticks, view([{ ...one, inputDigest: 'sha256:other' }]))).toEqual([])
		expect(tickedRequests(ticks, view([one], { access: null }))).toEqual([])
	})
})

describe('one press', () => {
	const refusal = (httpStatus: number, message: string) => new RpcError({ type: 'conflict', message, httpStatus })

	async function press(
		items: ApprovalRequestDto[],
		answers: Record<string, ApprovalRequestDto | Error>,
		now: Record<string, ApprovalRequestDto> = {},
	) {
		const sent: string[] = []
		const reported: ItemResult[] = []
		await approveInTurn(items, {
			approve: async (item) => {
				sent.push(`${item.id} ${item.inputDigest}`)
				const answer = answers[item.id]
				if (answer === undefined || answer instanceof Error) throw answer ?? new Error('no answer')
				return answer
			},
			read: async (id) => {
				const read = now[id]
				if (read === undefined) throw new Error('down')
				return read
			},
		}, (result) => reported.push(result))
		return { sent, reported }
	}

	test('sends each with its digest, and one refused does not stop the rest', async () => {
		const [a, b, c] = [request('a'), request('b'), request('c')]
		const { sent, reported } = await press(
			[a, b, c],
			{ a: { ...a, state: 'stale' }, b: refusal(409, 'the environment is deploying'), c: { ...c, state: 'executed' } },
			{ b },
		)
		expect(sent).toEqual(['a sha256:a', 'b sha256:b', 'c sha256:c'])
		expect(reported.map(({ request: { id, state }, problem }) => [id, state, problem])).toEqual([
			['a', 'stale', undefined],
			['b', 'pending', 'the environment is deploying'],
			['c', 'executed', undefined],
		])
	})

	test('a refusal because somebody else decided it reads as what became of it', async () => {
		const a = request('a')
		const { reported } = await press([a], { a: refusal(409, 'another decision landed first') }, { a: { ...a, state: 'executed' } })
		expect(reported).toEqual([{ request: { ...a, state: 'executed' } }])
	})

	test('an answer that never came stops the press; the rest were not sent', async () => {
		const [a, b, c] = [request('a'), request('b'), request('c')]
		for (const lost of [new TypeError('Failed to fetch'), refusal(503, 'unavailable'), refusal(401, 'sign in')]) {
			const { sent, reported } = await press([a, b, c], { a: { ...a, state: 'executed' }, b: lost })
			expect(sent).toHaveLength(2)
			expect(reported.map(({ request: { id, state } }) => [id, state])).toEqual([['a', 'executed'], ['b', 'pending'], ['c', 'pending']])
			expect(reported[2]?.problem).toContain('not sent')
		}
	})
})

describe('what holds the deploy back', () => {
	const a = request('a')
	const holds = (ticked: ApprovalRequestDto[], ...items: ItemResult[]) => deployHolds(ticked, [], { pending: [a], results: results(...items), me: ME })

	test('nothing before anything is ticked, and nothing once every one was carried out', () => {
		expect(holds([])).toEqual([])
		expect(holds([], { request: { ...a, state: 'executed' } })).toEqual([])
	})

	test('a tick not pressed yet, and every state but executed', () => {
		expect(holds([a])[0]).toContain('not approved yet')
		expect(holds([a], { request: a, problem: 'deploying' })[0]).toContain('A still waits')
		expect(holds([], { request: { ...a, approvers: 2, partialApproval: { principalId: ME, label: 'bob', at: NOW } } })[0]).toContain('second person')
		for (const state of ['approved', 'executing', 'unknown'] as const) expect(holds([], { request: { ...a, state } })[0]).toContain('not known yet')
		for (const state of ['rejected', 'expired', 'failed', 'stale'] as const) {
			expect(holds([], { request: { ...a, state } })[0]).toContain('not carried out')
		}
		// Decided elsewhere, and the page could not read how.
		expect(deployHolds([], [], { pending: [], results: results({ request: a }), me: ME })[0]).toContain('not known yet')
	})

	test('a tick another person approved since, whose approval is not taken for the one of the reader', () => {
		const shown = request('a', { approvers: 2 })
		const byCy = { ...shown, partialApproval: { principalId: 'p-cy', label: 'cy', at: NOW } }
		const after = view([byCy], { results: results({ request: byCy, problem: 'another decision landed first' }) })
		expect(standing({ request: byCy }, ME)).toBe('waits')
		expect(tickedRequests(new Map([['a', shown]]), after)).toEqual([])
		expect(approvedSinceTicked(new Map([['a', shown]]), after)).toEqual([byCy])
		expect(deployHolds([], [byCy], after)).toHaveLength(1)
		expect(deployHolds([], [byCy], after)[0]).toContain('Another person approved A')
		// Ticked again as it stands now, it counts; a list read before that approval does not hide it.
		expect(tickedRequests(new Map([['a', byCy]]), after)).toEqual([byCy])
		expect(latest(shown, { request: byCy })).toBe(byCy)
		expect(latest(byCy, { request: shown })).toBe(byCy)
	})

	test('not one unticked or refused here, nor one a newer request for the same thing made up for', () => {
		expect(holds([], { request: a, problem: 'deploying' })).toEqual([])
		expect(holds([], { request: { ...a, state: 'rejected' }, refusedHere: true })).toEqual([])
		const again = request('b', { target: { type: 'secret', name: 'A' }, state: 'executed', createdAt: NOW })
		expect(holds([], { request: { ...a, state: 'stale' } }, { request: again })).toEqual([])
		expect(holds([], { request: { ...a, state: 'stale' } }, { request: { ...again, target: { type: 'secret', name: 'B' } } })).toHaveLength(1)
	})
})

test('an environment is offered as one page once a value waits there with something else', () => {
	const deploy = (env: string) => ({ run: { appId: 'notes', env, status: 'awaiting_approval' } })
	const other = request('r', { kind: 'apps.environments.put' })
	expect(togetherGroups([request('a')], [])).toEqual([])
	expect(togetherGroups([other], [deploy('prod')])).toEqual([])
	expect(togetherGroups([request('a')], [deploy('stage')])).toEqual([])
	expect(togetherGroups([request('a'), other, request('s', { env: '*' })], [deploy('prod')])).toMatchObject([
		{ appId: 'notes', env: 'prod', others: 1, deploys: 1 },
	])
})
