// The People page's own rules: how a role and a person are named, who a search finds, and which roles can change.

import type { AdministeredAppDto, AppMemberItem } from '@fabrika/iam-contract'

type RoleNames = Pick<AdministeredAppDto, 'roles' | 'otherRoles'>

/** A role by the name its application declares; its key where IAM names none (a custom policy, an older IAM). */
export function roleName(app: RoleNames, key: string): string {
	return [...app.roles, ...(app.otherRoles ?? [])].find((role) => role.key === key)?.name ?? key
}

/** The person as the page calls them: the name, else the address, else the id. */
export function personName(member: Pick<AppMemberItem, 'principalId' | 'label' | 'email'>): string {
	return member.label ?? member.email ?? member.principalId
}

/** A shorter list is read, not searched. */
export const SEARCH_FROM = 10

/** The people whose name, address or role (by name or key) holds `query`. */
export function findMembers(app: RoleNames, members: readonly AppMemberItem[], query: string): AppMemberItem[] {
	const wanted = query.trim().toLowerCase()
	if (wanted === '') return [...members]
	return members.filter((member) =>
		[member.label, member.email, ...member.roles.flatMap((held) => [held.role, roleName(app, held.role)])]
			.some((value) => value !== null && value.toLowerCase().includes(wanted))
	)
}

/** The roles the person holds that the caller may take here, in the application's order. */
export function removableRoles(app: RoleNames, member: Pick<AppMemberItem, 'roles'>): string[] {
	return app.roles.map((role) => role.key).filter((key) => member.roles.some((held) => held.role === key && held.scope === null))
}

/** The roles one of theirs can change into: what the caller may give and the person does not hold. IAM gives a role by address only. */
export function rolesToChangeInto(app: RoleNames, member: Pick<AppMemberItem, 'roles' | 'email'>): AdministeredAppDto['roles'] {
	const held = removableRoles(app, member)
	return member.email === null || held.length === 0 ? [] : app.roles.filter((role) => !held.includes(role.key))
}

/** Names in a sentence: `Reader`, `Reader and Librarian`, `Reader, Librarian and Auditor`. */
export function listed(names: readonly string[]): string {
	return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}
