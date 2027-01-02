// What a change of somebody's access newly lets them give others. IAM judges a giver by everything they hold at the
// application (`grantableRoles`, `roleAuthorityProblem`, `createScope`), so the changed access is never judged alone.

import { matchAction } from '@fabrika/auth-core'
import { z } from 'zod'
import { roleGives } from '../../access-map'
import type { IamAppAccess } from '../iam'

/** A grant that counts now, with the actions it gives; `scopeValues` are those that have not ended. */
export interface CountedGrant {
	readonly roleKey: string | null
	readonly permissions: readonly string[]
	readonly scopeType: string | null
	readonly scopeValues: readonly string[]
}

export const givenRole = z.object({
	role: z.string(),
	/** Where it may be given, in words. */
	where: z.string(),
	may: z.array(z.string()),
	/** The roles that whoever gets it may give in turn. */
	further: z.array(z.string()),
})
export type GivenRole = z.infer<typeof givenRole>

interface Place {
	readonly words: string
	readonly permissions: readonly string[]
	/** The roles that count there when `assignableBy` names them. */
	readonly roles: ReadonlySet<string>
}

/** Every role that whoever holds `grants` may give, each place under a key of its own. */
function givable(access: IamAppAccess, grants: readonly CountedGrant[]): Map<string, { role: string; words: string; everywhere: string | null }> {
	const may = (permissions: readonly string[], action: string): boolean => permissions.some((held) => matchAction(held, action))
	const needed = (role: string): string[] => {
		const { permissions = [], via } = access.roles.get(role) ?? {}
		return [...permissions, ...Object.values(via ?? {}).flat()].filter((action) => !access.relationOnly.includes(action))
	}
	const rolesIn = (of: readonly CountedGrant[]): string[] => of.flatMap(({ roleKey }) => (roleKey === null ? [] : [roleKey]))
	const global = grants.filter(({ scopeType }) => scopeType === null)
	const everywhere = global.flatMap(({ permissions }) => permissions)
	// A membership role granted without a place assigns nothing.
	const globalRoles = rolesIn(global).filter((role) => access.roles.get(role)?.member === undefined)
	const given = new Map<string, { role: string; words: string; everywhere: string | null }>()

	const places = (type: string): Map<string, Place> => {
		const found = new Map<string, Place>([['any', { words: `in any ${type}`, permissions: everywhere, roles: new Set(globalRoles) }]])
		for (const value of new Set(grants.flatMap((grant) => (grant.scopeType === type ? grant.scopeValues : [])))) {
			const there = grants.filter((grant) => grant.scopeType === type && grant.scopeValues.includes(value))
			found.set(`=${value}`, {
				words: `in ${type} ${value}`,
				permissions: [...everywhere, ...there.flatMap(({ permissions }) => permissions)],
				roles: new Set([...globalRoles, ...rolesIn(there)]),
			})
		}
		for (const { action, role } of access.creates) {
			const creator = access.roles.get(role)
			if (creator?.member?.scope !== type || !may(everywhere, action)) continue
			given.set(`created ${type} ${role}`, { role, words: `to themselves in a ${type} they create`, everywhere: null })
			found.set(`created ${role}`, {
				words: `in a ${type} they create`,
				permissions: [...everywhere, ...creator.permissions],
				roles: new Set([...globalRoles, role]),
			})
		}
		return found
	}

	const byType = new Map<string, Map<string, Place>>()
	for (const [role, { member }] of access.roles) {
		if (member === undefined) {
			if (access.manage !== null && may(everywhere, access.manage) && needed(role).every((action) => may(everywhere, action))) {
				given.set(`role ${role}`, { role, words: 'application-wide', everywhere: null })
			}
			continue
		}
		const manage = access.placeManage.get(member.scope)
		if (manage === undefined) continue
		const at = byType.get(member.scope) ?? places(member.scope)
		byType.set(member.scope, at)
		for (const [place, { words, permissions, roles }] of at) {
			if (!(member.assignableBy ?? []).some((assigner) => roles.has(assigner))) continue
			if (![manage, ...needed(role)].every((action) => may(permissions, action))) continue
			given.set(`role ${role} ${place}`, { role, words, everywhere: place === 'any' ? null : `role ${role} any` })
		}
	}
	return given
}

/** The roles that `after` lets its holder give and `before` does not. */
export function newlyGivable(access: IamAppAccess, before: readonly CountedGrant[], after: readonly CountedGrant[]): GivenRole[] {
	const had = givable(access, before)
	const has = givable(access, after)
	return [...has]
		.filter(([key, { everywhere }]) => !had.has(key) && (everywhere === null || !has.has(everywhere)))
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([, { role, words }]) => {
			const { permissions = [], via } = access.roles.get(role) ?? {}
			const through = Object.entries(via ?? {}).flatMap(([relation, actions]) => actions.map((action) => `${action} through ${relation}`))
			return {
				role,
				where: words,
				may: [...permissions, ...through].sort(),
				further: (roleGives(access, role).mayGive ?? []).map((next) => next.role),
			}
		})
}
