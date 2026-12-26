import { createPage, Link } from '@buzola/router'
import type { PrincipalListItem } from '@fabrika/iam-contract'
import { useState } from 'react'
import { api } from '../../../access/lib/api'
import { Icon } from '../../../components/Icon'
import { QuerySearch } from '../../../components/QuerySearch'
import { reloadable } from '../../../components/Reloadable'
import { Chip, PrincipalStatus } from '../../../components/Status'
import { EmptyState, Table } from '../../../components/Table'
import { When } from '../../../components/When'
import type { QueryLanguage } from '../../../lib/query-search'

// People. A service principal is a machine with a key, so it is listed where that key is managed
// (Credentials) instead of sharing this page behind a type filter: `GET /api-keys` returns every
// service principal, so narrowing this page to users hides nothing.

/** The list filters in the browser: a lifecycle state, and words matched against name, email and external id. */
const USERS_QUERY: QueryLanguage<'status'> = {
	qualifiers: [{ key: 'status', name: 'status', values: ['active', 'invited', 'disabled'] }],
	freeText: true,
}

/**
 * The users the list shows: a status filter and words against name, e-mail and external id. Only the unfiltered list
 * leaves disabled accounts out (unless `showDisabled` is on): someone who searches for a person finds them, disabled
 * or not, rather than "No users match".
 */
export function visibleUsers(
	users: readonly PrincipalListItem[],
	{ status, query, showDisabled }: { status: string; query: string; showDisabled: boolean },
): PrincipalListItem[] {
	const q = query.trim().toLowerCase()
	return users.filter((user) => {
		if (status !== '' && user.status !== status) return false
		if (q === '') return status !== '' || showDisabled || user.status !== 'disabled'
		return [user.label, user.email, user.externalId].some((value) => value !== null && value.toLowerCase().includes(q))
	})
}

export default createPage()
	.loader(async () => {
		const principals = await api.principals.list({ type: 'user' })
		return { users: principals.items }
	})
	.route('/access/users')
	.render(reloadable(({ data }) => {
		const [status, setStatus] = useState('')
		const [query, setQuery] = useState('')
		const [showDisabled, setShowDisabled] = useState(false)

		const shown = visibleUsers(data.users, { status, query, showDisabled })
		const disabled = data.users.filter((user) => user.status === 'disabled').length

		return (
			<>
				<div className="page-head">
					<div className="page-head-row">
						<div>
							<h1>Users</h1>
							<p className="hint">
								People who can sign in. Inviting one pre-creates them so you can grant a role before their first login; the IdP fills in the rest.
							</p>
						</div>
						<Link to="access/users/new" className="btn primary">
							<Icon name="plus" />
							Invite user
						</Link>
					</div>
				</div>

				<QuerySearch
					id="users-search"
					language={USERS_QUERY}
					label="Search"
					filters={{ status: status || undefined }}
					text={query}
					onApply={(filters, text) => {
						setStatus(filters.status ?? '')
						setQuery(text)
					}}
					placeholder="status:invited ada"
					live
					aside={`${shown.length} of ${data.users.length}`}
				/>
				{/* A disabled account is kept, not gone: hidden from the unfiltered list, one click away. A filter or a search shows it. */}
				{disabled > 0 && status === '' && query.trim() === '' && (
					<p className="hint">
						<button type="button" className="link-btn" aria-pressed={showDisabled} onClick={() => setShowDisabled((value) => !value)}>
							{showDisabled ? `Hide ${disabled} disabled` : `Show ${disabled} disabled`}
						</button>
					</p>
				)}

				{/* The page head already carries the filled Invite button, so this repeat of it stays outline. */}
				<Table
					colSpan={3}
					isEmpty={shown.length === 0}
					empty={data.users.length === 0
						? (
							<EmptyState
								title="Nobody has been invited yet"
								body="Whoever is listed in IAM_BOOTSTRAP_ADMINS can already sign in; everyone else needs an invite or a group mapping."
								action={<Link to="access/users/new" className="btn small">Invite the first user</Link>}
							/>
						)
						: <EmptyState title="No users match" body="Try a different status or search term." />}
					head={
						<tr>
							<th className="grow">User</th>
							<th>Status</th>
							<th>Created</th>
						</tr>
					}
				>
					{shown.map((user) => (
						<tr key={user.id} className="row-link">
							<td>
								<Link to="access/users/detail" params={{ id: user.id }} className="row-link-target">{user.label}</Link>
								{user.affiliation === 'external' && (
									<>
										{' '}
										<Chip title="A person from outside the organization, who holds only roles its application declares external">external</Chip>
									</>
								)}
								{/* An invited user's label is the address: said once. The external id is on the person's page. */}
								{user.email !== null && user.email.toLowerCase() !== user.label.toLowerCase() && (
									<div className="muted small row-link-lift">{user.email}</div>
								)}
							</td>
							<td>
								<button type="button" className="filter-value" title="Filter to this status" onClick={() => setStatus(user.status)}>
									<PrincipalStatus status={user.status} />
								</button>
							</td>
							<td className="muted small nowrap">
								<When at={user.createdAt} />
							</td>
						</tr>
					))}
				</Table>
			</>
		)
	}))
