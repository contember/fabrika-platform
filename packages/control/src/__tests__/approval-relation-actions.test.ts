// An action held through a relation only (ADR-0103) in the approval, read from an application's source: a job that holds
// one is a line of its own in the first version too, a change of how an action is held says what it opens or closes, a
// plan covers neither by the entry of another change, and a framework release that does not know the field is refused.

import { readContractSource } from '@fabrika/check/contract'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { accessMap } from '../approval/access-map'
import { classifyAccess as classifyWithFacts } from '../approval/diff'
import { enforcementRefusal } from '../approval/enforcement'
import { RELATION_ACTIONS_SINCE } from '../approval/floors'
import { fragmentSource, planCoverage, plannedEntries, subjectFragmentHash } from '../approval/plans/coverage'
import type { AccessSnapshot } from '../approval/snapshot'
import { classifyAccess } from './helpers/access'

const FIXTURE = new URL('../../../app/src/__tests__/fixtures/relation-only/', import.meta.url)
const VOCABULARY = 'src/vocabulary.ts'
const SYNC = 'src/sync.ts'

/** The sources of the fixture application, by path. */
async function sources(): Promise<Map<string, string>> {
	const files = new Map<string, string>()
	for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(FIXTURE))) {
		files.set(path, await Bun.file(new URL(path, FIXTURE)).text())
	}
	return files
}

const FILES = await sources()

/** The application with each `[path, from, to]` edited. */
function snapshot(...edits: readonly (readonly [path: string, from: string, to: string])[]): AccessSnapshot {
	const files = new Map(FILES)
	for (const [path, from, to] of edits) {
		const text = files.get(path) ?? ''
		if (!text.includes(from)) throw new Error(`${path} does not hold ${from}`)
		files.set(path, text.replace(from, to))
	}
	return { version: 1, contract: readContractSource(files), migrations: [], checker: '0.0.0', framework: '0.9.0' }
}

const NOTHING: AccessSnapshot = { version: 1, contract: null, migrations: [], checker: '0.0.0' }
const PRIVATE_READ = "'mail.read': { label: 'Read the own mailbox', held: 'relation' }"
const marked = snapshot()
const ordinary = snapshot([VOCABULARY, PRIVATE_READ, "'mail.read': 'Read the own mailbox'"])
const withoutJob = snapshot([SYNC, "actions: ['mail.read']", "actions: ['work.read']"])

const JOB_LINE = {
	effect: 'widens',
	line: 'Job `sync` holds the relation-only action `mail.read`: it runs without a person, so it reaches the rows of everyone',
} as const

const lines = (before: AccessSnapshot, after: AccessSnapshot) => classifyAccess(before, after).changes.map(({ effect, line }) => ({ effect, line }))
const holds = (before: AccessSnapshot, after: AccessSnapshot) =>
	lines(before, after).filter(({ line }) => line.includes('relation-only') || line.includes('relation only'))

describe('the approval', () => {
	test("names a job that holds such an action, in the application's first version too", () => {
		const first = lines(NOTHING, marked)
		expect(first).toContainEqual(JOB_LINE)
		expect(first).toContainEqual({ effect: 'widens', line: 'New action `mail.read`, held through a relation only' })
		expect(first).toContainEqual({ effect: 'widens', line: 'New action `work.read`' })
		expect(holds(withoutJob, marked)).toEqual([JOB_LINE])
		expect(holds(marked, marked)).toEqual([])
	})

	test('says what an action that stops being ordinary closes, and names the job that keeps it', () => {
		expect(holds(ordinary, marked)).toEqual(expect.arrayContaining([
			{ effect: 'narrows', line: 'Action `mail.read` is held through a relation only: IAM takes it from every grant, policy and key that names it' },
			JOB_LINE,
		]))
	})

	test('says what an action that becomes ordinary opens: administrators hold it, and anyone may be granted it', () => {
		expect(holds(marked, ordinary)).toEqual([{
			effect: 'widens',
			line: "Action `mail.read` is no longer held through a relation only: the application's administrators hold it, and a grant may give it to anyone",
		}])
	})

	test('says nothing of it for an application that declares none', () => {
		const none = snapshot(
			[VOCABULARY, PRIVATE_READ, "'mail.read': 'Read the own mailbox'"],
			[VOCABULARY, "'mail.write': { label: 'Write into the own mailbox', held: 'relation' }", "'mail.write': 'Write into the own mailbox'"],
		)
		expect(holds(NOTHING, none)).toEqual([])
		expect(enforcementRefusal(none.contract, '0.9.0-dev.112')).toBeNull()
	})
})

