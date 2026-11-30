// What a plan entry binds to (ADR-0050 §5): a subject's content before and after, and the lines the approver read for
// it. Entries chain: `A → B` and `B → C` cover a deploy `A → C`, but only the lines some entry of the chain showed.

import type { AccessChangeDto, PlanBinding } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { classifyAccess } from '../approval/diff'
import { type CoveringEntry, fragmentSource, planCoverage, plannedEntries, subjectFragmentHash, subjectKeyOf } from '../approval/plans/coverage'
import { readAccessSnapshot } from '../approval/read'
import { type AccessSnapshot, snapshotDigest } from '../approval/snapshot'
import { memoryCommits } from './helpers/commits'
import { BASE, edited } from './helpers/contracts'
import { kitFiles } from './helpers/kit-contract'

const DELETES = edited("editor: { grants: ['notes.read', 'notes.write']", "editor: { grants: ['notes.read', 'notes.write', 'notes.delete']")
const ASSIGNABLE = edited("assignableBy: ['owner'] } },\n\t},", "assignableBy: ['owner', 'editor'] } },\n\t},", DELETES)

async function snapshot(source: string): Promise<AccessSnapshot> {
	const commit = await memoryCommits({ 'fabrika.contract.ts': source }).open({
		repoUrl: 'github.com/acme/notes',
		commitSha: 'a'.repeat(40),
		wanted: () => true,
		signal: AbortSignal.timeout(10_000),
	})
	return readAccessSnapshot(commit, '', 'notes')
}

function entriesOf(from: AccessSnapshot, to: AccessSnapshot, prefix: string): CoveringEntry[] {
	const changes: AccessChangeDto[] = [...classifyAccess(from, to).changes]
	return plannedEntries(fragmentSource(from), fragmentSource(to), changes).map((entry, index) => ({
		...entry,
		id: `${prefix}-${index}`,
		lines: new Set(entry.lines),
	}))
}

describe('plan coverage', () => {
	test('a chain of transitions covers the deploy of both, and both entries are used', async () => {
		const [a, b, c] = await Promise.all([snapshot(BASE), snapshot(DELETES), snapshot(ASSIGNABLE)])
		const entries = [...entriesOf(a, b, 'first'), ...entriesOf(b, c, 'second')]
		const deploy = classifyAccess(a, c).changes.filter((change) => change.rule === 'role.grants')
		expect(deploy.length).toBe(1)
		const coverage = planCoverage(entries, fragmentSource(a), fragmentSource(c), 'transition')
		expect(deploy.every((line) => coverage.covers(line))).toBe(true)
		expect(coverage.used()).toEqual(['first-0', 'second-0'])
	})

	test('a broken chain covers nothing; after-state covers the line by the last entry alone', async () => {
		const [a, b, c] = await Promise.all([snapshot(BASE), snapshot(DELETES), snapshot(ASSIGNABLE)])
		const line = classifyAccess(a, c).changes.find((change) => change.rule === 'role.grants')
		if (line === undefined) throw new Error('no role.grants line')
		expect(planCoverage(entriesOf(b, c, 'second'), fragmentSource(a), fragmentSource(c), 'transition').covers(line)).toBe(false)
		// The last transition did not show the line itself, so even the after-state does not cover it.
		expect(planCoverage(entriesOf(b, c, 'second'), fragmentSource(a), fragmentSource(c), 'after-state').covers(line)).toBe(false)
		expect(planCoverage(entriesOf(a, c, 'direct'), fragmentSource(b), fragmentSource(c), 'after-state').covers(line)).toBe(true)
	})

	test('a line of another subject, or with other words, is never covered', async () => {
		const [a, b] = await Promise.all([snapshot(BASE), snapshot(DELETES)])
		const coverage = planCoverage(entriesOf(a, b, 'first'), fragmentSource(a), fragmentSource(b), 'transition')
		const line = classifyAccess(a, b).changes.find((change) => change.rule === 'role.grants')
		if (line === undefined) throw new Error('no role.grants line')
		expect(coverage.covers(line)).toBe(true)
		expect(coverage.covers({ ...line, line: `${line.line}, and more` })).toBe(false)
		expect(coverage.covers({ ...line, subject: { kind: 'role', name: 'owner' } })).toBe(false)
		const { subject: _, ...unplaced } = line
		expect(coverage.covers(unplaced)).toBe(false)
	})

	test("a migration's fragment holds the access entries that name its views; a subject whose fragment did not change gets no entry", async () => {
		const commit = await memoryCommits(kitFiles()).open({
			repoUrl: 'github.com/acme/notes',
			commitSha: 'a'.repeat(40),
			wanted: () => true,
			signal: AbortSignal.timeout(10_000),
		})
		const base = await readAccessSnapshot(commit, '', 'notes')
		const contract = base.contract
		const notes = contract?.tables['notes']
		if (contract === null || notes === undefined) throw new Error('the kit contract has a notes table')
		const file = '20261012110000_shared.sql'
		const declared: AccessSnapshot = { ...base, databaseCode: [{ kind: 'view', object: 'shared_notes', file, line: 1 }] }
		const named: AccessSnapshot = {
			...declared,
			contract: {
				...contract,
				tables: {
					...contract.tables,
					notes: { ...notes, access: { member: { view: 'shared_notes', row: 'note_id', principal: 'principal_id', member: null } } },
				},
			},
		}
		const subject = { kind: 'migration' as const, name: file }
		const hash = (of: AccessSnapshot) => subjectFragmentHash(of, subject, fragmentSource(of).contract)
		// An access entry naming the file's view changes the file's fragment, though the file did not change.
		expect(hash(named)).not.toBe(hash(declared))
		const line: AccessChangeDto = { effect: 'widens', line: `Migration ${file} declares view shared_notes`, rule: 'migration.database-code', subject }
		expect(plannedEntries(fragmentSource(declared), fragmentSource(named), [line]).map((entry) => entry.subject)).toEqual([`migration:${file}`])
		// The same fragment on both sides: no entry could bind what the line shows.
		expect(plannedEntries(fragmentSource(declared), fragmentSource(declared), [line])).toEqual([])
	})
})

