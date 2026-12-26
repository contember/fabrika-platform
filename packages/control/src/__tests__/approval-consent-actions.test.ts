// An action an agent's grant must name (`consent: 'explicit'`, ADR-0109) in the approval, read from an application's
// source: asking for the name narrows, dropping it widens, and a plan covers neither by an entry approved for another change.

import { readContractSource } from '@fabrika/check/contract'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { accessMap } from '../approval/access-map'
import { classifyAccess as classifyWithFacts } from '../approval/diff'
import { relationGrantsRefusal } from '../approval/enforcement'
import { fragmentSource, planCoverage, plannedEntries, subjectFragmentHash } from '../approval/plans/coverage'
import type { AccessSnapshot } from '../approval/snapshot'
import { classifyAccess } from './helpers/access'

const FIXTURE = new URL('../../../app/src/__tests__/fixtures/agent-tools/', import.meta.url)
const VOCABULARY = 'src/vocabulary.ts'
const files = new Map<string, string>()
for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(FIXTURE))) {
	files.set(path, await Bun.file(new URL(path, FIXTURE)).text())
}

/** The application with `work.write` declared as `written`. */
function snapshot(written: string): AccessSnapshot {
	const plain = "'work.write': 'Change tasks'"
	const text = files.get(VOCABULARY) ?? ''
	if (!text.includes(plain)) throw new Error(`${VOCABULARY} does not hold ${plain}`)
	const sources = new Map(files).set(VOCABULARY, text.replace(plain, `'work.write': ${written}`))
	return { version: 1, contract: readContractSource(sources), migrations: [], checker: '0.0.0', framework: '0.9.0' }
}

const NOTHING: AccessSnapshot = { version: 1, contract: null, migrations: [], checker: '0.0.0' }
const ordinary = snapshot("'Change tasks'")
const asking = snapshot("{ label: 'Change tasks', consent: 'explicit' }")
const reworded = snapshot("'Change a task'")

const lines = (before: AccessSnapshot, after: AccessSnapshot) => classifyAccess(before, after).changes.map(({ effect, line }) => ({ effect, line }))

describe('the approval', () => {
	test('says what an action that asks to be named takes from agents, and what one that stops gives them', () => {
		expect(lines(ordinary, asking)).toEqual([{
			effect: 'narrows',
			line: 'Action `work.write` is held by an agent only when a person allows it by name: an agent whose grant names no action loses it',
		}])
		expect(lines(asking, ordinary)).toEqual([{
			effect: 'widens',
			line:
				'Action `work.write` no longer has to be allowed by name: an agent whose grant names no action holds it for its person, unless the grant was given while the name was asked for',
		}])
		expect(lines(asking, asking)).toEqual([])
	})

	test('shows the new words of an action a person allows by name, and of no other', () => {
		expect(lines(asking, snapshot("{ label: 'Change a task', consent: 'explicit' }"))).toEqual([{
			effect: 'neutral',
			line: 'Action `work.write`, which a person allows by name, is now labelled "Change a task", not "Change tasks"',
		}])
		expect(lines(ordinary, reworded)).toEqual([])
	})

	test('names it on a new action, and nothing of it for an application that asks for none', () => {
		const line = 'New action `work.write`, which an agent holds only when a person allows it by name'
		expect(lines(NOTHING, asking)).toContainEqual({ effect: 'widens', line })
		expect(lines(NOTHING, ordinary)).toContainEqual({ effect: 'widens', line: 'New action `work.write`' })
	})

	test('the access map marks it, and no framework release is too old for it: IAM alone applies it', () => {
		const marked = (of: AccessSnapshot) =>
			(of.contract === null ? [] : accessMap(of.contract).actions.filter(({ consent }) => consent === 'explicit'))
				.map(({ action }) => action)
		expect(marked(asking)).toEqual(['work.write'])
		expect(marked(ordinary)).toEqual([])
		expect(relationGrantsRefusal(asking.contract, '0.8.4')).toBeNull()
	})
})

describe('an approval plan', () => {
	test('covers the change it was approved for, and not by an entry for the action as it reads', () => {
		const covered = (from: AccessSnapshot, to: AccessSnapshot, planned: AccessSnapshot) => {
			const entries = plannedEntries(fragmentSource(from), fragmentSource(planned), [...classifyWithFacts(from, planned).changes])
				.map((entry, index) => ({ ...entry, id: `e-${index}`, lines: new Set(entry.lines) }))
			const coverage = planCoverage(entries, fragmentSource(from), fragmentSource(to), 'transition')
			return classifyWithFacts(from, to).changes.map((change) => [change.rule, coverage.covers(change)])
		}
		expect(covered(asking, ordinary, ordinary)).toEqual([['action.consent', true]])
		expect(covered(asking, ordinary, reworded)).toEqual([['action.consent', false]])
	})

	test('keeps the fragment of every other action', () => {
		const hash = (of: AccessSnapshot, name: string) => subjectFragmentHash(of, { kind: 'action', name }, of.contract)
		expect(hash(asking, 'work.read')).toBe(hash(ordinary, 'work.read'))
		expect(hash(asking, 'work.write')).not.toBe(hash(ordinary, 'work.write'))
	})
})