describe('an approval plan', () => {
	test('binds how the action is held: an entry approved for its text or its job covers neither line', () => {
		const reworded = snapshot([VOCABULARY, PRIVATE_READ, "'mail.read': 'Read the mailbox'"])
		const covered = (from: AccessSnapshot, to: AccessSnapshot, planned: readonly [AccessSnapshot, AccessSnapshot]) => {
			const [before, after] = planned
			const entries = plannedEntries(fragmentSource(before), fragmentSource(after), [...classifyWithFacts(before, after).changes])
				.map((entry, index) => ({ ...entry, id: `e-${index}`, lines: new Set(entry.lines) }))
			const coverage = planCoverage(entries, fragmentSource(from), fragmentSource(to), 'transition')
			return classifyWithFacts(from, to).changes.filter((change) => change.rule === 'action.held' || change.rule === 'job.relation-action')
				.map((change) => ({ rule: change.rule, covered: coverage.covers(change) }))
		}
		expect(covered(marked, ordinary, [marked, ordinary])).toEqual([{ rule: 'action.held', covered: true }])
		expect(covered(marked, ordinary, [marked, reworded])).toEqual([{ rule: 'action.held', covered: false }])
		expect(covered(withoutJob, marked, [withoutJob, ordinary])).toEqual([{ rule: 'job.relation-action', covered: false }])
		expect(covered(withoutJob, marked, [withoutJob, marked])).toEqual([{ rule: 'job.relation-action', covered: true }])
	})

	test('keeps the fragment of an action and a job that hold nothing through a relation only', () => {
		for (const subject of [{ kind: 'action', name: 'work.read' }, { kind: 'role', name: 'member' }] as const) {
			expect(subjectFragmentHash(ordinary, subject, ordinary.contract)).toBe(subjectFragmentHash(marked, subject, marked.contract))
		}
		expect(subjectFragmentHash(ordinary, { kind: 'job', name: 'sync' }, ordinary.contract)).not.toBe(
			subjectFragmentHash(marked, { kind: 'job', name: 'sync' }, marked.contract),
		)
	})
})

describe('publication', () => {
	test('refuses the action to a framework release that does not know the field, and names the first that does', () => {
		for (const pinned of ['0.9.0-dev.14', '0.9.0-dev.112']) {
			expect(enforcementRefusal(marked.contract, pinned)).toContain(
				'declares 2 fields an earlier release would not enforce (relation-only action mail.read, relation-only action mail.write)',
			)
		}
		for (const pinned of ['0.9.0-dev.14', '0.9.0-dev.112', '0.8.4', undefined]) {
			expect(enforcementRefusal(marked.contract, pinned)).toContain(`enforces from ${RELATION_ACTIONS_SINCE.text}`)
		}
		expect(enforcementRefusal(marked.contract, RELATION_ACTIONS_SINCE.text)).toBeNull()
		expect(enforcementRefusal(marked.contract, '0.9.0')).toBeNull()
	})
})

test('the access map says which actions only a relation gives', () => {
	if (marked.contract === null) throw new Error('the fixture has a contract')
	const actions = accessMap(marked.contract).actions.map(({ action, held }) => ({ action, held }))
	expect(actions).toEqual([{ action: 'mail.read', held: 'relation' }, { action: 'mail.write', held: 'relation' }, {
		action: 'work.read',
		held: undefined,
	}])
})
