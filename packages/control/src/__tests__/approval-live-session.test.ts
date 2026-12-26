// An endpoint only a live session reaches (ADR-0104) in the approval, read from an application's source: taking the
// field off opens the endpoint to a person's own key, adding it closes that, and a framework release that does not know
// the field is refused, because its handler would answer the key.

import { readContractSource } from '@fabrika/check/contract'
import type { AccessMapEndpointDto } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { accessMap } from '../approval/access-map'
import { classifyAccess as classifyWithFacts } from '../approval/diff'
import { enforcementRefusal } from '../approval/enforcement'
import { LIVE_SESSION_SINCE } from '../approval/floors'
import { fragmentSource, planCoverage, plannedEntries } from '../approval/plans/coverage'
import type { AccessSnapshot } from '../approval/snapshot'
import { classifyAccess } from './helpers/access'

const FIXTURE = new URL('../../../app/src/__tests__/fixtures/live-session/', import.meta.url)
const ENDPOINTS = 'src/endpoints.ts'

const FILES = new Map<string, string>()
for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(FIXTURE))) {
	FILES.set(path, await Bun.file(new URL(path, FIXTURE)).text())
}

/** The application with each `[from, to]` of its endpoints edited. */
function snapshot(...edits: readonly (readonly [from: string, to: string])[]): AccessSnapshot {
	const files = new Map(FILES)
	for (const [from, to] of edits) {
		const text = files.get(ENDPOINTS) ?? ''
		if (!text.includes(from)) throw new Error(`${ENDPOINTS} does not hold ${from}`)
		files.set(ENDPOINTS, text.replace(from, to))
	}
	return { version: 1, contract: readContractSource(files), migrations: [], checker: '0.0.0', framework: '0.9.0' }
}

const NOTHING: AccessSnapshot = { version: 1, contract: null, migrations: [], checker: '0.0.0' }
const guarded = snapshot()
const open = snapshot(["r.mutation({ session: 'live', ", 'r.mutation({ '])
const plain = snapshot(["r.mutation({ session: 'live', ", 'r.mutation({ '], ["r.query({ session: 'live', ", 'r.query({ '])

const lines = (before: AccessSnapshot, after: AccessSnapshot) => classifyAccess(before, after).changes.map(({ effect, line }) => ({ effect, line }))

describe('the approval', () => {
	test('names the session a new endpoint needs, and says nothing of it for one that needs none', () => {
		const words = lines(NOTHING, guarded).filter(({ line }) => line.includes('api.mail.')).map(({ line }) => line)
		const of = (id: string) => words.filter((line) => line.includes(`\`${id}\``)).join('\n')
		expect(of('api.mail.reveal')).toContain('for human callers with `mail.send`')
		expect(of('api.mail.reveal')).toContain(', signed in to a browser')
		expect(of('api.mail.revealed')).toContain('for human callers who are members, signed in to a browser')
		expect(of('api.mail.list')).not.toContain('signed in to a browser')
	})

	test('shows the field taken off as a widening and the field added as a narrowing', () => {
		expect(lines(guarded, open)).toEqual([{
			effect: 'widens',
			line: "Endpoint `api.mail.reveal` no longer needs a signed-in browser session: a person's own key calls it too",
		}])
		expect(lines(open, guarded)).toEqual([{
			effect: 'narrows',
			line: "Endpoint `api.mail.reveal` needs a signed-in browser session: a person's own key no longer calls it",
		}])
		expect(lines(guarded, guarded)).toEqual([])
	})

	test('an endpoint that loses its people or its sign-in is told by that line alone', () => {
		const contract = guarded.contract
		if (contract === null) throw new Error('the fixture has a contract')
		const become = (fields: object): AccessSnapshot => ({
			...guarded,
			contract: {
				...contract,
				endpoints: contract.endpoints.map(({ session, ...row }) =>
					row.id === 'api.mail.reveal' ? { ...row, ...fields } : { ...row, ...(session === undefined ? {} : { session }) }
				),
			},
		})
		const machine = lines(guarded, become({ callers: ['machine'] }))
		expect(machine).toContainEqual(expect.objectContaining({ effect: 'widens', line: expect.stringContaining('gains caller') }))
		expect(machine.filter(({ line }) => line.includes('session'))).toEqual([])
	})

	test('an entry approved for another change of the endpoint covers neither line', () => {
		const other = snapshot(["r.mutation({ session: 'live', ", 'r.mutation({ '], [
			"{ action: 'mail.send', app: true }",
			"{ action: 'mail.read', app: true }",
		])
		const covered = (planned: AccessSnapshot) => {
			const entries = plannedEntries(fragmentSource(guarded), fragmentSource(planned), [...classifyWithFacts(guarded, planned).changes])
				.map((entry, index) => ({ ...entry, id: `e-${index}`, lines: new Set(entry.lines) }))
			const coverage = planCoverage(entries, fragmentSource(guarded), fragmentSource(open), 'transition')
			return classifyWithFacts(guarded, open).changes.filter((change) => change.rule === 'endpoint.session').map((change) => coverage.covers(change))
		}
		expect(covered(open)).toEqual([true])
		expect(covered(other)).toEqual([false])
	})
})

describe('the access map', () => {
	test('says which endpoints only a live session reaches, under an action and among those any member reaches', () => {
		const live = (snapshot: AccessSnapshot) => {
			if (snapshot.contract === null) throw new Error('the fixture has a contract')
			const map = accessMap(snapshot.contract)
			const of = (endpoints: readonly AccessMapEndpointDto[]) => endpoints.filter((endpoint) => endpoint.session === 'live').map(({ id }) => id)
			return { actions: [...new Set(map.actions.flatMap(({ endpoints }) => of(endpoints)))], members: of(map.memberEndpoints), map }
		}
		expect(live(guarded)).toMatchObject({ actions: ['api.mail.reveal'], members: ['api.mail.revealed'] })
		expect(live(plain)).toMatchObject({ actions: [], members: [] })
		expect(JSON.stringify(live(plain).map)).not.toContain('session')
	})
})

describe('publication', () => {
	test('refuses the field to a framework release that does not know it, and names the first that does', () => {
		for (const pinned of ['0.9.0-dev.14', '0.9.0-dev.112', '0.9.0-dev.113', '0.9.0-dev.114', '0.8.4', undefined]) {
			expect(enforcementRefusal(guarded.contract, pinned)).toContain(
				'declares 2 fields an earlier release would not enforce (session of endpoint api.mail.reveal, session of endpoint api.mail.revealed)',
			)
			expect(enforcementRefusal(guarded.contract, pinned)).toContain(`enforces from ${LIVE_SESSION_SINCE.text}`)
			expect(enforcementRefusal(plain.contract, pinned)).toBeNull()
		}
		for (const pinned of [LIVE_SESSION_SINCE.text, '0.9.0']) expect(enforcementRefusal(guarded.contract, pinned)).toBeNull()
	})
})
