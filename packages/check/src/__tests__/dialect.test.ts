// The dialect an application's data layer runs on, read from its `fabrika.config.ts`: SQLite on Cloudflare (ADR-0065),
// Postgres otherwise.

import { describe, expect, test } from 'bun:test'
import { applicationDialect, type ApplicationTarget, applicationTarget } from '../dialect'

const dialectOf = (config: string | undefined): string => applicationDialect(new Map(config === undefined ? [] : [['fabrika.config.ts', config]]))

describe('applicationDialect', () => {
	test("SQLite for a default export of @fabrika/provider-cloudflare's defineApp, under any local name", () => {
		expect(dialectOf("import { defineApp } from '@fabrika/provider-cloudflare'\nexport default defineApp({ id: 'notes' })\n")).toBe('sqlite')
		expect(dialectOf("import { defineApp as app } from '@fabrika/provider-cloudflare'\nexport default app({ id: 'notes' }) satisfies object\n")).toBe(
			'sqlite',
		)
	})

	test('Postgres for a Zerops config, no config, a config that does not parse, and a call of another defineApp', () => {
		expect(dialectOf("import { defineApp } from '@fabrika/provider-zerops'\nexport default defineApp({ id: 'notes' })\n")).toBe('postgres')
		expect(dialectOf(undefined)).toBe('postgres')
		expect(dialectOf('export default {')).toBe('postgres')
		expect(dialectOf("import { defineApp } from './local'\nexport default defineApp({ id: 'notes' })\n")).toBe('postgres')
		expect(dialectOf("import { Worker } from '@fabrika/provider-cloudflare'\nexport default new Worker({})\n")).toBe('postgres')
	})
})

const targetOf = (config: string): ApplicationTarget => applicationTarget(new Map([['fabrika.config.ts', config]]))
const CF = "import { defineApp } from '@fabrika/provider-cloudflare'\n"
const POSTGRES = "database: { kind: 'postgres', provisioningSecret: 'APP_DATABASE_URL' }"

describe('applicationTarget', () => {
	test('a Cloudflare config without database is SQLite; with the Postgres choice, Postgres naming its secret', () => {
		expect(targetOf(`${CF}export default defineApp({ id: 'notes' })\n`)).toEqual({ cloudflare: true, dialect: 'sqlite' })
		expect(targetOf(`${CF}export default defineApp({ id: 'notes', ${POSTGRES} })\n`)).toEqual({
			cloudflare: true,
			dialect: 'postgres',
			provisioningSecret: 'APP_DATABASE_URL',
		})
	})

	test('follows const bindings, namespace imports and spreads of object literals; the last database wins', () => {
		const viaConsts = `${CF}const SECRET = 'APP_DATABASE_URL'\nconst database = { kind: 'postgres' as const, provisioningSecret: SECRET }\n`
			+ "const base = { id: 'notes', database }\nconst config = defineApp({ ...base })\nexport default config\n"
		expect(targetOf(viaConsts)).toEqual({ cloudflare: true, dialect: 'postgres', provisioningSecret: 'APP_DATABASE_URL' })
		const namespace = `import * as cloudflare from '@fabrika/provider-cloudflare'\nexport default cloudflare.defineApp({ id: 'notes', ${POSTGRES} })\n`
		expect(targetOf(namespace).dialect).toBe('postgres')
		// A later spread that names no database leaves the earlier one; a later one replaces it.
		const later = `${CF}const sqlite = { id: 'notes' }\nexport default defineApp({ ${POSTGRES}, ...sqlite })\n`
		expect(targetOf(later).dialect).toBe('postgres')
	})

	test('a database the read sees but cannot read is unreadable, and reads as SQLite', () => {
		const forms = [
			`${CF}export default defineApp({ id: 'notes', database: makeDatabase() })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'mysql', provisioningSecret: 'X' } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { provisioningSecret: 'X' } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres' } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: process.env.X } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'db-url' } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'FABRIKA_DB' } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'N${'A'.repeat(128)}' } })\n`,
			`${CF}const extra = {}\nexport default defineApp({ id: 'notes', database: { ...extra, kind: 'postgres', provisioningSecret: 'X' } })\n`,
			// The deploy's `configDatabase` takes exactly `kind` and `provisioningSecret`.
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'X', pool: 5 } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'X', 'url': 'Y' } })\n`,
			`${CF}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'X', 1: 'Y' } })\n`,
		]
		for (const form of forms) {
			const target = targetOf(form)
			expect(target.dialect).toBe('sqlite')
			expect(target.unreadable).toContain("database: { kind: 'postgres', provisioningSecret: '<SECRET>' }")
		}
	})

	test('an argument the read cannot follow is unsettled, not refused, and reads as SQLite', () => {
		expect(targetOf(`${CF}export default defineApp(load())\n`)).toEqual({
			cloudflare: true,
			dialect: 'sqlite',
			unsettled: 'its argument is no object literal the read can follow',
		})
		expect(targetOf(`${CF}export default defineApp({ id: 'notes', ${POSTGRES}, ...load() })\n`)).toEqual({
			cloudflare: true,
			dialect: 'sqlite',
			unsettled: 'it spreads a value the read cannot follow',
		})
		expect(targetOf(`${CF}const key = 'database'\nexport default defineApp({ id: 'notes', [key]: {} })\n`).unsettled).toContain('computed key')
	})

	test('a Zerops config, or a database on a call of another defineApp, is no Cloudflare target', () => {
		expect(targetOf(`import { defineApp } from '@fabrika/provider-zerops'\nexport default defineApp({ id: 'notes', ${POSTGRES} })\n`)).toEqual({
			cloudflare: false,
			dialect: 'postgres',
		})
	})
})
