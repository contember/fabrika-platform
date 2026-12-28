import { createPage, Link, useNavigate } from '@buzola/router'
import type { CreateGrantRequest, GrantRequestDto, InviteRequest } from '@fabrika/iam-contract'
import { useState } from 'react'
import { GrantComposer, useGrantComposerState } from '../../../access/components/GrantComposer'
import { grantTargets, useAdministration } from '../../../access/lib/administration'
import { api } from '../../../access/lib/api'
import { parseDateTimeLocal } from '../../../access/lib/format'
import { Icon } from '../../../components/Icon'
import { PendingGrantNotice, pendingOf } from '../../../components/PendingGrant'
import { reloadable } from '../../../components/Reloadable'
import { ApiError } from '../../../lib/api'

/**
 * Pre-create an invited user, optionally with their first grant. Its own page because the optional
 * grant turns this from one field into a full composer, and a form that changes size under you inside
 * a list is worse than a page you navigated to on purpose.
 */
export default createPage()
	.loader(async () => {
		const [apps, emailSignIn] = await Promise.all([api.apps.list(), api.emailSignIn.get()])
		return { apps: apps.items, emailSignIn }
	})
	.route('/access/users/new')
	.render(reloadable(({ data }) => {
		const navigate = useNavigate()
		const [email, setEmail] = useState('')
		const [external, setExternal] = useState(false)
		/** Null until chosen: on for an external person, who has no organization sign-in, off for one of the organization. */
		const [chosenByEmail, setByEmail] = useState<boolean | null>(null)
		const [withGrant, setWithGrant] = useState(false)
		const composer = useGrantComposerState()
		const targets = grantTargets(data.apps, useAdministration())
		const [expiry, setExpiry] = useState('')
		const [busy, setBusy] = useState(false)
		const [error, setError] = useState<string | null>(null)
		const offersEmail = data.emailSignIn.enabled && (external || data.emailSignIn.audience === 'everyone')
		const byEmail = offersEmail && (chosenByEmail ?? external)
		const [pending, setPending] = useState<{ userId: string; request: GrantRequestDto } | null>(null)

		async function submit(e: React.FormEvent) {
			e.preventDefault()
			setError(null)

			let authorization: ReturnType<typeof composer.build> | null = null
			if (withGrant) {
				try {
					authorization = composer.build()
				} catch (cause) {
					setError(cause instanceof Error ? cause.message : 'Complete the grant, or uncheck "also grant a role".')
					return
				}
			}

			setBusy(true)
			try {
				const invited = await api.principals.invite(
					{ email, affiliation: external ? 'external' : 'internal', ...(byEmail ? { emailSignIn: true } : {}) } satisfies InviteRequest,
				)
				if (authorization !== null) {
					const body: CreateGrantRequest = {
						principalId: invited.id,
						...authorization,
						expiresAt: parseDateTimeLocal(expiry),
					}
					const request = pendingOf(await api.grants.create(body))
					if (request !== null) {
						setPending({ userId: invited.id, request })
						setBusy(false)
						return
					}
				}
				navigate('access/users/detail', { params: { id: invited.id } })
			} catch (cause) {
				setError(cause instanceof ApiError ? cause.message : 'Invite failed.')
				setBusy(false)
			}
		}

		return (
			<>
				<div className="page-head">
					<Link to="access/users" className="back-link">
						<Icon name="chevron-left" size={14} />
						All users
					</Link>
					<h1>Invite user</h1>
					<p className="hint">
						Pre-creates the user so you can grant a role before their first login. After creation, their Sign-in tab lets you send a password setup link or
						a sign-in link, where the installation offers them.
					</p>
				</div>

				<form className="panel form" onSubmit={submit}>
					<label>
						Email
						<input
							type="email"
							required
							value={email}
							onChange={(e) => setEmail(e.target.value)}
							placeholder="person@example.com"
							autoFocus
						/>
						<span className="hint">Used for OIDC identity matching and password enrollment. Inviting does not enable password login.</span>
					</label>
					<label className="checkbox">
						<input type="checkbox" checked={external} onChange={(e) => setExternal(e.target.checked)} />
						External person, from outside the organization
					</label>
					{external && (
						<p className="hint">
							An external user holds only roles an application declares external, and OIDC never claims the account. They sign in by password
							{data.emailSignIn.enabled ? ', or by e-mail' : ''}.
						</p>
					)}
					{offersEmail && (
						<label className="checkbox">
							<input type="checkbox" checked={byEmail} onChange={(e) => setByEmail(e.target.checked)} />
							Let them sign in with a link or a code from their mailbox
						</label>
					)}
					<label className="checkbox">
						<input type="checkbox" checked={withGrant} onChange={(e) => setWithGrant(e.target.checked)} />
						Also grant a role now
					</label>
					{withGrant && (
						<div className="nested">
							<GrantComposer apps={targets.apps} crossApp={targets.crossApp} state={composer} idPrefix="invite" expiry={expiry} onExpiryChange={setExpiry} />
						</div>
					)}
					{error && <p className="error-text" role="alert">{error}</p>}
					{pending && (
						<>
							<PendingGrantNotice request={pending.request} />
							<Link to="access/users/detail" params={{ id: pending.userId }}>Open the invited user</Link>
						</>
					)}
					<div className="form-actions">
						<button type="submit" className="primary" disabled={busy}>{busy ? 'Inviting…' : 'Invite user'}</button>
						<button type="button" onClick={() => navigate('access/users')} disabled={busy}>Cancel</button>
					</div>
				</form>
			</>
		)
	}))
