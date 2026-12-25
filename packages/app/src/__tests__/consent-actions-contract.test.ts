// Actions a grant to an agent must name (`consent: 'explicit'`, ADR-0109) in the contract: how one is written, what the
// artifact and the schema of IAM hold, and what stays as it was for an application that declares none.

import { appSchemaSchema } from '@fabrika/auth'
import { canonicalArtifactJson, contractDigest } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import {
	type ActionDef,
	type AnyContract,
	compileContract,
	ContractError,
	defineVocabulary,
	parseContractArtifact,
	schemaFromContract,
} from '../contract'
import { contract } from './fixtures/relation-only/fabrika.contract'
import { tables } from './fixtures/relation-only/src/db/tables'
import { vocabulary } from './fixtures/relation-only/src/vocabulary'

/** The fixture application with some of its actions declared anew. */
function compiled(actions: Readonly<Record<string, ActionDef>>) {
	const { relationActions: _held, ...words } = vocabulary
	const declared = defineVocabulary({
		...words,
		actions: {
			'work.read': 'Read the projects',
			'mail.read': { label: 'Read the own mailbox', held: 'relation' },
			'mail.write': { label: 'Write into the own mailbox', held: 'relation' },
			...actions,
		},
	})
	const edited: AnyContract = { ...contract, vocabulary: declared }
	return compileContract(edited, tables)
}

const plain = compiled({})
const asking = compiled({
	'work.read': { label: 'Read the projects', consent: 'explicit' },
	'mail.write': { label: 'Write into the own mailbox', held: 'relation', consent: 'explicit' },
})

function problemsOf(compile: () => unknown): readonly string[] {
	try {
		compile()
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

describe('an action an agent holds only by name', () => {
	test('keeps its text in actions and is named apart, sorted, whether or not a relation holds it', () => {
		expect(asking.actions).toEqual(plain.actions)
		expect(asking.consentActions).toEqual(['mail.write', 'work.read'])
		expect(asking.relationActions).toEqual(['mail.read', 'mail.write'])
		expect(parseContractArtifact(JSON.parse(canonicalArtifactJson(asking)))).toEqual(JSON.parse(canonicalArtifactJson(asking)))
	})

	test('is what the contract digest covers, and a contract without one keeps its artifact', () => {
		expect(contractDigest(asking)).not.toBe(contractDigest(plain))
		expect(Object.keys(plain)).not.toContain('consentActions')
		expect(contractDigest(plain)).toBe(contractDigest(compileContract(contract, tables)))
	})

	test('a vocabulary spread from another keeps it', () => {
		const declared = defineVocabulary({ ...vocabulary, actions: { ...vocabulary.actions, 'work.read': { label: 'Read', consent: 'explicit' } } })
		expect(defineVocabulary({ ...declared }).consentActions).toEqual(['work.read'])
	})

	for (
		const written of [
			'{ "label": "Read", "consent": "implicit" }',
			'{ "label": "Read", "consent": true }',
			'{ "label": "Read" }',
			'{ "consent": "explicit" }',
			'{ "label": "Read", "consent": "explicit", "admin": true }',
			'{ "label": "Read", "consent": "explicit", "held": "grant" }',
		]
	) {
		test(`${written} is refused with the allowed forms`, () => {
			expect(problemsOf(() => compiled({ 'work.read': JSON.parse(written) }))).toEqual([
				`action 'work.read': ${
					JSON.stringify(JSON.parse(written))
				} is no action (allowed: '<description>', or { label: '<description>' } with held: 'relation', consent: 'explicit' or both)`,
			])
		})
	}

	test('is refused where no grant could name it', () => {
		const long = `work.${'x'.repeat(189)}`
		expect(problemsOf(() => compiled({ [long]: { label: 'Long', consent: 'explicit' } }))).toEqual([
			`action '${long}': asks to be named, and an agent's grant cannot name it (allowed: at most 193 characters)`,
		])
		expect(problemsOf(() => compiled({ [long]: 'Long' }))).toEqual([])
	})

	test('an artifact that names an action the contract does not have is refused, and so is an unsorted or an empty list', () => {
		for (const consentActions of [['gone.read'], ['work.read', 'mail.write'], []]) {
			expect(() => parseContractArtifact({ ...asking, consentActions })).toThrow()
		}
	})
})

describe('the schema IAM reconciles', () => {
	const schema = schemaFromContract(asking)

	test('names it apart, with how a person holds it', () => {
		expect(schema.actions).toEqual([])
		expect(schema.relationActions).toEqual([{ action: 'mail.read', description: 'Read the own mailbox' }])
		expect(schema.consentActions).toEqual([
			{ action: 'mail.write', description: 'Write into the own mailbox', held: 'relation' },
			{ action: 'work.read', description: 'Read the projects' },
		])
		expect(appSchemaSchema.parse(schema)).toEqual(schema)
	})

	test('an IAM that does not know the list refuses the schema instead of giving an agent the action unasked', () => {
		const { consentActions: _stripped, ...known } = schema
		const parsed = appSchemaSchema.safeParse(known)
		const problems = parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
		expect(problems).toContain('role `member` references unknown action: `work.read`')
		expect(problems).toContain('role `member` holds an unknown action via `owner`: `mail.write`')
	})

	test('refuses an action declared twice, a pattern, and a mark of an application without a contract', () => {
		const messages = (edited: object) => {
			const parsed = appSchemaSchema.safeParse({ ...schema, ...edited })
			return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
		}
		const { consentActions = [] } = schema
		expect(messages({ actions: [{ action: 'work.read' }] })).toContain('action `work.read` is declared twice')
		expect(messages({ consentActions: [...consentActions, { action: 'mail.read' }] })).toContain('action `mail.read` is declared twice')
		expect(messages({ consentActions: [...consentActions, { action: 'mail.*' }] })).toContain(
			'an action an agent holds only by name is exact, not `mail.*`',
		)
		expect(messages({ contract: false })).toContain('only a contract application declares actions an agent holds only by name')
	})

	test('an action held through a relation only stays one: no role grants it directly', () => {
		const roles = { ...schema.roles, clerk: { name: 'clerk', permissions: ['mail.write'] } }
		const parsed = appSchemaSchema.safeParse({ ...schema, roles })
		expect(parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)).toContain(
			'role `clerk` grants `mail.write`, which is held through a relation only; name it under via',
		)
	})
})
