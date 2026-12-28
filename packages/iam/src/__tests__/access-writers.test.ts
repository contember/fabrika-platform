// Every write that can end a person's access records it (ADR-0111). `accessChange` is the one writer of
// `app_access_changes`, and nothing in the schema can demand it, so this reads the source: a function that deletes from
// `grants`, `roles` or `principals`, updates a column of theirs that decides who has access, or declares a role, which
// gives access back to the grants that still name it, calls it too. What the
// record says, and that it runs before the write it describes, is `member-changes.test.ts`'s.

import { Glob } from 'bun'
import { describe, expect, test } from 'bun:test'
import ts from 'typescript-platform'

const SOURCE = new URL('../', import.meta.url).pathname

/** The columns an update may write without ending or returning anybody's access, and why. */
const HARMLESS: Record<string, Record<string, string>> = {
	grants: {
		granted_by: 'who gave the grant, not whether it holds',
		permissions: 'a grant that loses an action and keeps another; one left with none is deleted',
	},
	roles: {
		name: 'display text',
		description: 'display text',
		permissions: 'what the role grants; its holders still hold it',
		origin: 'who manages the role',
	},
	principals: {
		email: 'the mailbox; the person stays',
		label: 'display text',
		locale: 'a preference',
		external_id: 'the subject a first login claims',
		activated_at: 'a first login; what the person holds, an invited one held before',
		grant_revision: 'moved by the statement that locks the principal before a removal',
		email_sign_in_at: 'a way to sign in, not what the person holds',
		sign_in_revision: 'ends a sign-in that waits for its second factor',
		affiliation: 'only from external to internal, which ends nothing',
	},
}

interface Unrecorded {
	readonly where: string
	readonly what: string
}

/** The SQL text of a string or template literal; an interpolation reads as `?`. */
function literalText(node: ts.Node): string | null {
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
	if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => `?${span.literal.text}`).join('')
	return null
}

/** The columns a SET list assigns; a comma inside a call does not end one. */
function assigned(list: string): string[] {
	const parts: string[] = ['']
	let depth = 0
	for (const char of list) {
		if (char === '(') depth += 1
		if (char === ')') depth -= 1
		if (char === ',' && depth === 0) parts.push('')
		else parts[parts.length - 1] += char
	}
	return parts.map((part) => (part.split('=')[0] ?? '').trim())
}

