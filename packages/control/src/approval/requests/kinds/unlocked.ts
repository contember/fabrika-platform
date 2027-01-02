// What a change of somebody's access newly lets them give others. IAM judges a giver by everything they hold at the
// application, and lets what they give last no longer than what it rests on (`grantableRoles`, `roleAuthorityProblem`,
// `delegationDeadline`, `createScope`), so the changed access is never judged alone.

import { matchAction } from '@fabrika/auth-core'
import { z } from 'zod'
import { roleGives } from '../../access-map'
import type { IamAppAccess } from '../iam'

/** A grant that counts now, in one place or application-wide, with the actions it gives. */
export interface CountedGrant {
	readonly roleKey: string | null
	readonly permissions: readonly string[]
	readonly place: { readonly type: string; readonly value: string } | null
	/** Unix seconds; null for no end. */
	readonly until: number | null
}

export const givenRole = z.object({
	role: z.string(),
	/** Where it may be given, in words. */
	where: z.string(),
	/** Whether an open invitation to it they sent can then be accepted; `only` where no endpoint gives the role otherwise. */
	invitation: z.enum(['too', 'only']).optional(),
	/** Until when they may give it, and what they give lasts no longer; null for no end. */
	until: z.number().nullable(),
	/** They may give it now, and lose that sooner. */
	longer: z.literal(true).optional(),
	may: z.array(z.string()),
	/** The roles that whoever gets it may give in turn. */
	further: z.array(z.string()),
})
export type GivenRole = z.infer<typeof givenRole>

/** An end, null for none; undefined where nothing is held. */
type End = number | null | undefined
const ends = (end: End): number => (end === undefined ? -1 : end ?? Number.POSITIVE_INFINITY)
const latest = (of: readonly End[]): End => of.reduce<End>((a, b) => (ends(b) > ends(a) ? b : a), undefined)
const earliest = (of: readonly End[]): End => of.reduce<End>((a, b) => (ends(b) < ends(a) ? b : a), null)

interface Given {
	readonly role: string
	readonly where: string
	readonly until: number | null
	readonly invitation?: 'too' | 'only'
	/** The key of the same role given in every place; null for a role that is not given in one named place. */
	readonly everywhere: string | null
}

/** Whether anything in the application gives `role`: an application-wide one IAM gives, a membership one an endpoint alone. */
export function isGiven(access: IamAppAccess, role: string): boolean {
	const member = access.roles.get(role)?.member
	return member === undefined || access.givenIn.has(member.scope)
}

/** Every role that whoever holds `grants` may give, each place under a key of its own. */
function givable(access: IamAppAccess, grants: readonly CountedGrant[]): Map<string, Given> {
	const held = (of: readonly CountedGrant[], action: string): End =>
		latest(of.filter(({ permissions }) => permissions.some((pattern) => matchAction(pattern, action))).map(({ until }) => until))
	const all = (of: readonly CountedGrant[], actions: readonly string[]): End => earliest(actions.map((action) => held(of, action)))
	const needed = (role: string): string[] => {
		const { permissions = [], via } = access.roles.get(role) ?? {}
		return [...permissions, ...Object.values(via ?? {}).flat()].filter((action) => !access.relationOnly.includes(action))
	}
	// A membership role counts in a place of its own dimension only.
	const counted = grants.filter(({ roleKey, place }) => {
		const member = roleKey === null ? undefined : access.roles.get(roleKey)?.member
		return member === undefined || member.scope === place?.type
	})
	const global = counted.filter(({ place }) => place === null)
	const given = new Map<string, Given>()
	const add = (key: string, until: End, rest: Omit<Given, 'until'>): void => {
		// Two endpoints may create the same place: what lasts longer counts.
		if (until !== undefined && ends(until) > ends(given.get(key)?.until)) given.set(key, { ...rest, until })
	}

	const placesOf = (type: string): { key: string; where: string; grants: readonly CountedGrant[] }[] => {
		const named = new Set(counted.flatMap(({ place }) => (place?.type === type ? [place.value] : [])))
		const created = access.creates.flatMap(({ action, role }) => {
			const creator = access.roles.get(role)
			const until = held(global, action)
			if (creator?.member?.scope !== type || until === undefined) return []
			add(`created ${type} ${role}`, until, { role, where: `to themselves in a ${type} they create`, everywhere: null })
			const own = { roleKey: role, permissions: creator.permissions, place: { type, value: '' }, until }
			return [{ key: `created ${role}`, where: `in a ${type} they create`, grants: [...global, own] }]
		})
		return [
			{ key: 'any', where: `in any ${type}`, grants: global },
			...[...named].map((value) => ({
				key: `=${value}`,
				where: `in ${type} ${value}`,
				grants: [...global, ...counted.filter(({ place }) => place?.type === type && place.value === value)],
			})),
			...created,
		]
	}

	const members = [...access.roles].flatMap(([role, { member }]) => (member === undefined ? [] : [{ role, ...member }]))
	for (const type of new Set(members.map(({ scope }) => scope))) {
		const manage = access.placeManage.get(type)
		for (const { key, where, grants: there } of placesOf(type)) {
			// Nobody was invited to a place that is not there yet.
			const created = key.startsWith('created ')
			if (created && !access.givenIn.has(type)) continue
			const invitation = created ? {} : { invitation: access.givenIn.has(type) ? 'too' as const : 'only' as const }
			for (const { role, assignableBy = [] } of members.filter(({ scope }) => scope === type)) {
				if (manage === undefined) continue
				const assigning = latest(there.filter(({ roleKey }) => roleKey !== null && assignableBy.includes(roleKey)).map(({ until }) => until))
				const until = earliest([assigning, all(there, [manage, ...needed(role)])])
				add(`role ${role} ${key}`, until, { role, where, ...invitation, everywhere: key === 'any' ? null : `role ${role} any` })
			}
		}
	}
	for (const [role, { member }] of access.roles) {
		if (member !== undefined || access.manage === null) continue
		add(`role ${role}`, all(global, [access.manage, ...needed(role)]), { role, where: 'application-wide', everywhere: null })
	}
	return given
}

/** The roles that `after` lets its holder give and `before` does not, or only until sooner. */
export function newlyGivable(access: IamAppAccess, before: readonly CountedGrant[], after: readonly CountedGrant[]): GivenRole[] {
	const had = givable(access, before)
	const has = givable(access, after)
	const endIn = (of: ReadonlyMap<string, Given>, key: string | null): End => (key === null ? undefined : of.get(key)?.until)
	return [...has].flatMap(([key, { role, where, until, everywhere, invitation }]) => {
		const was = latest([endIn(had, key), endIn(had, everywhere)])
		if (ends(until) <= ends(was) || (everywhere !== null && ends(until) <= ends(endIn(has, everywhere)))) return []
		const { permissions = [], via } = access.roles.get(role) ?? {}
		const through = Object.entries(via ?? {}).flatMap(([relation, actions]) => actions.map((action) => `${action} through ${relation}`))
		return [{
			key,
			given: {
				role,
				where,
				...(invitation === undefined ? {} : { invitation }),
				until,
				...(was === undefined ? {} : { longer: true as const }),
				may: [...permissions, ...through].sort(),
				further: (roleGives(access, role).mayGive ?? []).map((next) => next.role).filter((next) => isGiven(access, next)),
			},
		}]
	}).sort((a, b) => (a.key < b.key ? -1 : 1)).map(({ given }) => given)
}
