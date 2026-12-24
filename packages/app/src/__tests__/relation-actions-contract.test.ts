// Actions held through a relation only (ADR-0103) in the contract: how one is written, every place that cannot name one,
// and what stays as it was for an application that declares none.

import { appSchemaSchema } from '@fabrika/auth'
import { canonicalArtifactJson, type ContractArtifact, contractDigest, type CredentialedEndpoint } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import {
	type AnyContract,
	compileContract,
	ContractError,
	defineContract,
	defineVocabulary,
	parseContractArtifact,
	schemaFromContract,
} from '../contract'
import { relationActionProblems } from '../contract/relation-actions'
import { isCredentialed } from '../implement/hop'
import { contract as organizations } from './fixtures/multi-tenant/fabrika.contract'
import { tables as organizationTables } from './fixtures/multi-tenant/src/db/tables'
import { contract } from './fixtures/relation-only/fabrika.contract'
import { tables } from './fixtures/relation-only/src/db/tables'
import { vocabulary } from './fixtures/relation-only/src/vocabulary'
import { contract as scopedNotes } from './fixtures/scoped-notes/fabrika.contract'
import { tables as scopedNoteTables } from './fixtures/scoped-notes/src/db/tables'

const artifact = compileContract(contract, tables)

function problemsOf(compile: () => unknown): readonly string[] {
	try {
		compile()
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

const row = (id: string): CredentialedEndpoint => {
	const found = artifact.endpoints.find((endpoint) => endpoint.id === id)
	if (!isCredentialed(found)) throw new Error(`the fixture has no credentialed endpoint '${id}'`)
	return found
}

/** The artifact with one more endpoint, the row `from` under another id with another requirement. */
const asking = (from: string, id: string, requirement: CredentialedEndpoint['requirement']): ContractArtifact => ({
	...artifact,
	endpoints: [...artifact.endpoints, { ...row(from), id, requirement }],
})

describe('an action held through a relation only', () => {
	test('is written { label, held }, keeps its text in actions and is named apart, sorted', () => {
		expect(artifact.actions).toEqual({
			'work.read': 'Read the projects',
			'mail.read': 'Read the own mailbox',
			'mail.write': 'Write into the own mailbox',
		})
		expect(artifact.relationActions).toEqual(['mail.read', 'mail.write'])
		expect(vocabulary.actions['mail.read']).toBe('Read the own mailbox')
		expect(parseContractArtifact(JSON.parse(canonicalArtifactJson(artifact)))).toEqual(JSON.parse(canonicalArtifactJson(artifact)))
	})

	test('is what the contract digest covers: taking the mark off is another contract', () => {
		const { relationActions: _held, ...open } = artifact
		expect(contractDigest(open)).not.toBe(contractDigest(artifact))
	})

	test('a vocabulary spread from another keeps it', () => {
		const wider = defineVocabulary({ ...vocabulary, roles: { ...vocabulary.roles, clerk: { grants: ['work.read'] } } })
		expect(wider.relationActions).toEqual(['mail.read', 'mail.write'])
	})

	test('an action of another shape is refused with the two allowed forms', () => {
		const declared = JSON.parse('{ "label": "Read", "held": "grant" }')
		expect(problemsOf(() => defineVocabulary({ ...vocabulary, actions: { ...vocabulary.actions, 'mail.read': declared } }))).toEqual([
			`action 'mail.read': {"label":"Read","held":"grant"} is no action (allowed: '<description>', or { label: '<description>', held: 'relation' })`,
		])
	})
})

describe('the contract refuses it where it would be held directly or asked for directly', () => {
	const actions = {
		'tasks.read': 'Read tasks',
		'mail.read': { label: 'Read the own mailbox', held: 'relation' },
	} as const
	const dimensions = { workspace: {} } as const
	const job = (c: Parameters<Parameters<typeof defineContract>[1]>[0]) => ({ sync: c.cron('*/5 * * * *', { actions: ['mail.read'], retries: 1 }) })
	const roles = { member: { grants: ['tasks.read'] } } as const
	const compile = (declared: AnyContract) => problemsOf(() => compileContract(declared, {}))

	test('through the build: a role, a public procedure, a webhook, an app-wide endpoint and a declaration nothing gives', () => {
		expect(compile(defineContract(
			{ app: 'mailroom', dimensions, actions, roles: { member: { grants: ['tasks.read', 'mail.read'] } } },
			(c) => ({ health: c.health('/healthz'), jobs: job(c) }),
		))).toEqual(["role 'member': grants 'mail.read', which is held through a relation only; name it under via"])
		expect(compile(defineContract({ app: 'mailroom', dimensions, actions, roles }, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				all: c.query({ output: z.strictObject({ n: z.int() }), access: { action: 'mail.read', app: true } }),
			}),
			hook: c.webhook('/hooks/in', { scheme: 'github-sha256', boundTo: 'app', actions: ['mail.read'], input: z.strictObject({ id: z.string() }) }),
			jobs: job(c),
		})))).toEqual([
			"mount 'hook': a webhook holds 'mail.read', which is held through a relation only, and no row names a webhook",
			"endpoint 'api.all': asks for 'mail.read' as a global grant, which nobody holds: it is held through a relation only",
		])
		expect(compile(defineContract({ app: 'mailroom', dimensions, actions, roles }, (c) => ({ health: c.health('/healthz') })))).toEqual([
			"action 'mail.read': is held through a relation only, and no role gives it through via and no job holds it",
		])
		expect(compile(defineContract({ app: 'mailroom', dimensions, actions, roles }, (c) => ({ health: c.health('/healthz'), jobs: job(c) })))).toEqual(
			[],
		)
	})

	const access = { action: 'mail.read', dimension: 'mailbox' } as const
	const manage = { manage: 'mail.read', list: 'mail.write' }
	const project = artifact.dimensions['project']
	if (project === undefined) throw new Error('the fixture declares project')
	const member = artifact.roles['member']
	if (member === undefined) throw new Error('the fixture declares member')
	/** Every place of an artifact that names an action a caller would hold or IAM would ask for directly, with its refusal. */
	const PLACES: Readonly<Record<string, { readonly edited: ContractArtifact; readonly refused: string }>> = {
		'a role': {
			edited: { ...artifact, roles: { ...artifact.roles, member: { ...member, grants: ['work.read', 'mail.read'] } } },
			refused: "role 'member': grants 'mail.read', which is held through a relation only; name it under via",
		},
		'an external role': {
			edited: {
				...artifact,
				roles: {
					...artifact.roles,
					guest: { grants: ['mail.read'], member: { scope: 'project', assignableBy: ['reader'] }, external: true },
				},
			},
			refused: "role 'guest': grants 'mail.read', which is held through a relation only; name it under via",
		},
		"a link's grants": {
			edited: {
				...artifact,
				mounts: {
					...artifact.mounts,
					shared: { kind: 'link', prefix: '/s', spa: 'web', dimension: 'mailbox', grants: ['mail.read'], issuedBy: 'work.read', maxDays: 30 },
				},
			},
			refused: "mount 'shared': a link grants 'mail.read', which is held through a relation only, and no row names who opens a link",
		},
		"a link's issuer": {
			edited: {
				...artifact,
				mounts: {
					...artifact.mounts,
					shared: { kind: 'link', prefix: '/s', spa: 'web', dimension: 'mailbox', grants: ['work.read'], issuedBy: 'mail.read', maxDays: 30 },
				},
			},
			refused: "mount 'shared' issuedBy: IAM asks the issuer for 'mail.read' itself, which is held through a relation only",
		},
		'a public procedure or a relay': {
			edited: {
				...artifact,
				declared: { 'api.intake': { sql: null, unscoped: {}, connect: [], issues: null, actions: ['mail.write'] } },
			},
			refused: "procedure 'api.intake': an anonymous call holds 'mail.write', which is held through a relation only, and no row names its caller",
		},
		'an export': {
			edited: {
				...artifact,
				endpoints: [...artifact.endpoints, {
					...row('api.mail.messages'),
					id: 'export:mail.messages',
					source: { kind: 'export', name: 'mail' },
					callers: ['app:board'],
				}],
			},
			refused:
				"endpoint 'export:mail.messages': its consumer application holds 'mail.read', which is held through a relation only, and no row names an application",
		},
		'an endpoint that asks for a global grant': {
			edited: asking('api.mail.boxes', 'api.app', { kind: 'action', action: 'mail.read', access: { form: 'app' } }),
			refused: "endpoint 'api.app': asks for 'mail.read' as a global grant, which nobody holds: it is held through a relation only",
		},
		'an endpoint that asks for any of several global grants': {
			edited: asking('api.mail.boxes', 'api.any', { kind: 'anyOf', actions: ['mail.read', 'work.read'], access: { form: 'app' } }),
			refused: "endpoint 'api.any': asks for 'mail.read' as a global grant, which nobody holds: it is held through a relation only",
		},
		'an endpoint that creates a scope': {
			edited: asking('api.mail.draft', 'api.open', { kind: 'action', action: 'mail.write', access: { form: 'creates', dimension: 'mailbox' } }),
			refused: "endpoint 'api.open': asks for 'mail.write' as a global grant, which nobody holds: it is held through a relation only",
		},
		'the members of the application': {
			edited: { ...artifact, members: manage },
			refused: "members.manage: IAM asks for 'mail.read' itself, which is held through a relation only",
		},
		'the members of a dimension': {
			edited: { ...artifact, dimensions: { ...artifact.dimensions, project: { ...project, members: { manage: 'work.read', list: 'mail.read' } } } },
			refused: "dimension 'project' members.list: IAM asks for 'mail.read' itself, which is held through a relation only",
		},
		"the source of a dimension's values": {
			edited: { ...artifact, dimensions: { ...artifact.dimensions, project: { ...project, valuesFrom: 'api.mail.boxes' } } },
			refused: "dimension 'project' valuesFrom: IAM asks for 'mail.read' itself, which is held through a relation only",
		},
	}

	for (const [place, { edited, refused }] of Object.entries(PLACES)) {
		test(`${place}, in the build's check and in a stored artifact alike`, () => {
			expect(relationActionProblems(edited).map(({ where, problem }) => `${where}: ${problem}`)).toContain(refused)
			expect(() => parseContractArtifact(edited)).toThrow('held through a relation only')
		})
	}

	test('and admits it under over, in, on and capabilities, in a table policy, under via and in a job', () => {
		expect(row('api.mail.boxes').requirement).toEqual({ kind: 'action', action: 'mail.read', access: { form: 'over', dimension: access.dimension } })
		expect(artifact.tables['messages']?.actions).toMatchObject({ read: 'mail.read', insert: 'mail.write' })
		expect(artifact.jobs['sync']?.actions).toEqual(['mail.read'])
		expect(relationActionProblems(artifact)).toEqual([])
	})
})

