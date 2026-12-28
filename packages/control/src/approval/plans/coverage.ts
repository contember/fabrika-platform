// What an approved plan entry binds to and what it covers (ADR-0050 §5). An entry is one subject of the access snapshot
// (`role:sales`, `endpoint:notes.create`, `migration:0042_add_index.sql`, one SQL statement): the SHA-256 of the subject's
// fragment in the baseline the approver saw and in the candidate, and the digests of the lines the approver read for it. A
// later deploy's line is covered only when its own digest is among them and the subject's content leads from the deploy's
// baseline to its candidate through approved entries, so nothing the approver did not read rides in on an entry.

import { canonicalizeArtifact, canonicalJson, type ContractArtifact, sha256Hex } from '@fabrika/auth-core'
import type { AccessChangeDto, ApprovalPlan, ChangeStatementDto, ChangeSubjectDto, PlanBinding } from '@fabrika/control-contract'
import { z } from 'zod'
import type { ApprovalPlanEntryRow } from '../../db'
import { type AccessSnapshot, compareText, snapshotDigest } from '../snapshot'

const digestOf = (value: unknown): string => `sha256:${sha256Hex(canonicalJson(value ?? null))}`

const SQL_STATEMENT_RULE = 'application.sql-statement'

/**
 * A line's identity: every field the approver read, so a line that says anything else is another line. A SQL statement
 * is matched by file and text, never by line (as `diff.ts` matches it), so its words, which name its line, are left out;
 * its `statement` holds its file, digest, direction and the statement a changed one replaces.
 */
export function lineDigest(change: AccessChangeDto): string {
	if (change.statement === undefined) return digestOf(change)
	const { line: _, inRow: __, ...identity } = change
	return digestOf(identity)
}

/** The entry subject of one SQL statement: its file and the SHA-256 of its text, which is 64 hex digits at the end. */
function statementKey(statement: Pick<ChangeStatementDto, 'file' | 'digest'>): string {
	return `sql-statement:${statement.file}@${statement.digest}`
}

/**
 * The subject a line is about, as `<kind>:<name>`, or `sql-statement:<file>@<digest>` for a SQL statement; null for a
 * line classified before lines carried one, and for a SQL-statement line classified before it carried its statement.
 */
export function subjectKeyOf(change: Pick<AccessChangeDto, 'rule' | 'subject' | 'statement'>): string | null {
	if (change.rule === undefined || change.subject === undefined) return null
	if (change.rule === SQL_STATEMENT_RULE) return change.statement === undefined ? null : statementKey(change.statement)
	return `${change.subject.kind}:${change.subject.name}`
}

/**
 * The SHA-256 of what one SQL statement's line depends on in `snapshot`: how many times the file holds the statement's
 * text, the raw SQL every site declares (`declared[site].sql`), and the tables and dimensions. Nothing ties a statement
 * to a site or a table: the declared reach decides whether `ctx.sql` runs it, from which callers and whether it may
 * write, and the tables' policies and the dimensions' containment decide what a `ctx.sql.scope` in it renders. So a
 * change of any of them binds every statement again. Any other change (another statement, the statement's line, a role,
 * an endpoint, a migration, which is an entry of its own) leaves the fragment as it was.
 */
export function statementFragmentHash(
	snapshot: AccessSnapshot,
	statement: Pick<ChangeStatementDto, 'file' | 'digest'>,
	contract: ContractArtifact | null,
): string {
	const held = (snapshot.sqlStatements ?? []).filter((entry) => entry.file === statement.file && entry.digest === statement.digest)
	const sql = Object.entries(contract?.declared ?? {})
		.flatMap(([site, reach]) => (reach.sql === null ? [] : [{ site, sql: reach.sql }]))
		.sort((a, b) => compareText(a.site, b.site))
	return digestOf({ count: held.length, sql, tables: contract?.tables ?? null, dimensions: contract?.dimensions ?? null })
}

