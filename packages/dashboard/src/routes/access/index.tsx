import { createPage, Link } from '@buzola/router'
import type { ApiKeyDto, AuditEventDto, PrincipalListItem, ShareLinkListItem } from '@fabrika/iam-contract'
import { api } from '../../access/lib/api'
import { type AppNames, appText, useAppNames } from '../../access/lib/app-names'
import { actorIdsToResolve, auditActorLabel, resolveActors } from '../../access/lib/audit-actors'
import { auditActionLabel, resourceTypeLabel } from '../../access/lib/audit-labels'
import { shareLinkState } from '../../access/lib/format'
import { Icon } from '../../components/Icon'
import { Reading } from '../../components/Reading'
import { reloadable } from '../../components/Reloadable'
import { Chip, principalLamp, Status, StatusLamp } from '../../components/Status'
import { EmptyState } from '../../components/Table'
import { Expires } from '../../components/When'
import { fmtAgo, fmtDate } from '../../lib/format'
import { recentAuditChanges } from '../../lib/iam'

// The access plane on one screen: who can get in, what can get in without a person, what is about to
// lapse, and what changed. The console's landing page reports both planes but only has room for four
// gauges of this one; this is where the access half is actually read.
//
// Composed from the list endpoints that already exist. There is no aggregate endpoint and this page
// does not justify inventing one. The four reads are small and run in parallel.

const DAY = 86_400
const WEEK = 7 * DAY
/** An invite nobody claimed in two weeks is either forgotten or the address is wrong. */
const STALE_INVITE = 14 * DAY
/** Enough recent changes to fill the feed and count the last day's. */
const AUDIT_CHANGES = 100
const RECENT_CHANGES = 7

