// Authority an artifact states that an older framework release would not enforce or run (ADR-0062): a relation, a
// role's `via`, a table's `confers`, `when`, `relationWhen` or `access`, an action held through a relation only, an
// endpoint only a live session reaches, a person signed out of the installation. The reader of the current minor reads
// them from any release of that minor, so a deploy of a release before the first one that enforces them is refused before
// anything publishes.

import type { ContractArtifact } from '@fabrika/auth-core'
import { LIVE_SESSION_SINCE, RELATION_ACTIONS_SINCE, RELATION_GRANTS_SINCE, RELATION_WHEN_SINCE, SIGN_OUTS_SINCE } from './floors'
import { comparePrecedence, FRAMEWORK_PACKAGE, parseRelease, type Release } from './readers'

/** The fields of a contract one floor guards, as `field` or `field of name`. */
export interface FloorFields {
	readonly since: Release
	readonly fields: readonly string[]
}

/** Each floor with the fields of `contract` that only a release from it enforces, in ascending order of the floors. */
export function enforcementFloors(contract: ContractArtifact): FloorFields[] {
	const grants: string[] = []
	const relationWhen: string[] = []
	for (const relation of Object.keys(contract.relations ?? {})) grants.push(`relation ${relation}`)
	for (const [name, role] of Object.entries(contract.roles)) {
		if (role.via !== undefined && Object.keys(role.via).length > 0) grants.push(`via of role ${name}`)
	}
	for (const [name, table] of Object.entries(contract.tables)) {
		if (table.confers !== undefined && Object.keys(table.confers).length > 0) grants.push(`confers of table ${name}`)
		if (table.when !== undefined && Object.keys(table.when).length > 0) grants.push(`when of table ${name}`)
		if (table.relationWhen !== undefined && Object.keys(table.relationWhen).length > 0) relationWhen.push(`relationWhen of table ${name}`)
		if (table.access !== undefined && Object.keys(table.access).length > 0) relationWhen.push(`access of table ${name}`)
	}
	const sessions = contract.endpoints.filter((row) => row.session !== undefined).map((row) => `session of endpoint ${row.id}`)
	const signOuts = [
		...(contract.members?.signOut === undefined ? [] : ['members.signOut']),
		...Object.entries(contract.declared ?? {}).filter(([, reach]) => reach.signsOut !== undefined).map(([site]) => `signsOut of ${site}`),
	]
	const relationOnly = (contract.relationActions ?? []).map((action) => `relation-only action ${action}`)
	return [
		{ since: RELATION_GRANTS_SINCE, fields: grants },
		{ since: RELATION_WHEN_SINCE, fields: relationWhen },
		{ since: RELATION_ACTIONS_SINCE, fields: relationOnly },
		{ since: LIVE_SESSION_SINCE, fields: sessions },
		{ since: SIGN_OUTS_SINCE, fields: signOuts },
	]
}

/** Every field of `contract` that some floor guards. */
export function enforcedFields(contract: ContractArtifact): string[] {
	return enforcementFloors(contract).flatMap(({ fields }) => fields)
}

/**
 * Why the application's pinned release cannot run `contract`, or null when it can. A snapshot without a release was
 * read before Control recorded one, so it is an older application. The refusal names the highest floor it misses.
 */
export function enforcementRefusal(contract: ContractArtifact | null, framework: string | undefined): string | null {
	const release = framework === undefined ? null : parseRelease(framework)
	const missed = (contract === null ? [] : enforcementFloors(contract)).filter(({ since, fields }) =>
		fields.length > 0 && (release === null || comparePrecedence(release, since) < 0)
	)
	const highest = missed.at(-1)
	if (highest === undefined) return null
	const fields = missed.flatMap((floor) => floor.fields)
	return `the contract declares ${fields.length} field${fields.length === 1 ? '' : 's'} an earlier release would not enforce (${
		fields.slice(0, 3).join(', ')
	}${fields.length > 3 ? ', …' : ''}), which ${FRAMEWORK_PACKAGE} enforces from ${highest.since.text}, and the application pins ${
		framework ?? 'an older release'
	}; raise the pin`
}