/**
 * The SHA-256 of what a subject's lines are computed from in `snapshot`: the subject's own entry of the contract, and for
 * a migration file its checksum with what the classifier read from it and the table access entries that name a view it
 * declares, whose SQL then decides access (ADR-0076). Any other `application` line reads the whole snapshot (the
 * staged kit, the directory), so its fragment is the snapshot's digest: such a line is covered only when nothing else
 * changed either. A SQL statement's line has a fragment of its own (`statementFragmentHash`).
 */
export function subjectFragmentHash(snapshot: AccessSnapshot, subject: ChangeSubjectDto, contract: ContractArtifact | null): string {
	const name = subject.name
	switch (subject.kind) {
		case 'migration': {
			const ofFile = <T extends { readonly file: string }>(entries: readonly T[] | undefined) => (entries ?? []).filter((entry) => entry.file === name)
			const databaseCode = ofFile(snapshot.databaseCode)
			const views = new Set(databaseCode.flatMap((code) => (code.kind === 'view' ? [code.object] : [])))
			return digestOf({
				checksum: snapshot.migrations.find((migration) => migration.name === name)?.checksum ?? null,
				databaseCode,
				dataLoss: ofFile(snapshot.dataLoss),
				fileAdoptions: ofFile(snapshot.fileAdoptions),
				access: Object.entries(contract?.tables ?? {}).flatMap(([table, policy]) =>
					Object.entries(policy.access ?? {}).flatMap(([relation, access]) => (views.has(access.view) ? [{ table, relation, access }] : []))
				),
			})
		}
		case 'application':
			return snapshotDigest(snapshot)
	}
	if (contract === null) return digestOf(null)
	switch (subject.kind) {
		case 'endpoint': {
			const rows = contract.endpoints.filter((row) => row.id === name)
			const mounts = rows.flatMap((row) => (row.source.kind === 'mount' ? [row.source.name] : []))
			const tool = contract.mcpTools?.[name]
			return digestOf({
				rows,
				procedure: contract.procedures?.[name] ?? null,
				declared: contract.declared?.[name] ?? null,
				mounts: mounts.map((mount) => contract.mounts[mount] ?? null),
				// Present only on a tool, so the fragment of every other endpoint stays what it was.
				...(tool === undefined ? {} : { tool }),
			})
		}
		case 'job': {
			const job = contract.jobs[name] ?? null
			const relationOnly = (job?.actions ?? []).filter((action) => contract.relationActions?.includes(action))
			// Present only when the job holds one, so the fragment of every other job stays what it was.
			return digestOf({ job, declared: contract.declared?.[`job:${name}`] ?? null, ...(relationOnly.length === 0 ? {} : { relationOnly }) })
		}
		case 'role':
			return digestOf(contract.roles[name])
		case 'table':
			return digestOf(contract.tables[name])
		case 'dimension':
			return digestOf(contract.dimensions[name])
		case 'action':
			return digestOf(actionFragment(contract, name))
		case 'mount':
			return digestOf(contract.mounts[name])
		case 'file-collection':
			return digestOf(contract.files[name])
		case 'file-kind':
			return digestOf(contract.fileKinds?.[name])
		case 'export':
			return digestOf(contract.exports[name])
		case 'import':
			return digestOf(contract.imports[name])
		case 'token':
			return digestOf(contract.tokens?.[name])
		case 'csp':
			return digestOf(Object.entries(contract.csp).find(([directive]) => directive === name)?.[1])
		case 'service':
			return digestOf(contract.services?.[name])
	}
}

/** A snapshot read for fragments: its contract canonicalized once, as the classifier compares it. */
export interface FragmentSource {
	readonly snapshot: AccessSnapshot
	readonly contract: ContractArtifact | null
}

/** An action as its text alone, and beside its marks when it has any: every other action's fragment stays what it was. */
function actionFragment(contract: ContractArtifact, name: string): unknown {
	const held = contract.relationActions?.includes(name) === true ? { held: 'relation' } : {}
	const consent = contract.consentActions?.includes(name) === true ? { consent: 'explicit' } : {}
	const marks = { ...held, ...consent }
	return Object.keys(marks).length === 0 ? contract.actions[name] : { text: contract.actions[name], ...marks }
}