export default createPage()
	.loader(async () => {
		const [users, apiKeys, shareLinks, audit] = await Promise.all([
			api.principals.list({ type: 'user' }),
			api.apiKeys.list({}),
			api.shareLinks.list({}),
			// The same read of the log's changes as the console overview, so the two pages never disagree about them.
			recentAuditChanges(AUDIT_CHANGES),
		])
		// That read is quiet, made for the console overview where IAM is optional. Here IAM is the page, so a log it did
		// not answer is the page's error, never an empty log that reads as "nothing changed".
		if (audit === null) throw new Error('The audit log could not be read.')
		const actors = await resolveActors(actorIdsToResolve(audit.slice(0, RECENT_CHANGES)), (principalId) => api.principals.get({ principalId }))
		return { users: users.items, apiKeys: apiKeys.items, shareLinks: shareLinks.items, audit, actors }
	})
	.route('/access')
	.render(reloadable(({ data }) => {
		const { users, apiKeys, shareLinks, audit } = data
		const now = Math.floor(Date.now() / 1000)
		const names = useAppNames()

		const activeUsers = users.filter((user) => user.status === 'active')
		const invited = users.filter((user) => user.status === 'invited')
		const disabled = users.filter((user) => user.status === 'disabled')
		const activeKeys = apiKeys.filter((key) => key.status === 'active')
		const liveLinks = shareLinks.filter((link) => shareLinkState(link) === 'active')
		const changesToday = audit.filter((event) => event.createdAt >= now - DAY).length

		const lapsing = [...expiringKeys(apiKeys, now), ...expiringLinks(shareLinks, now)]
		const dangling = apiKeys.filter((key) => key.grants.some((grant) => grant.dangling))
		const stale = invited.filter((user) => now - user.createdAt > STALE_INVITE)
		const attention = lapsing.length + dangling.length + stale.length

		return (
			<>
				<div className="page-head">
					<div className="page-head-row">
						<div>
							<h1>Access overview</h1>
							<p className="hint">Who and what can reach this installation, what is about to lapse, and what changed.</p>
						</div>
						<Link to="access/users/new" className="btn primary">
							<Icon name="plus" />
							Invite user
						</Link>
					</div>
				</div>

				<div className="instrument-cluster">
					<div className="instrument">
						<Reading
							label="Users"
							value={
								<>
									{activeUsers.length}
									<small>/ {users.length}</small>
								</>
							}
							note={users.length === 0
								? <Status lamp="idle">nobody invited</Status>
								: invited.length > 0
								? <Status lamp="run">{invited.length} awaiting first sign-in</Status>
								: <Status lamp="ok">{disabled.length > 0 ? `${disabled.length} disabled` : 'all signed in'}</Status>}
						/>
					</div>
					<div className="instrument">
						<Reading
							label="API keys"
							value={
								<>
									{activeKeys.length}
									<small>/ {apiKeys.length}</small>
								</>
							}
							note={
								<Status lamp={apiKeys.length === 0 ? 'idle' : 'ok'}>
									{apiKeys.length === 0
										? 'none provisioned'
										: apiKeys.length - activeKeys.length > 0
										? `${apiKeys.length - activeKeys.length} revoked`
										: 'machines with a name'}
								</Status>
							}
						/>
					</div>
					<div className="instrument">
						<Reading
							label="Share links"
							value={
								<>
									{liveLinks.length}
									<small>/ {shareLinks.length}</small>
								</>
							}
							note={
								<Status lamp={liveLinks.length === 0 ? 'idle' : 'ok'}>
									{liveLinks.length === 0 ? 'none in circulation' : 'anonymous, revocable'}
								</Status>
							}
						/>
					</div>
					<div className="instrument">
						<Reading label="Changes · 24 h" value={changesToday} note={<Status lamp={changesToday > 0 ? 'ok' : 'idle'}>audited writes</Status>} />
					</div>
				</div>

				<div className="board">
					<div className="board-col">
						<section className="card">
							<div className="card-head">
								<Icon name="history" size={15} />
								<h2>Recent changes</h2>
								<span className="spacer" />
								<Link to="access/audit" className="card-link">
									Audit
									<Icon name="chevron-right" size={13} />
								</Link>
							</div>
							<div className="card-body flush">
								{audit.length === 0
									? (
										<EmptyState
											title="No recorded changes yet"
											body="Invites, grants and revocations show here. Reads of the admin API are in the audit log, not in this list."
										/>
									)
									: (
										<div className="feed">
											{audit.slice(0, RECENT_CHANGES).map((event) => <AuditRow key={event.id} event={event} actors={data.actors} />)}
										</div>
									)}
							</div>
						</section>

						<section className="card">
							<div className="card-head">
								<Icon name="users" size={15} />
								<h2>Users</h2>
								<span className="spacer" />
								<Link to="access/users" className="card-link">
									All
									<Icon name="chevron-right" size={13} />
								</Link>
							</div>
							<div className="card-body flush">
								{users.length === 0
									? (
										<EmptyState
											title="Nobody invited yet"
											body="Bootstrap admins can already sign in; everyone else needs an invite or a group mapping."
											action={<Link to="access/users/new" className="btn small">Invite the first user</Link>}
										/>
									)
									: (
										<div className="feed">
											{[...users].sort(byRecency).slice(0, 6).map((user) => (
												<Link key={user.id} to="access/users/detail" params={{ id: user.id }} className="feed-row">
													<StatusLamp lamp={principalLamp(user.status)} />
													<span className="feed-main">
														<span className="feed-title">
															<span className="truncate">{user.label}</span>
														</span>
														<span className="feed-meta">
															<span className="truncate">{secondaryIdentity(user)}</span>
														</span>
													</span>
													<span className="feed-side">
														<strong>{fmtAgo(user.createdAt)}</strong>
													</span>
												</Link>
											))}
										</div>
									)}
							</div>
						</section>
					</div>

					<div className="board-col">
						{attention > 0 && (
							<section className="card">
								<div className="card-head">
									<Icon name="alert" size={15} />
									<h2>Needs attention</h2>
								</div>
								<div className="card-body flush">
									<div className="feed">
										{dangling.map((key) => (
											<Link key={key.principalId} to="access/credentials" className="feed-row">
												<StatusLamp lamp="stop" />
												<span className="feed-main">
													<span className="feed-title">
														<span className="truncate">{key.label}</span>
													</span>
													<span className="feed-meta">grants a role that no longer exists, so it resolves to zero permissions</span>
												</span>
											</Link>
										))}
										{lapsing.map((item) => (
											<Link key={item.key} to="access/credentials" className="feed-row">
												<StatusLamp lamp="run" />
												<span className="feed-main">
													<span className="feed-title">
														<span className="truncate">{item.label}</span>
														<Chip>{item.kind}</Chip>
													</span>
													<span className="feed-meta">expires {fmtDate(item.expiresAt)}</span>
												</span>
												<span className="feed-side">
													<strong>{inDays(item.expiresAt, now)}</strong>
												</span>
											</Link>
										))}
										{stale.map((user) => (
											<Link key={user.id} to="access/users/detail" params={{ id: user.id }} className="feed-row">
												<StatusLamp lamp="idle" />
												<span className="feed-main">
													<span className="feed-title">
														<span className="truncate">{user.label}</span>
													</span>
													<span className="feed-meta">invited {fmtAgo(user.createdAt)} and has never signed in</span>
												</span>
											</Link>
										))}
									</div>
								</div>
							</section>
						)}

						<section className="card">
							<div className="card-head">
								<Icon name="key" size={15} />
								<h2>Credentials</h2>
								<span className="spacer" />
								<Link to="access/credentials" className="card-link">
									All
									<Icon name="chevron-right" size={13} />
								</Link>
							</div>
							<div className="card-body flush">
								{apiKeys.length === 0 && shareLinks.length === 0
									? (
										<EmptyState
											title="No machine credentials"
											body="An API key names a service in the audit trail; a share link hands out a slice of what you hold."
											action={<Link to="access/credentials/keys/new" className="btn small">Provision a key</Link>}
										/>
									)
									: (
										<div className="feed">
											{apiKeys.slice(0, 4).map((key) => (
												<Link key={key.principalId} to="access/credentials" className="feed-row">
													<StatusLamp lamp={principalLamp(key.status)} />
													<span className="feed-main">
														<span className="feed-title">
															<span className="truncate">{key.label}</span>
															<Chip>API key</Chip>
														</span>
														<span className="feed-meta">
															<span className="truncate">{authorizationLabel(key, names)}</span>
														</span>
													</span>
												</Link>
											))}
											{liveLinks.slice(0, 3).map((link) => (
												<Link key={link.id} to="access/credentials" className="feed-row">
													<StatusLamp lamp="ok" />
													<span className="feed-main">
														<span className="feed-title">
															<span className="truncate">{link.label ?? 'unlabelled'}</span>
															<Chip>share link</Chip>
														</span>
														<span className="feed-meta">
															{link.grants.length} grant{link.grants.length === 1 ? '' : 's'}
															<span className="dot-sep">
																<Expires at={link.expiresAt} />
															</span>
														</span>
													</span>
												</Link>
											))}
										</div>
									)}
							</div>
						</section>
					</div>
				</div>
			</>
		)
	}))