/** `notes.summary`'s handler running one `ctx.sql` statement; `moved` puts it two lines further down. */
const statementBody = (statement: string, moved = false): string =>
	moved
		? `async ({ ctx }) => {\n\n\t\tconst rows = await ctx.sql(Summary)\`${statement}\`\n\t\treturn { title: rows[0]?.title ?? '' }\n\t}`
		: `async ({ ctx }) => ({ title: (await ctx.sql(Summary)\`${statement}\`)[0]?.title ?? '' })`
const SCOPED = "select title from notes where ${ctx.sql.scope(ctx.target, 'notes')}"
const UNSCOPED = 'select title from notes'
const ENDPOINTS = 'src/notes/endpoints.ts'
const QUERIES = 'src/notes/queries.ts'
const queries = (statement: string): Record<string, string> => ({ [QUERIES]: `export const count = (sql) => sql(Count)\`${statement}\`\n` })

/** A kit file with `from` replaced by `to`; a missing `from` is a mistake in the test. */
function editedKit(file: string, from: string, to: string): Record<string, string> {
	const text = kitFiles()[file]
	if (text === undefined || !text.includes(from)) throw new Error(`${file} holds no ${from}`)
	return { [file]: text.replace(from, to) }
}
/** `audit` is read with `notes.write`: a table policy no statement names. */
const AUDIT_POLICY = editedKit('src/db/tables.ts', "actions: { read: 'notes.read' } }", "actions: { read: 'notes.write' } }")
/** The vocabulary gains an action: no statement depends on it. */
const NEW_ACTION = editedKit('src/vocabulary.ts', "'notes.write': 'Write notes' }", "'notes.write': 'Write notes', 'notes.export': 'Export notes' }")

async function kit(statement: string, options: { retitle?: string; moved?: boolean; extra?: Record<string, string> } = {}): Promise<AccessSnapshot> {
	const files = {
		...kitFiles({
			summary: "sql: 'read'",
			summaryBody: statementBody(statement, options.moved),
			...(options.retitle === undefined ? {} : { retitle: options.retitle }),
		}),
		...options.extra,
	}
	const commit = await memoryCommits(files).open({
		repoUrl: 'github.com/acme/notes',
		commitSha: 'a'.repeat(40),
		wanted: () => true,
		signal: AbortSignal.timeout(10_000),
	})
	return readAccessSnapshot(commit, '', 'notes')
}

const BINDINGS: readonly PlanBinding[] = ['transition', 'after-state']

const statementLines = (from: AccessSnapshot, to: AccessSnapshot): AccessChangeDto[] =>
	classifyAccess(from, to).changes.filter((change) => change.rule === 'application.sql-statement')

function digestIn(snapshot: AccessSnapshot, file: string): string {
	const entry = snapshot.sqlStatements?.find((statement) => statement.file === file)
	if (entry === undefined) throw new Error(`no statement in ${file}`)
	return entry.digest
}

