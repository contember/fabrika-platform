// `compileContract`: the evaluated contract → its declaration with every zod schema read as a `SchemaShape` →
// `buildArtifact`. A reader of source produces the same declaration and calls `buildArtifact` itself.

import type { ContractArtifact, SchemaShape, TablePolicyArtifact, UntrustedMarks } from '@fabrika/auth-core'
import { isTables, tablePolicies, type Tables, withCallerAccess } from '@fabrika/db/tables'
import { z } from 'zod/v4'
import { DataSchema } from '../schema/data-schema'
import { attachmentOf } from './attachment'
import { buildArtifact } from './build'
import { callerColumns } from './caller'
import {
	type AttachmentDeclaration,
	type ContractDeclaration,
	type ExportDeclaration,
	isProcedure,
	isSurfaceSection,
	type MountDeclaration,
	type ProcedureDeclaration,
	type ProcedureTreeDeclaration,
	type RedirectDeclaration,
	type RoomDeclaration,
} from './declaration'
import type { AnyContract, AnyMount, Schema, Surface } from './define'
import { callerOf } from './handled'
import { Problems } from './problems'
import { redirectOf } from './redirect'
import { ROOM_ALLOWED } from './rooms'
import { describeSchema } from './schema-shape'
import { untrustedMarks } from './untrusted-marks'

/**
 * The normalized artifact of a contract and its table policies: what `defineTables` returned (`src/db/tables.ts`),
 * or the artifact form of each policy.
 */
export function compileContract<DB, P>(
	contract: AnyContract,
	tables: Tables<DB, P> | Readonly<Record<string, TablePolicyArtifact>>,
): ContractArtifact {
	const described = describeContract(contract)
	const policies = isTables(tables) ? tablePolicies(tables) : tables
	const caller = callerOf(contract)
	if (caller === undefined) return buildArtifact(described, policies)
	// The row that says whether the application serves a person at all gives them access as a relation's does.
	const { table, principal: person } = caller
	return buildArtifact(described, withCallerAccess(policies, { table, person, columns: callerColumns(caller) }))
}

/** The contract with its schemas read as shapes; throws `ContractError` for a schema outside the subset. */
export function describeContract(contract: AnyContract): ContractDeclaration<SchemaShape> {
	const problems = new Problems()
	const reader = new SchemaReader(problems)
	const { surface, vocabulary } = contract
	const mounts: Record<string, MountDeclaration<SchemaShape>> = {}
	for (const [name, entry] of Object.entries(surface)) {
		if (isSurfaceSection(name, entry)) {
			continue
		}
		if (isMount(entry)) {
			mounts[name] = reader.mount(name, entry)
		} else {
			problems.add(`mount '${name}'`, 'is not a mount (allowed: c.rpc, c.link, c.spa, c.health, app.webhook or app.relay)')
		}
	}
	const exports: Record<string, ExportDeclaration<SchemaShape>> = {}
	for (const [name, declaration] of Object.entries(surface.exports ?? {})) {
		exports[name] = { ...declaration, procedures: reader.tree(`export '${name}'`, declaration.procedures) }
	}
	const tokens = surface.tokens === undefined
		? undefined
		: Object.fromEntries(
			Object.entries(surface.tokens).map(([purpose, declared]) => [purpose, {
				claims: reader.schema(`token '${purpose}' claims`, declared.claims),
				maxDays: declared.maxDays,
			}]),
		)
	const rooms: Record<string, RoomDeclaration<SchemaShape>> = {}
	for (const [name, room] of Object.entries(isRooms(surface.rooms) ? surface.rooms : {})) {
		if (typeof room !== 'object' || room === null || !isSchema(room.state)) problems.add(`room '${name}'`, `is not a room (allowed: ${ROOM_ALLOWED})`)
		else rooms[name] = { ...room, state: reader.schema(`room '${name}' state`, room.state) }
	}
	problems.throwIfAny()
	return {
		app: vocabulary.app,
		dimensions: vocabulary.dimensions,
		actions: vocabulary.actions,
		...(vocabulary.relationActions === undefined ? {} : { relationActions: vocabulary.relationActions }),
		...(vocabulary.consentActions === undefined ? {} : { consentActions: vocabulary.consentActions }),
		roles: vocabulary.roles,
		...(vocabulary.relations === undefined ? {} : { relations: vocabulary.relations }),
		mounts,
		files: surface.files ?? {},
		jobs: surface.jobs ?? {},
		exports,
		imports: surface.imports ?? {},
		csp: surface.csp ?? {},
		...(surface.services === undefined ? {} : { services: surface.services }),
		...(tokens === undefined ? {} : { tokens }),
		...(vocabulary.locale === undefined ? {} : { locale: vocabulary.locale }),
		...(vocabulary.displayName === undefined ? {} : { displayName: vocabulary.displayName }),
		...(vocabulary.mail === undefined ? {} : { mail: vocabulary.mail }),
		...(vocabulary.members === undefined ? {} : { members: vocabulary.members }),
		...(vocabulary.directory === undefined ? {} : { directory: vocabulary.directory }),
		...(vocabulary.terminal === undefined ? {} : { terminal: { identify: vocabulary.terminal.identify } }),
		...(vocabulary.notifications === undefined ? {} : { notifications: vocabulary.notifications }),
		...(vocabulary.realtime === undefined ? {} : { realtime: vocabulary.realtime }),
		...(isRooms(surface.rooms) ? { rooms } : {}),
		...(surface.online === undefined || !isSurfaceSection('online', surface.online) ? {} : { online: surface.online }),
		...(vocabulary.database === undefined ? {} : { database: vocabulary.database }),
	}
}