/** An invited user's label IS their email, so the second line has to say something else. */
function secondaryIdentity(user: PrincipalListItem): string {
	const label = user.label.toLowerCase()
	if (user.email !== null && user.email.toLowerCase() !== label) return user.email
	if (user.externalId !== null && user.externalId.toLowerCase() !== label) return user.externalId
	// Never the id: a UUID tells a reader nothing the name above did not.
	return user.status === 'invited' ? 'Invited, not signed in yet' : user.status === 'disabled' ? 'Disabled' : ''
}

/** Newest first: an overview reports what just happened, not what has been there longest. */
function byRecency(a: PrincipalListItem, b: PrincipalListItem): number {
	return b.createdAt - a.createdAt
}

interface Lapsing {
	key: string
	kind: 'API key' | 'share link'
	label: string
	expiresAt: number
}

function expiringKeys(apiKeys: ApiKeyDto[], now: number): Lapsing[] {
	const out: Lapsing[] = []
	for (const key of apiKeys) {
		if (key.status !== 'active') continue
		const soonest = key.grants
			.map((grant) => grant.expiresAt)
			.filter((expiry): expiry is number => expiry !== null && expiry > now && expiry - now < WEEK)
			.sort((a, b) => a - b)[0]
		if (soonest !== undefined) out.push({ key: `key:${key.principalId}`, kind: 'API key', label: key.label, expiresAt: soonest })
	}
	return out
}

function expiringLinks(shareLinks: ShareLinkListItem[], now: number): Lapsing[] {
	const out: Lapsing[] = []
	for (const link of shareLinks) {
		if (shareLinkState(link) !== 'active') continue
		if (link.expiresAt === null || link.expiresAt - now >= WEEK) continue
		out.push({ key: `link:${link.id}`, kind: 'share link', label: link.label ?? 'unlabelled', expiresAt: link.expiresAt })
	}
	return out
}

function inDays(expiresAt: number, now: number): string {
	const hours = Math.max(0, Math.floor((expiresAt - now) / 3600))
	return hours < 48 ? `in ${hours}h` : `in ${Math.floor(hours / 24)}d`
}

/** One line of what a key may do; the detail lives on the credentials page. */
function authorizationLabel(key: ApiKeyDto, names: AppNames): string {
	if (key.grants.length === 0) return 'no grants'
	const first = key.grants[0]
	if (first === undefined) return 'no grants'
	const what = first.roleKey ?? (first.permissions ?? []).join(', ')
	const where = first.app === null ? 'all apps' : appText(names, first.app)
	return key.grants.length === 1 ? `${what} on ${where}` : `${what} on ${where} + ${key.grants.length - 1} more`
}

function AuditRow({ event, actors }: { event: AuditEventDto; actors: ReadonlyMap<string, PrincipalListItem> }) {
	return (
		<Link to="access/audit" params={{ requestId: event.requestId }} className="feed-row">
			<span className="feed-main">
				<span className="feed-title">
					<span className="truncate" title={event.action}>{auditActionLabel(event.action, event.metadata)}</span>
				</span>
				<span className="feed-meta">
					<span className="truncate">{auditActorLabel(event, actors)}</span>
					<span className="dot-sep" title={event.resourceType}>
						{resourceTypeLabel(event.resourceType)}
					</span>
				</span>
			</span>
			<span className="feed-side">
				<strong>{fmtAgo(event.createdAt)}</strong>
			</span>
		</Link>
	)
}