describe('the schema IAM reconciles', () => {
	test('names it apart from the actions a grant may name', () => {
		const schema = schemaFromContract(artifact)
		expect(schema.actions).toEqual([{ action: 'work.read', description: 'Read the projects' }])
		expect(schema.relationActions).toEqual([
			{ action: 'mail.read', description: 'Read the own mailbox' },
			{ action: 'mail.write', description: 'Write into the own mailbox' },
		])
		expect(appSchemaSchema.parse(schema)).toEqual(schema)
	})

	test('an IAM that does not know the list refuses the schema instead of storing an action anyone may be granted', () => {
		// What a schema parser without the key hands on: every known key, the unknown one stripped.
		const { relationActions: _stripped, ...known } = schemaFromContract(artifact)
		const parsed = appSchemaSchema.safeParse(known)
		expect(parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)).toContain(
			'role `member` holds an unknown action via `owner`: `mail.read`',
		)
	})
})

describe('an application that declares none', () => {
	const unchanged: Readonly<Record<string, ContractArtifact>> = {
		'the scoped notes': compileContract(scopedNotes, scopedNoteTables),
		'the organizations': compileContract(organizations, organizationTables),
		'the notes artifact': notesArtifact,
	}
	for (const [name, compiled] of Object.entries(unchanged)) {
		test(`${name}: the artifact, its canonical form and its IAM schema carry no new key`, () => {
			expect(canonicalArtifactJson(compiled)).not.toContain('relationActions')
			expect(schemaFromContract(compiled)).not.toHaveProperty('relationActions')
			expect(relationActionProblems(compiled)).toEqual([])
		})
	}
})