export function fragmentSource(snapshot: AccessSnapshot): FragmentSource {
	return { snapshot, contract: snapshot.contract === null ? null : canonicalizeArtifact(snapshot.contract) }
}

/** One subject a line binds: its entry's key and the fragment of what the line depends on there. */
interface LineSubject {
	readonly key: string
	fragment(source: FragmentSource): string
}

/**
 * The subjects a line binds. A line binds its own subject. A changed SQL statement's line also binds the statement it
 * replaces: the diff shows that removal only through this line, so the plan must have approved the replaced
 * statement's count as well, or an approved addition would let a removal of a copy the plan kept ride in. Null for a
 * line that has no subject.
 */
function lineSubjects(change: AccessChangeDto): readonly LineSubject[] | null {
	const key = subjectKeyOf(change)
	const subject = change.subject
	if (key === null || subject === undefined) return null
	const statement = change.rule === SQL_STATEMENT_RULE ? change.statement : undefined
	if (statement === undefined) return [{ key, fragment: (source) => subjectFragmentHash(source.snapshot, subject, source.contract) }]
	const ofStatement = (digest: string): LineSubject => ({
		key: statementKey({ file: statement.file, digest }),
		fragment: (source) => statementFragmentHash(source.snapshot, { file: statement.file, digest }, source.contract),
	})
	return statement.replaces === undefined ? [ofStatement(statement.digest)] : [ofStatement(statement.digest), ofStatement(statement.replaces)]
}

/** One entry a plan records per subject of its change. */
export interface PlannedEntry {
	readonly subject: string
	readonly beforeHash: string
	readonly afterHash: string
	readonly lines: readonly string[]
}

/**
 * The entries of a change: one per subject its lines name, with the digests of all of that subject's lines. A subject
 * whose fragment is the same on both sides has a line that depends on something its fragment does not hold, so no entry
 * could bind the change it shows: it gets none, and its lines wait for a person at the deploy.
 */
export function plannedEntries(baseline: FragmentSource, candidate: FragmentSource, changes: readonly AccessChangeDto[]): PlannedEntry[] {
	const bySubject = new Map<string, { subject: LineSubject; lines: string[] }>()
	for (const change of changes) {
		for (const subject of lineSubjects(change) ?? []) {
			const held = bySubject.get(subject.key) ?? { subject, lines: [] }
			held.lines.push(lineDigest(change))
			bySubject.set(subject.key, held)
		}
	}
	return [...bySubject.entries()].flatMap(([subject, held]) => {
		const beforeHash = held.subject.fragment(baseline)
		const afterHash = held.subject.fragment(candidate)
		return beforeHash === afterHash ? [] : [{ subject, beforeHash, afterHash, lines: [...new Set(held.lines)].sort() }]
	})
}

export type LineHold = 'held' | 'superseded' | 'free'

/** The entry subjects a line binds: its own, and for a changed SQL statement the replaced one's too. */
export function lineSubjectKeys(change: AccessChangeDto): readonly string[] {
	return (lineSubjects(change) ?? []).map((subject) => subject.key)
}

/**
 * Whether an entry of the plan holds a line: an entry of the line's own subject that holds its digest. A line an entry
 * holds by digest under another subject was planned under a binding Control no longer reads (a SQL statement planned
 * before each had an entry of its own): it is `superseded`, and no entry covers it.
 */
export function heldLine(entries: readonly CoveringEntry[], change: AccessChangeDto): LineHold {
	const digest = lineDigest(change)
	const subjects = lineSubjects(change) ?? []
	const holds = (key: string) => entries.some((entry) => entry.subject === key && entry.lines.has(digest))
	if (subjects.length > 0 && subjects.every((subject) => holds(subject.key))) return 'held'
	return entries.some((entry) => entry.lines.has(digest)) ? 'superseded' : 'free'
}

/** An active entry as coverage reads it. */
export interface CoveringEntry {
	readonly id: string
	readonly subject: string
	readonly beforeHash: string
	readonly afterHash: string
	readonly lines: ReadonlySet<string>
}

