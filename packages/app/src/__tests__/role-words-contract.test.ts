// What people read in place of a role's key (`label`, `description`): where the contract keeps it, what IAM is told, and
// that an application that declares neither keeps its artifact and its digest.

import { appSchemaSchema } from '@fabrika/auth'
import { canonicalArtifactJson, contractDigest, MAX_ROLE_LABEL_LENGTH } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { type AnyContract, compileContract, ContractError, defineVocabulary, parseContractArtifact, schemaFromContract } from '../contract'
import { contract } from './fixtures/relation-only/fabrika.contract'
import { tables } from './fixtures/relation-only/src/db/tables'
import { vocabulary } from './fixtures/relation-only/src/vocabulary'

interface Words {
	readonly label?: string
	readonly description?: string
}

/** The fixture application with two more roles, `reader` and `writer`, in these words. */
function compiled(reader: Words, writer: Words = {}) {
	const { relationActions: _held, ...words } = vocabulary
	const declared = defineVocabulary({
		...words,
		actions: {
			'work.read': 'Read the projects',
			'mail.read': { label: 'Read the own mailbox', held: 'relation' },
			'mail.write': { label: 'Write into the own mailbox', held: 'relation' },
		},
		roles: { ...words.roles, reader: { ...reader, grants: ['work.read'] }, writer: { ...writer, grants: ['work.read'] } },
	})
	const edited: AnyContract = { ...contract, vocabulary: declared }
	return compileContract(edited, tables)
}

function problemsOf(compile: () => unknown): readonly string[] {
	try {
		compile()
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

describe('the words of a role', () => {
	const named = compiled({ label: 'Project reader', description: 'Reads every project, changes none.' })

	test('IAM gets the label as the name and the description; a role without them is named by its key', () => {
		const schema = appSchemaSchema.parse(schemaFromContract(named))
		expect(schema.roles['reader']).toMatchObject({ name: 'Project reader', description: 'Reads every project, changes none.' })
		expect(schema.roles['writer']?.name).toBe('writer')
		expect(schema.roles['writer']).not.toHaveProperty('description')
	})

	test('are what the contract digest covers, and survive the artifact', () => {
		expect(contractDigest(named)).not.toBe(contractDigest(compiled({})))
		const written: unknown = JSON.parse(canonicalArtifactJson(named))
		expect(JSON.parse(canonicalArtifactJson(parseContractArtifact(written)))).toEqual(written)
	})

	test('a role that declares none has neither in the artifact', () => {
		expect(Object.keys(compiled({}).roles['reader'] ?? {})).toEqual(Object.keys(named.roles['writer'] ?? {}))
		expect(canonicalArtifactJson(compileContract(contract, tables))).not.toContain('"description"')
	})

	test('are one short line each', () => {
		expect(problemsOf(() => compiled({ label: 'R'.repeat(MAX_ROLE_LABEL_LENGTH + 1) }))).toEqual([
			"role 'reader' label: is longer than 60 characters",
		])
		expect(problemsOf(() => compiled({ label: '', description: 'Two\nlines' }))).toEqual([
			"role 'reader' description: contains a control character",
			"role 'reader' label: is empty or starts or ends with whitespace",
		])
	})

	test('two roles never read the same, by label or by key', () => {
		const same = 'reads the same as role'
		expect(problemsOf(() => compiled({ label: 'Writer' })).join('\n')).toContain(`role 'reader' label: ${same} 'writer'`)
		expect(problemsOf(() => compiled({ label: 'Team' }, { label: 'team' })).join('\n')).toContain(`role 'writer' label: ${same} 'reader'`)
	})
})
