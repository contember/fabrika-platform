// Actions held through a relation only (ADR-0103): every place of a contract that would hold one directly, or ask for one
// where only a direct grant answers, and a declaration nothing gives. One list of places, so a new one is added here.

import { type ContractArtifact, type EndpointRow, tableActions, type TablePolicyArtifact } from '@fabrika/auth-core'

/** One place of the contract and why it cannot name the action. */
export interface RelationActionProblem {
	readonly where: string
	readonly problem: string
}

/** Every problem of the artifact's `relationActions`; none when it declares none. */
export function relationActionProblems(artifact: ContractArtifact): RelationActionProblem[] {
	const declared = new Set(artifact.relationActions ?? [])
	if (declared.size === 0) {
		return []
	}
	const problems: RelationActionProblem[] = []
	const refuse = (where: string, actions: readonly string[], problem: (action: string) => string): void => {
		for (const action of actions) {
			if (declared.has(action)) problems.push({ where, problem: problem(action) })
		}
	}

	for (const [name, role] of Object.entries(artifact.roles)) {
		refuse(`role '${name}'`, role.grants, (action) => `grants '${action}', which is held through a relation only; name it under via`)
	}
	refusePeople(artifact, refuse)
	for (const [name, mount] of Object.entries(artifact.mounts)) {
		const where = `mount '${name}'`
		if (mount.kind === 'link') {
			refuse(where, mount.grants, (action) => `a link grants '${action}', which is held through a relation only, and no row names who opens a link`)
			refuse(`${where} issuedBy`, [mount.issuedBy], (action) => `IAM asks the issuer for '${action}' itself, which is held through a relation only`)
		} else if (mount.kind === 'webhook') {
			refuse(where, mount.actions, (action) => `a webhook holds '${action}', which is held through a relation only, and no row names a webhook`)
		}
	}
	for (const [site, reach] of Object.entries(artifact.declared ?? {})) {
		refuse(
			`procedure '${site}'`,
			reach.actions ?? [],
			(action) => `an anonymous call holds '${action}', which is held through a relation only, and no row names its caller`,
		)
	}
	// A scoped site reads every row of an application table with its own action, so a relation held to one row would open them all.
	for (const [name, table] of Object.entries(artifact.tables)) {
		if (table.scope.mode !== 'app') continue
		refuse(
			`table '${name}'`,
			policyActions(table),
			(action) => `an application table names '${action}', which is held through a relation only, and its rows lie in no node a relation reaches`,
		)
	}
	for (const row of artifact.endpoints) {
		const where = `endpoint '${row.id}'`
		if (row.source.kind === 'export' && row.requirement?.kind === 'action') {
			refuse(
				where,
				[row.requirement.action],
				(action) => `its consumer application holds '${action}', which is held through a relation only, and no row names an application`,
			)
		}
		refuse(where, directlyAsked(row), (action) => `asks for '${action}' as a global grant, which nobody holds: it is held through a relation only`)
	}

	if (artifact.online !== undefined) {
		refuse(
			'online',
			[artifact.online.action],
			(action) => `is for a global grant of '${action}', which nobody holds: it is held through a relation only`,
		)
	}

	const given = new Set([
		...Object.values(artifact.roles).flatMap((role) => Object.values(role.via ?? {}).flat()),
		...Object.values(artifact.jobs).flatMap((job) => job.actions),
	])
	for (const action of declared) {
		if (!Object.hasOwn(artifact.actions, action)) {
			problems.push({ where: `action '${action}'`, problem: 'is held through a relation only and is not an action of the contract' })
		} else if (!given.has(action)) {
			problems.push({ where: `action '${action}'`, problem: 'is held through a relation only, and no role gives it through via and no job holds it' })
		}
	}
	return problems
}

/** The actions a table's operations and columns name, each once. */
function policyActions(table: TablePolicyArtifact): readonly string[] {
	const { read, insert, update, delete: remove, appRead = [], appCount = [] } = table.actions
	const columns = Object.values(table.columns).flatMap((column) => [column.read ?? null, column.write ?? null])
	return [...new Set([read, insert, update, remove, ...columns].flatMap(tableActions).concat(appRead, appCount))]
}

/** IAM checks who manages and lists people, and who reads a dimension's values, by the action itself. */
function refusePeople(
	artifact: ContractArtifact,
	refuse: (where: string, actions: readonly string[], problem: (action: string) => string) => void,
): void {
	const asked = (action: string): string => `IAM asks for '${action}' itself, which is held through a relation only`
	if (artifact.members !== undefined) {
		refuse('members.manage', [artifact.members.manage], asked)
		refuse('members.list', [artifact.members.list], asked)
		if (artifact.members.signOut !== undefined) refuse('members.signOut', [artifact.members.signOut], asked)
	}
	for (const [name, dimension] of Object.entries(artifact.dimensions)) {
		if (dimension.members !== null) {
			refuse(`dimension '${name}' members.manage`, [dimension.members.manage], asked)
			refuse(`dimension '${name}' members.list`, [dimension.members.list], asked)
		}
		const source = dimension.valuesFrom === undefined ? undefined : artifact.endpoints.find((row) => row.id === dimension.valuesFrom)
		if (source?.requirement?.kind === 'action') {
			refuse(`dimension '${name}' valuesFrom`, [source.requirement.action], asked)
		}
	}
}

/** The actions an endpoint asks for as a grant of the whole application, which no relation gives. */
function directlyAsked(row: EndpointRow): readonly string[] {
	const requirement = row.requirement
	if (requirement?.kind === 'anyOf') {
		return requirement.actions
	}
	if (requirement?.kind === 'action' && (requirement.access.form === 'app' || requirement.access.form === 'creates')) {
		return [requirement.action]
	}
	return []
}
