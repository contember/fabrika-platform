import { describe, expect, test } from 'bun:test'
import { layoutFreeSqlite, lexSqlite, statementsOf } from '../sql'

const kinds = (sql: string) =>
	lexSqlite(sql).tokens.map((token) => (token.kind === 'punct' ? token.char : `${token.kind}:${token.kind === 'dollar' ? token.body : token.text}`))

describe("SQLite's lexical rules", () => {
	test('strings double their quote; names are "…", `…` (each doubled) and […] (no escape)', () => {
		expect(kinds(`select 'it''s', "a""b", \`c\`\`d\`, [e"f]`)).toEqual([
			'word:select',
			"string:it's",
			',',
			'quoted:a"b',
			',',
			'quoted:c`d',
			',',
			'quoted:e"f',
		])
	})

	test('no E string and no dollar quoting: a backslash ends nothing and a $ is a character of its own', () => {
		expect(kinds(`select E'\\'; x`)).toEqual(['word:select', 'word:E', 'string:\\', ';', 'word:x'])
		expect(kinds('select $$ x $$')).toEqual(['word:select', '$', '$', 'word:x', '$', '$'])
		expect(kinds('select a$b')).toEqual(['word:select', 'word:a$b'])
	})

	test('a block comment does not nest, a line comment ends at a line feed only, and a byte-order mark is space', () => {
		expect(statementsOf(lexSqlite('select 1 /* /* */ ; select 2 */').tokens)).toHaveLength(2)
		expect(statementsOf(lexSqlite('select 1 -- x\r; select 2').tokens)).toHaveLength(1)
		expect(statementsOf(lexSqlite('select 1 -- x\n; select 2').tokens)).toHaveLength(2)
		expect(kinds('select ﻿fabrika_x')).toEqual(['word:select', 'word:fabrika_x'])
	})

	test('reports the line of what never closes', () => {
		expect(lexSqlite("select 1\n'open").unterminated).toBe(2)
		expect(lexSqlite('select [open').unterminated).toBe(1)
		expect(lexSqlite('select 1 /* open').unterminated).toBe(1)
		expect(lexSqlite('select `a`').unterminated).toBeUndefined()
	})
})

describe('the layout-free form of SQLite text', () => {
	test('writes every comment and run of space as one space, and none at either end', () => {
		expect(layoutFreeSqlite('  CREATE TABLE t (\n\t-- why\n\ta TEXT, /* b */ b\tINT\r\n)  ')).toBe('CREATE TABLE t ( a TEXT, b INT )')
		expect(layoutFreeSqlite('CREATE TABLE t (\n\t \ta TEXT, b INT )')).toBe(layoutFreeSqlite('CREATE TABLE t (\n\t-- why\n\ta TEXT, /* x */ b INT\n)'))
		expect(layoutFreeSqlite('SELECT 1 -- to the end')).toBe('SELECT 1')
	})

	test('keeps strings and quoted names byte for byte, a comment marker inside them included', () => {
		expect(layoutFreeSqlite(`SELECT 'a  -- b', "c  /* d */", \`e  f\`, [g  h], 'it''s  x'`)).toBe(
			`SELECT 'a  -- b', "c  /* d */", \`e  f\`, [g  h], 'it''s  x'`,
		)
	})

	test('keeps whether two tokens meet: a comment or a space between them is one space, none stays none', () => {
		expect(layoutFreeSqlite('SELECT 1e5')).not.toBe(layoutFreeSqlite('SELECT 1 e5'))
		expect(layoutFreeSqlite('SELECT 1/**/e5')).toBe(layoutFreeSqlite('SELECT 1 e5'))
		expect(layoutFreeSqlite('a<=b')).not.toBe(layoutFreeSqlite('a< =b'))
	})

	test('treats as space only what SQLite skips, and keeps what ends or changes the parse', () => {
		expect(layoutFreeSqlite('WHEN NEW.a IS NOT\uFEFFNULL')).not.toBe(layoutFreeSqlite('WHEN NEW.a IS NOT NULL'))
		expect(layoutFreeSqlite('AFTER\vINSERT')).not.toBe(layoutFreeSqlite('AFTER INSERT'))
		expect(layoutFreeSqlite('AFTER/**/\vINSERT')).not.toBe(layoutFreeSqlite('AFTER \vINSERT'))
		expect(layoutFreeSqlite('SELECT 2 /*')).not.toBe(layoutFreeSqlite('SELECT 2'))
		expect(layoutFreeSqlite('SELECT 2 /* a\0b */')).not.toBe(layoutFreeSqlite('SELECT 2'))
	})
})