/** The rooms of a surface, unless a mount has their name. */
export const isRooms = (section: Surface['rooms']): section is Readonly<Record<string, RoomDeclaration<Schema>>> =>
	section !== undefined && isSurfaceSection('rooms', section)

const MOUNT_KINDS: ReadonlySet<string> = new Set(['rpc', 'link', 'spa', 'health', 'webhook', 'relay'])

function isMount(entry: Surface[string]): entry is AnyMount {
	return typeof entry === 'object' && 'kind' in entry && typeof entry.kind === 'string' && MOUNT_KINDS.has(entry.kind)
}

class SchemaReader {
	readonly #problems: Problems

	constructor(problems: Problems) {
		this.#problems = problems
	}

	mount(name: string, mount: AnyMount): MountDeclaration<SchemaShape> {
		const where = `mount '${name}'`
		switch (mount.kind) {
			case 'rpc':
				return { ...mount, procedures: this.tree(where, mount.procedures) }
			case 'link':
				return { ...mount, procedures: this.tree(where, mount.procedures) }
			case 'webhook':
				return { ...mount, input: this.schema(`${where} input`, mount.input) }
			case 'relay':
				return {
					...mount,
					steps: Object.fromEntries(
						Object.entries(mount.steps).map(([name, step]) => [name, {
							...step,
							input: this.schema(`${where} step '${name}' input`, step.input),
							output: this.schema(`${where} step '${name}' output`, step.output),
						}]),
					),
				}
			default:
				return mount
		}
	}

	tree<Access>(where: string, tree: ProcedureTreeDeclaration<Schema, Access>, prefix = ''): ProcedureTreeDeclaration<SchemaShape, Access> {
		const described: Record<string, ProcedureDeclaration<SchemaShape, Access> | ProcedureTreeDeclaration<SchemaShape, Access>> = {}
		for (const [name, node] of Object.entries(tree)) {
			const path = prefix === '' ? name : `${prefix}.${name}`
			if (isProcedure(node)) {
				const at = `${where} procedure '${path}'`
				described[name] = {
					...node,
					input: node.input === null ? null : this.schema(`${at} input`, node.input),
					...this.output(`${at} output`, node.output),
					...(node.http === undefined ? {} : { http: this.http(`${at} http.query`, node.http) }),
					...(node.mcp === undefined ? {} : this.marks(`${at} output`, node.output, node.type)),
				}
			} else {
				described[name] = this.tree(where, node, path)
			}
		}
		return described
	}

	/** `http` as written, its `query` schema described; `buildArtifact` checks the rest. */
	http(where: string, http: unknown): unknown {
		if (typeof http !== 'object' || http === null) {
			return http
		}
		const query: unknown = Reflect.get(http, 'query')
		return isSchema(query) ? { ...http, query: this.schema(where, query) } : http
	}

	/**
	 * An `attachment()` output is described as the rows' array, its declaration carried beside it; a `redirect()` as its
	 * `{ to }` schema, its origins beside it.
	 */
	output(
		where: string,
		schema: Schema,
	): { readonly output: SchemaShape; readonly attachment?: AttachmentDeclaration; readonly redirect?: RedirectDeclaration } {
		const target = redirectOf(schema)
		if (target !== null) {
			return { output: this.schema(where, schema), redirect: { origins: [...target.origins] } }
		}
		const mark = attachmentOf(schema)
		if (mark === null) {
			return { output: this.schema(where, schema) }
		}
		const row = this.schema(`${where} row`, mark.row)
		return { output: { type: 'array', items: row, minItems: null, maxItems: null }, attachment: mark.declaration }
	}

	/** Where a tool's output holds `untrusted()` texts; a schema outside the subset is `output`'s to refuse. */
	marks(where: string, schema: Schema, kind: 'query' | 'mutation'): { readonly untrusted?: UntrustedMarks } {
		const marks = untrustedMarks(schema, where, { kind, problems: this.#problems })
		return marks === null ? {} : { untrusted: marks }
	}

	/** A failed schema leaves a placeholder; `describeContract` throws before anything reads it. */
	schema(where: string, schema: Schema): SchemaShape {
		return describeSchema(schema, where, this.#problems) ?? { type: 'null' }
	}
}

/** Whether `value` is a schema, zod or held as data: what a contract writes where a schema stands. */
function isSchema(value: unknown): value is Schema {
	return value instanceof z.ZodType || value instanceof DataSchema
}
