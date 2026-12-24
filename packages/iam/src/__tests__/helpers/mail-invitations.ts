// An installation where people sign in by mail, with an application whose workspaces invite partners by address.

import type { AppSchema, InvitationOptions, Scope } from '@fabrika/auth-core'
import type { EmailMessage } from '@fabrika/email'
import { uuidv7 } from '@fabrika/platform'
import { handleAdmin } from '../../admin/router'
import type { InvitationRow, PrincipalRow } from '../../db'
import { assignMember, createScope, requestDelegation } from '../../membership'
import { hashToken } from '../../secret'
import type { Services } from '../../services'
import { adminTokenFor } from './harness'
import { APP, type Browser, ISSUER, type MailEngine, mailWorld, type MailWorldOptions } from './mail-sign-in'
import { CALLER_ENV, CREATE_ENDPOINT, INVITE_ENDPOINT, mintedToken, ONBOARDING_SCHEMA, PendingWork } from './membership'

export const APP_NAME = 'Notes'
export const INVITATIONS_SCHEMA: AppSchema = { ...ONBOARDING_SCHEMA, displayName: APP_NAME, locale: 'en' }

/** The one-time token of an invitation mail. Throws for a mail that is none. */
export function readInvitation(message: EmailMessage | undefined): string {
	const token = /https:\/\/iam\.example\.test\/auth\/invitations\/accept\S*#token=([A-Za-z0-9_-]{43})/.exec(message?.text ?? '')?.[1]
	if (token === undefined) throw new Error(`no invitation in the mail '${message?.subject}'`)
	return token
}

export type InvitationWorld = Awaited<ReturnType<typeof invitationWorld>>

export async function invitationWorld(engine: MailEngine, options: MailWorldOptions = {}) {
	const world = await mailWorld(engine, options)
	const { repositories, services } = world
	const work = new PendingWork()
	const admin = await repositories.principals.createUser(`sub-${uuidv7()}`, `admin-${uuidv7()}@example.test`)
	await repositories.grants.createGrant({ principalId: admin.id, roleKey: 'admin' })
	const bearer = await adminTokenFor(repositories, admin.id, { issuer: ISSUER })
	const reconcile = async (schema: AppSchema) => {
		const response = await handleAdmin(
			new Request(`${ISSUER}/admin/apps/${APP}/schema`, {
				method: 'PUT',
				headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
				body: JSON.stringify(schema),
			}),
			services,
			CALLER_ENV,
			work,
		)
		if (response.status !== 200) throw new Error(`schema refused: ${await response.text()}`)
	}
	await reconcile(INVITATIONS_SCHEMA)

	const delegated = async (person: PrincipalRow, endpoint: string) => {
		const base = { app: APP, credential: await mintedToken(services, person, APP), requestId: uuidv7() }
		const grant = await requestDelegation(services, CALLER_ENV, work, { ...base, endpoint })
		if (!grant.ok) throw new Error(`no delegation: ${grant.reason}`)
		return { ...base, delegation: grant.grant }
	}
	const inviter = async (): Promise<PrincipalRow> => {
		const person = await repositories.principals.createUser(`sub-${uuidv7()}`, `owner-${uuidv7()}@example.test`)
		await repositories.grants.createGrant({ principalId: person.id, app: APP, roleKey: 'starter' })
		return person
	}
	const owner = await inviter()
	const workspace = async (by: PrincipalRow = owner): Promise<Scope> => {
		const created = await createScope(services, CALLER_ENV, work, { ...(await delegated(by, CREATE_ENDPOINT)), dimension: 'workspace' })
		if (!created.ok) throw new Error(`no workspace: ${created.reason}`)
		return created.scope
	}
	const scope = await workspace()

	return {
		...world,
		reconcile,
		owner,
		scope,
		workspace,
		/** An address nobody here holds. */
		address: () => `newcomer-${uuidv7()}@partner.test`,
		/** Invite an address and return the link's token with the stored invitation. */
		async invite(
			email: string,
			invitation: InvitationOptions = {},
			as: { readonly services?: Services; readonly scope?: Scope; readonly role?: string } = {},
		): Promise<{ token: string; row: InvitationRow }> {
			const result = await assignMember(as.services ?? services, CALLER_ENV, work, {
				...(await delegated(owner, INVITE_ENDPOINT)),
				scope: as.scope ?? scope,
				role: as.role ?? 'partner',
				member: { email },
				invitation,
			})
			if (!result.ok || !('invited' in result)) throw new Error(`no invitation: ${JSON.stringify(result)}`)
			const token = readInvitation(world.outbox.to(email).at(-1))
			const row = await repositories.membership.getInvitationByHash(await hashToken(token))
			if (row === null) throw new Error('no invitation row')
			return { token, row }
		},
		async invitation(id: string): Promise<InvitationRow> {
			const row = await repositories.membership.getInvitationById(id)
			if (row === null) throw new Error('no invitation row')
			return row
		},
		/** The inviter may no longer give the role. */
		dismissInviter: () => world.db.prepare('DELETE FROM grants WHERE principal_id = ?').bind(owner.id).run(),
		personAt: (email: string) => repositories.principals.getUserByEmail(email),
		/** The roles a principal holds in the workspace. */
		roles: async (principalId: string): Promise<unknown[]> =>
			(await world.rows('SELECT role_key FROM grants WHERE principal_id = ? AND scope_value = ?', principalId, scope.value)).map((row) =>
				row['role_key']
			),
	}
}

export function openInvitation(browser: Browser): Promise<Response> {
	return browser.send(`/auth/invitations/accept?app=${APP}`)
}

export function inspectInvitation(browser: Browser, token: string): Promise<Response> {
	return browser.send(`/auth/invitations/inspect?app=${APP}`, { token })
}

export function enterInvitation(browser: Browser, token: string, fields: Record<string, string> = {}): Promise<Response> {
	return browser.send(`/auth/invitations/accept?app=${APP}`, { token, ...fields })
}
