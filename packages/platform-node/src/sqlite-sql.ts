// SQLite's lexical rules (tokenize.c), emitting the Postgres lexer's `SqlToken` shape so the same name and statement
// checks read both. Runtime-neutral: a Worker (an application's Durable Object) loads it.

import type { SqlToken } from './migration-sql'

/**
 * What starts a parameter SQLite binds by name or by position (`?`, `:x`, `@x`, `$x`, `#x`), each a `punct` token here.
 * SQLite reads `$x(…)` up to a space or `)` as one parameter, a quote included, so the tokens after one may not be what
 * SQLite reads: a reader of SQLite text refuses it at the first.
 */
export const SQLITE_PARAMETER_STARTS: ReadonlySet<string> = new Set(['?', ':', '@', '$', '#'])

/** SQLite's space (`sqlite3Isspace`), and the UTF-8 byte-order mark, which its tokenizer skips as space anywhere. */
const isSpace = (char: string): boolean => /[ \t\n\r\f\v﻿]/.test(char)
/** Every character from U+0080 up but the byte-order mark is part of a name, as SQLite reads any byte from 0x80. */
const isWordStart = (char: string): boolean => /[A-Za-z_\u0080-﻾＀-￿]/.test(char)
const isWordPart = (char: string): boolean => /[A-Za-z0-9_$\u0080-﻾＀-￿]/.test(char)

/**
 * The tokens of `sql` as SQLite reads it, and the line of the first string, quoted name or block comment that never
 * closes. `'…'` (with `''`) is a string; `"…"`, `` `…` `` (each with its doubled quote) and `[…]` (no escape) are quoted
 * names; `--` runs to a line feed and `/* *\/` does not nest. There is no `E''` string and no dollar quoting, so a `\`
 * or a `$` is no quote: `E'\'; DROP …` is a string, then a `;`.
 */
export function lexSqlite(sql: string): { readonly tokens: SqlToken[]; readonly unterminated: number | undefined } {
	const tokens: SqlToken[] = []
	let unterminated: number | undefined
	let line = 1
	let index = 0
	const skipTo = (end: number): void => {
		for (let at = index; at < end && at < sql.length; at++) if (sql[at] === '\n') line++
		index = Math.min(end, sql.length)
	}
	/** The body of a quote that `close` ends, `close` doubled standing for itself; `doubles` false for `[…]`. */
	const quoted = (close: string, doubles: boolean): { readonly text: string; readonly line: number } => {
		const startLine = line
		let at = index + 1
		let text = ''
		while (at < sql.length) {
			if (doubles && sql[at] === close && sql[at + 1] === close) {
				text += close
				at += 2
			} else if (sql[at] === close) break
			else text += sql[at++] ?? ''
		}
		if (at >= sql.length) unterminated ??= startLine
		skipTo(at + 1)
		return { text, line: startLine }
	}
	while (index < sql.length) {
		const char = sql[index] ?? ''
		const next = sql[index + 1] ?? ''
		if (char === '\n') {
			line++
			index++
		} else if (isSpace(char)) {
			index++
		} else if (char === '-' && next === '-') {
			// SQLite ends a comment at a line feed only: a carriage return does not end it.
			const end = sql.indexOf('\n', index + 2)
			skipTo(end === -1 ? sql.length : end)
		} else if (char === '/' && next === '*' && index + 2 < sql.length) {
			const end = sql.indexOf('*/', index + 2)
			if (end === -1) unterminated ??= line
			skipTo(end === -1 ? sql.length : end + 2)
		} else if (char === "'") {
			const body = quoted("'", true)
			tokens.push({ kind: 'string', text: body.text, line: body.line })
		} else if (char === '"' || char === '`') {
			const body = quoted(char, true)
			tokens.push({ kind: 'quoted', text: body.text, line: body.line })
		} else if (char === '[') {
			const body = quoted(']', false)
			tokens.push({ kind: 'quoted', text: body.text, line: body.line })
		} else if (isWordStart(char)) {
			let at = index + 1
			while (at < sql.length && isWordPart(sql[at] ?? '')) at++
			tokens.push({ kind: 'word', text: sql.slice(index, at), line })
			index = at
		} else {
			tokens.push({ kind: 'punct', char, line })
			index++
		}
	}
	return { tokens, unterminated }
}

/** The characters SQLite's tokenizer skips between tokens; U+FEFF is part of a name. */
const TOKENIZER_SPACE: ReadonlySet<string> = new Set([' ', '\t', '\n', '\r', '\f'])

/**
 * `sql` with every comment and run of space between tokens written as one space, and none at either end; strings and
 * quoted names stay byte for byte. Two texts with the same layout-free form are the same statement to SQLite, which
 * keeps a schema object's text as the runtime handed it over: workerd keeps a migration's comments, Lopata writes each
 * as a space. That holds for text without parameters, which no schema object holds. Space is what SQLite's tokenizer
 * skips. A text holding U+0000, where SQLite stops reading, or `\v`, which SQLite skips only after another space, stays whole.
 */
export function layoutFreeSqlite(sql: string): string {
	if (sql.includes('\0') || sql.includes('\v')) return sql
	let text = ''
	let spaced = false
	let index = 0
	const emit = (part: string): void => {
		if (spaced && text.length > 0) text += ' '
		spaced = false
		text += part
	}
	while (index < sql.length) {
		const char = sql[index] ?? ''
		const next = sql[index + 1] ?? ''
		if (TOKENIZER_SPACE.has(char)) {
			spaced = true
			index++
		} else if (char === '-' && next === '-') {
			const end = sql.indexOf('\n', index + 2)
			spaced = true
			index = end === -1 ? sql.length : end + 1
		} else if (char === '/' && next === '*' && index + 2 < sql.length) {
			const end = sql.indexOf('*/', index + 2)
			spaced = true
			index = end === -1 ? sql.length : end + 2
		} else if (char === "'" || char === '"' || char === '`' || char === '[') {
			const close = char === '[' ? ']' : char
			let at = index + 1
			while (at < sql.length) {
				if (sql[at] === close && close !== ']' && sql[at + 1] === close) at += 2
				else if (sql[at] === close) break
				else at++
			}
			emit(sql.slice(index, Math.min(at + 1, sql.length)))
			index = at + 1
		} else {
			emit(char)
			index++
		}
	}
	return text
}
