// A person's linked GitHub account (ADR-0083): whose review may count as approval evidence. Control proves the account
// through its GitHub App's user authorization and writes the link with the provisioning key; a person's own token never
// claims a GitHub account, so every procedure here is the provisioning key's alone.

import {
	GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR,
	GITHUB_ACCOUNT_NOT_A_PERSON_ERROR,
	type GitHubAccountDto,
	type GitHubAccountOfResponse,
	type GitHubReviewerDto,
	type GitHubReviewersRequest,
	type LinkGitHubAccountRequest,
	type ListResponse,
	type OkResponse,
	type PrincipalIdInput,
} from '@fabrika/iam-contract'
import { PROVISIONING_ADMIN_ID } from '../auth'
import type { GitHubAccountRow, PrincipalRow } from '../db'
import { unixNow } from '../repositories/sql'
import { resolvePermissionsAt } from '../resolve'
import { type AdminContext, adminEvent, fail } from './context'

const LINKED_ELSEWHERE = 'this GitHub account is linked to another person; they unlink it first'
const NOT_A_PERSON = 'only an enabled person links a GitHub account'

function requireProvisioningKey(c: AdminContext): void {
	if (c.admin.id !== PROVISIONING_ADMIN_ID) fail(403, "only Control manages a person's GitHub account, with the provisioning key")
}

const isEnabledPerson = (principal: PrincipalRow): boolean => principal.type === 'user' && principal.disabled_at === null

function toGitHubAccountDto(row: GitHubAccountRow): GitHubAccountDto {
	return { principalId: row.principal_id, githubUserId: row.github_user_id, login: row.login, linkedAt: row.linked_at }
}

/** Link a GitHub account Control proved to a person, replacing the person's previous link. */
export async function linkGitHubAccountUseCase(c: AdminContext, input: LinkGitHubAccountRequest): Promise<GitHubAccountDto> {
	requireProvisioningKey(c)
	const principal = await c.services.repositories.principals.getPrincipalById(input.principalId)
	if (principal === null) return fail(404, 'principal not found')
	if (!isEnabledPerson(principal)) return fail(409, NOT_A_PERSON, GITHUB_ACCOUNT_NOT_A_PERSON_ERROR)
	const linked = await c.services.repositories.githubAccounts.link(
		principal.id,
		input.githubUserId,
		input.login,
		unixNow(),
		adminEvent(c, {
			action: 'iam.github_account.link',
			resourceType: 'principal',
			resourceId: principal.id,
			metadata: { githubUserId: input.githubUserId, login: input.login },
		}),
	)
	if (linked === 'linked_elsewhere') return fail(409, LINKED_ELSEWHERE, GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR)
	if (linked === 'not_a_person') return fail(409, NOT_A_PERSON, GITHUB_ACCOUNT_NOT_A_PERSON_ERROR)
	return toGitHubAccountDto(linked)
}

/** Remove a person's link; removing none is not an error. */
export async function unlinkGitHubAccountUseCase(c: AdminContext, input: PrincipalIdInput): Promise<OkResponse> {
	requireProvisioningKey(c)
	await c.services.repositories.githubAccounts.unlink(input.principalId, (account) =>
		adminEvent(c, {
			action: 'iam.github_account.unlink',
			resourceType: 'principal',
			resourceId: input.principalId,
			metadata: { githubUserId: account.github_user_id, login: account.login },
		}))
	return { ok: true }
}

export async function gitHubAccountOfUseCase(c: AdminContext, input: PrincipalIdInput): Promise<GitHubAccountOfResponse> {
	requireProvisioningKey(c)
	const account = await c.services.repositories.githubAccounts.get(input.principalId)
	return { account: account === null ? null : toGitHubAccountDto(account) }
}

/**
 * The people behind GitHub accounts and their permissions at `app`, resolved as a mint there would resolve them. An
 * account linked to nobody, or to a principal that is no enabled person, is left out.
 */
export async function gitHubReviewersUseCase(c: AdminContext, input: GitHubReviewersRequest): Promise<ListResponse<GitHubReviewerDto>> {
	requireProvisioningKey(c)
	const { githubAccounts, principals } = c.services.repositories
	const items: GitHubReviewerDto[] = []
	for (const account of await githubAccounts.byGitHubUserIds(input.githubUserIds)) {
		const principal = await principals.getPrincipalById(account.principal_id)
		if (principal === null || !isEnabledPerson(principal)) continue
		items.push({
			githubUserId: account.github_user_id,
			principalId: principal.id,
			label: principal.label,
			permissions: await resolvePermissionsAt(c.services, principal, input.app),
		})
	}
	return { items }
}