describe('a SQL statement is bound by its file and text, and by the raw SQL, tables and dimensions it may depend on', () => {
	test('each statement is an entry of its own, by file and digest', async () => {
		const [base, planned] = await Promise.all([kit(SCOPED), kit(UNSCOPED)])
		const entries = entriesOf(base, planned, 'plan')
		// A changed statement binds the statement it replaces too.
		expect(entries.map((entry) => entry.subject).sort()).toEqual(
			[`sql-statement:${ENDPOINTS}@${digestIn(planned, ENDPOINTS)}`, `sql-statement:${ENDPOINTS}@${digestIn(base, ENDPOINTS)}`].sort(),
		)
		// A removed statement is bound by the digest it had.
		const withQuery = await kit(SCOPED, { extra: queries('select count(*) from notes') })
		expect(entriesOf(withQuery, base, 'removal').map((entry) => entry.subject)).toEqual([`sql-statement:${QUERIES}@${digestIn(withQuery, QUERIES)}`])
	})

	test('a snapshot change outside the statement keeps it covered: another statement published in between, or the statement moved', async () => {
		const [base, planned] = await Promise.all([kit(SCOPED), kit(UNSCOPED)])
		const entries = entriesOf(base, planned, 'plan')

		// Another statement was published after the plan was made: the environment's snapshot is not the one the plan saw.
		const extra = queries('select count(*) from notes')
		const [baseline, candidate] = await Promise.all([kit(SCOPED, { extra }), kit(UNSCOPED, { extra })])
		expect(snapshotDigest(baseline)).not.toBe(snapshotDigest(base))
		const lines = statementLines(baseline, candidate)
		expect(lines.length).toBe(1)
		const coverage = planCoverage(entries, fragmentSource(baseline), fragmentSource(candidate), 'transition')
		expect(lines.every((line) => coverage.covers(line))).toBe(true)
		expect(coverage.used()).toEqual(['plan-0', 'plan-1'])

		// An action is added on prod in between: no statement depends on it.
		const [withAction, plannedWithAction] = await Promise.all([kit(SCOPED, { extra: NEW_ACTION }), kit(UNSCOPED, { extra: NEW_ACTION })])
		expect(snapshotDigest(withAction)).not.toBe(snapshotDigest(base))
		const [actionLine] = statementLines(withAction, plannedWithAction)
		if (actionLine === undefined) throw new Error('no statement line')
		expect(planCoverage(entries, fragmentSource(withAction), fragmentSource(plannedWithAction), 'transition').covers(actionLine)).toBe(true)

		// The statement stands two lines further down: its words name another line, its file and text are the same.
		const moved = await kit(UNSCOPED, { moved: true })
		const [line] = statementLines(base, moved)
		const [plannedLine] = statementLines(base, planned)
		if (line === undefined || plannedLine === undefined) throw new Error('no statement line')
		expect(line.line).not.toBe(plannedLine.line)
		expect(planCoverage(entries, fragmentSource(base), fragmentSource(moved), 'transition').covers(line)).toBe(true)
	})

	test("a change of the statement, of a site's raw SQL or of a table policy, on either side, is not covered", async () => {
		const [base, planned] = await Promise.all([kit(SCOPED), kit(UNSCOPED)])
		const entries = entriesOf(base, planned, 'plan')
		const uncovered = async (baseline: AccessSnapshot, candidate: AccessSnapshot): Promise<void> => {
			const lines = statementLines(baseline, candidate)
			expect(lines.length).toBe(1)
			for (const binding of BINDINGS) {
				expect(lines.some((line) => planCoverage(entries, fragmentSource(baseline), fragmentSource(candidate), binding).covers(line))).toBe(false)
			}
		}
		// The statement itself changes again.
		await uncovered(base, await kit('select title, id from notes'))
		// Its dependency changes: another site may now write raw SQL, in the candidate, or already in the baseline.
		const writes = "sql: 'write'"
		await uncovered(base, await kit(UNSCOPED, { retitle: writes }))
		await uncovered(await kit(SCOPED, { retitle: writes }), await kit(UNSCOPED, { retitle: writes }))
		// A table policy changed on prod in between: what a `ctx.sql.scope` renders may differ from what the approver read.
		await uncovered(await kit(SCOPED, { extra: AUDIT_POLICY }), await kit(UNSCOPED, { extra: AUDIT_POLICY }))
	})

	test('an approved new statement does not cover a deploy that puts it in place of another one', async () => {
		const count = 'select count(*) from notes'
		const guard = 'select 1 from notes where false'
		const both = (first: string, second: string): Record<string, string> => ({
			[QUERIES]: `export const first = (sql) => sql(First)\`${first}\`\nexport const second = (sql) => sql(Second)\`${second}\`\n`,
		})
		const [base, planned, replaced] = await Promise.all([
			kit(SCOPED, { extra: queries(guard) }),
			kit(SCOPED, { extra: both(guard, count) }),
			kit(SCOPED, { extra: queries(count) }),
		])
		const entries = entriesOf(base, planned, 'plan')
		expect(entries.map((entry) => entry.subject)).toEqual([`sql-statement:${QUERIES}@${digestIn(replaced, QUERIES)}`])
		// The deploy drops the guard for the planned statement: one line, `changes`, which names the guard it replaces.
		const lines = statementLines(base, replaced)
		expect(lines.map((line) => line.statement)).toEqual([{
			file: QUERIES,
			digest: digestIn(replaced, QUERIES),
			change: 'added',
			replaces: digestIn(base, QUERIES),
		}])
		for (const binding of BINDINGS) {
			expect(lines.some((line) => planCoverage(entries, fragmentSource(base), fragmentSource(replaced), binding).covers(line))).toBe(false)
		}
		// The replacement itself, once planned, covers exactly that deploy.
		const [swap] = lines
		if (swap === undefined) throw new Error('no statement line')
		expect(planCoverage(entriesOf(base, replaced, 'swap'), fragmentSource(base), fragmentSource(replaced), 'transition').covers(swap)).toBe(true)
	})

	test('a replaced statement is bound by its own count: copies the plan kept never ride out with an approved replacement', async () => {
		const guard = 'select 1 from notes where false'
		const count = 'select count(*) from notes'
		/** `src/notes/queries.ts` holding these statements, in order. */
		const holding = (...statements: readonly string[]): Promise<AccessSnapshot> =>
			kit(SCOPED, {
				extra: { [QUERIES]: statements.map((statement, index) => `export const q${index} = (sql) => sql(Q${index})\`${statement}\`\n`).join('') },
			})
		const [twoGuards, guardAndTwoCounts, twoCounts, guardAndCount, oneGuard, oneCount] = await Promise.all([
			holding(guard, guard),
			holding(guard, count, count),
			holding(count, count),
			holding(guard, count),
			holding(guard),
			holding(count),
		])
		const uncovered = (entries: CoveringEntry[], from: AccessSnapshot, to: AccessSnapshot): void => {
			const lines = statementLines(from, to)
			expect(lines.length).toBeGreaterThan(0)
			for (const binding of BINDINGS) {
				const coverage = planCoverage(entries, fragmentSource(from), fragmentSource(to), binding)
				expect(lines.every((line) => coverage.covers(line))).toBe(false)
			}
		}
		// Approved: one guard of two replaced, one count new. Deployed from the same baseline: both guards replaced.
		uncovered(entriesOf(twoGuards, guardAndTwoCounts, 'plan'), twoGuards, twoCounts)
		// Approved: one guard of two replaced. Deployed after a guard went: the last guard replaced.
		uncovered(entriesOf(twoGuards, guardAndCount, 'plan'), oneGuard, oneCount)
		// The approved replacement itself is covered under both bindings, and uses the entries of both statements.
		const exact = entriesOf(twoGuards, guardAndCount, 'plan')
		expect(exact.map((entry) => entry.subject).sort()).toEqual(
			[`sql-statement:${QUERIES}@${digestIn(oneCount, QUERIES)}`, `sql-statement:${QUERIES}@${digestIn(oneGuard, QUERIES)}`].sort(),
		)
		for (const binding of BINDINGS) {
			const coverage = planCoverage(exact, fragmentSource(twoGuards), fragmentSource(guardAndCount), binding)
			expect(statementLines(twoGuards, guardAndCount).every((line) => coverage.covers(line))).toBe(true)
			expect(coverage.used()).toEqual(['plan-0', 'plan-1'])
		}
	})

	test("an approved removal of a statement does not hide another plan's replacement of it, whichever was approved first", async () => {
		const guard = 'select 1 from notes where false'
		const count = 'select count(*) from notes'
		const [withGuard, without, withCount] = await Promise.all([
			kit(SCOPED, { extra: queries(guard) }),
			kit(SCOPED),
			kit(SCOPED, { extra: queries(count) }),
		])
		const removal = entriesOf(withGuard, without, 'removal')
		const replacement = entriesOf(withGuard, withCount, 'replacement')
		const lines = statementLines(withGuard, withCount)
		for (const entries of [[...removal, ...replacement], [...replacement, ...removal]]) {
			const coverage = planCoverage(entries, fragmentSource(withGuard), fragmentSource(withCount), 'transition')
			expect(lines.every((line) => coverage.covers(line))).toBe(true)
			expect(coverage.used()).toEqual(['replacement-0', 'replacement-1'])
		}
	})

	test('a SQL-statement line without its statement, as classified before lines carried it, has no subject and is never covered', async () => {
		const [base, planned] = await Promise.all([kit(SCOPED), kit(UNSCOPED)])
		const [line] = statementLines(base, planned)
		if (line === undefined) throw new Error('no statement line')
		const { statement: _, ...older } = line
		expect(subjectKeyOf(line)).not.toBeNull()
		expect(subjectKeyOf(older)).toBeNull()
		expect(planCoverage(entriesOf(base, planned, 'plan'), fragmentSource(base), fragmentSource(planned), 'transition').covers(older)).toBe(false)
	})
})