/** What `sql` does to a person's access: the removal or the deciding columns it writes, or nothing. */
function accessWrites(sql: string): string[] {
	const writes: string[] = []
	for (const [, table] of sql.matchAll(/\bDELETE\s+FROM\s+(grants|roles|principals)\b/gi)) writes.push(`DELETE FROM ${table}`)
	if (/\bINSERT\s+INTO\s+roles\b/i.test(sql)) writes.push('INSERT INTO roles')
	const updates = [
		...sql.matchAll(/\bUPDATE\s+(grants|roles|principals)\s+SET\b([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|$)/gi),
		...sql.matchAll(/\bINSERT\s+INTO\s+(grants|roles|principals)\b[\s\S]*?\bDO\s+UPDATE\s+SET\b([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|$)/gi),
	]
	for (const [, table = '', list = ''] of updates) {
		for (const column of assigned(list)) {
			if (!Object.hasOwn(HARMLESS[table.toLowerCase()] ?? {}, column)) writes.push(`UPDATE ${table} SET ${column}`)
		}
	}
	return writes
}

function isFunction(node: ts.Node): boolean {
	return ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isArrowFunction(node)
		|| ts.isFunctionExpression(node) || ts.isAccessor(node)
}

/** Whether `node` holds a call of `name`, bare or on `this`. */
function calls(node: ts.Node, name: string): boolean {
	if (ts.isCallExpression(node)) {
		const { expression } = node
		if (ts.isIdentifier(expression) && expression.text === name) return true
		if (ts.isPropertyAccessExpression(expression) && expression.expression.kind === ts.SyntaxKind.ThisKeyword && expression.name.text === name) {
			return true
		}
	}
	return ts.forEachChild(node, (child) => calls(child, name) || undefined) ?? false
}

const records = (node: ts.Node): boolean => calls(node, 'accessChange') || calls(node, '#accessChange')

/** The outermost functions of a file: its methods and its top-level functions. */
function functionsOf(node: ts.Node): ts.Node[] {
	if (isFunction(node)) return [node]
	const found: ts.Node[] = []
	ts.forEachChild(node, (child) => {
		found.push(...functionsOf(child))
	})
	return found
}

/** A private method that only composes the write for its class: then each method calling it records instead. */
function callersRecord(file: ts.SourceFile, node: ts.Node): boolean {
	if (!ts.isMethodDeclaration(node)) return false
	const isPrivate = ts.isPrivateIdentifier(node.name) || node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword) === true
	if (!isPrivate) return false
	const name = node.name.getText(file)
	const callers = functionsOf(file).filter((candidate) => candidate !== node && calls(candidate, name))
	return callers.length > 0 && callers.every(records)
}

/** Every write of one file that has no `accessChange` in the outermost function it is in, nor in that function's callers. */
function scan(path: string, source: string): { writes: number; unrecorded: Unrecorded[] } {
	const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
	const unrecorded: Unrecorded[] = []
	let writes = 0
	const visit = (node: ts.Node, enclosing: ts.Node | null): void => {
		const sql = literalText(node)
		if (sql !== null) {
			for (const what of accessWrites(sql)) {
				writes += 1
				if (enclosing === null || !(records(enclosing) || callersRecord(file, enclosing))) {
					unrecorded.push({ where: `${path}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, what })
				}
			}
		}
		ts.forEachChild(node, (child) => visit(child, enclosing ?? (isFunction(node) ? node : null)))
	}
	visit(file, null)
	return { writes, unrecorded }
}

describe('a write that ends or returns access records it', () => {
	test('every one in the source of IAM calls accessChange in the same function', async () => {
		const unrecorded: Unrecorded[] = []
		let writes = 0
		for await (const path of new Glob('**/*.ts').scan({ cwd: SOURCE })) {
			if (path.includes('__tests__')) continue
			const found = scan(path, await Bun.file(`${SOURCE}${path}`).text())
			writes += found.writes
			unrecorded.push(...found.unrecorded)
		}
		expect(unrecorded).toEqual([])
		// The scan sees the writes there are: a rewrite of the queries it can no longer read fails here, not silently.
		expect(writes).toBeGreaterThanOrEqual(15)
	})

	test('the only writer of the record is accessChange', async () => {
		const writers: string[] = []
		for await (const path of new Glob('**/*.ts').scan({ cwd: SOURCE })) {
			if (!path.includes('__tests__') && /INTO\s+app_access_changes/i.test(await Bun.file(`${SOURCE}${path}`).text())) writers.push(path)
		}
		expect(writers).toEqual(['repositories/access-changes.ts'])
	})

	test.each([
		['a delete of a grant', 'class R { drop() { return this.db.prepare(`DELETE FROM grants WHERE id = ?`) } }', ['DELETE FROM grants']],
		['a delete of a principal', "const drop = () => db.prepare('DELETE FROM principals WHERE id = ?')", ['DELETE FROM principals']],
		['a disabling', "function off() { run('UPDATE principals SET label = ?, disabled_at = ? WHERE id = ?') }", ['UPDATE principals SET disabled_at']],
		['an expiry', 'function end() { run(`UPDATE grants SET expires_at = ${now} WHERE id = ?`) }', ['UPDATE grants SET expires_at']],
		['a role taken out of its dimension', "function move() { run('UPDATE roles SET member_scope = ? WHERE app = ?') }", [
			'UPDATE roles SET member_scope',
		]],
		[
			'a private composer one of whose callers does not record',
			'class R { a() { this.b(); accessChange() } c() { this.b() } private b() { return `DELETE FROM grants` } }',
			['DELETE FROM grants'],
		],
		['a public composer', 'class R { a() { this.b(); accessChange() } b() { return `DELETE FROM grants` } }', ['DELETE FROM grants']],
		['a role declared', "function add() { run('INSERT INTO roles (app, role_key) VALUES (?, ?)') }", ['INSERT INTO roles']],
		['a write outside any function', "export const SQL = 'DELETE FROM roles'", ['DELETE FROM roles']],
	])('%s without it is found', (_name, source, expected) => {
		expect(scan('x.ts', source).unrecorded.map((write) => write.what)).toEqual(expected)
	})

	test('one with it beside or in every caller, and an update of display text, are not', () => {
		expect(scan('x.ts', 'function end() { run(accessChange({ grants })); run(`DELETE FROM grants WHERE id = ?`) }')).toEqual({
			writes: 1,
			unrecorded: [],
		})
		expect(scan('x.ts', 'class R { a() { this.b(); accessChange() } private b() { return `DELETE FROM grants` } }').unrecorded).toEqual([])
		expect(scan('x.ts', "function name() { run('UPDATE principals SET label = COALESCE(?, label), locale = ? WHERE id = ?') }").unrecorded).toEqual([])
	})
})