const storedLines = z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/))

/** A stored entry as coverage reads it; its lines parsed once, here. */
export function coveringEntry(row: ApprovalPlanEntryRow): CoveringEntry {
	return {
		id: row.id,
		subject: row.subject,
		beforeHash: row.before_hash,
		afterHash: row.after_hash,
		lines: new Set(storedLines.parse(JSON.parse(row.lines_json))),
	}
}

/** The approved entries that cover a deploy's lines, and the ones that coverage used, which its publication consumes. */
export interface PlanCoverage extends ApprovalPlan<AccessChangeDto> {
	/** The entries a covered line went through, by id. */
	used(): readonly string[]
}

/**
 * Coverage of one deploy (baseline → candidate) by the environment's active entries. Under `transition` a line is
 * covered by a chain of entries of its subject whose before and after hashes lead from the baseline's fragment to the
 * candidate's, the line among the lines of some entry in it; under `after-state` by one entry whose after hash is the
 * candidate's fragment and which holds the line. A line with no subject is never covered.
 */
export function planCoverage(
	entries: readonly CoveringEntry[],
	baseline: FragmentSource,
	candidate: FragmentSource,
	binding: PlanBinding,
): PlanCoverage {
	const used = new Set<string>()
	const bySubject = new Map<string, CoveringEntry[]>()
	for (const entry of entries) bySubject.set(entry.subject, [...bySubject.get(entry.subject) ?? [], entry])
	const chains = new Map<string, readonly CoveringEntry[] | null>()
	/** The entries of one subject that cover a line of `digest` from the baseline's fragment to the candidate's. */
	const pathOf = (subject: LineSubject, digest: string): readonly CoveringEntry[] | null => {
		const held = bySubject.get(subject.key) ?? []
		const after = subject.fragment(candidate)
		if (binding === 'after-state') {
			const entry = held.find((candidateEntry) => candidateEntry.afterHash === after && candidateEntry.lines.has(digest))
			return entry === undefined ? null : [entry]
		}
		const cacheKey = `${subject.key}\n${digest}`
		const cached = chains.get(cacheKey)
		const path = cached !== undefined ? cached : chain(held, subject.fragment(baseline), after, digest)
		chains.set(cacheKey, path)
		return path
	}
	return {
		covers(line) {
			const subjects = lineSubjects(line)
			if (subjects === null) return false
			const digest = lineDigest(line)
			const paths: CoveringEntry[] = []
			for (const subject of subjects) {
				const path = pathOf(subject, digest)
				if (path === null) return false
				paths.push(...path)
			}
			for (const entry of paths) used.add(entry.id)
			return true
		},
		used: () => [...used].sort(),
	}
}

/**
 * The shortest chain of entries from `before` to `after`, each entry's before hash the previous one's after hash, that
 * passes no hash twice and holds `digest` in some entry: a chain that does not hold the line never covers it, so a
 * shorter one beside it must not hide one that does.
 */
function chain(entries: readonly CoveringEntry[], before: string, after: string, digest: string): readonly CoveringEntry[] | null {
	if (before === after) return null
	const stateOf = (hash: string, held: boolean): string => `${held ? 'held' : 'open'}:${hash}`
	const reached = new Map<string, readonly CoveringEntry[]>([[stateOf(before, false), []]])
	let frontier = [{ hash: before, held: false }]
	while (frontier.length > 0) {
		const next: { hash: string; held: boolean }[] = []
		for (const at of frontier) {
			const path = reached.get(stateOf(at.hash, at.held)) ?? []
			for (const entry of entries) {
				if (entry.beforeHash !== at.hash || entry.afterHash === before || path.some((step) => step.afterHash === entry.afterHash)) continue
				const held = at.held || entry.lines.has(digest)
				const state = stateOf(entry.afterHash, held)
				if (reached.has(state)) continue
				const extended = [...path, entry]
				if (entry.afterHash === after && held) return extended
				reached.set(state, extended)
				next.push({ hash: entry.afterHash, held })
			}
		}
		frontier = next
	}
	return null
}
