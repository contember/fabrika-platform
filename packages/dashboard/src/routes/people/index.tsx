import { createPage, Link, useNavigate } from '@buzola/router'
import type { AdministeredAppDto, AppMemberItem, AppPeopleDto } from '@fabrika/iam-contract'
import { type FormEvent, useState } from 'react'
import { RolePicker } from '../../access/components/RolePicker'
import { api } from '../../access/lib/api'
import { fmtScope } from '../../access/lib/format'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Icon } from '../../components/Icon'
import { Modal } from '../../components/Modal'
import { reloadable } from '../../components/Reloadable'
import { SearchField } from '../../components/SearchField'
import { Chip, Status } from '../../components/Status'
import { EmptyState, Table } from '../../components/Table'
import { When } from '../../components/When'
import { ApiError } from '../../lib/api'
import { findMembers, listed, personName, removableRoles, roleName, rolesToChangeInto, SEARCH_FROM } from '../../lib/people'
import { consoleSession } from '../../lib/session'

// The people of the applications the signed-in person administers: whoever holds an application's `members.manage`
// globally grants and revokes its global roles here, without being an IAM administrator. IAM decides and audits each
// change (`appPeople.*`); this page only asks.

export default createPage()
	.params({ app: '?string', after: '?string' })
	.loader(async ({ params }) => {
		const [listing, session] = await Promise.all([api.appPeople.apps(), consoleSession()])
		const apps = listing.items
		const selected = selectedPeopleApp(apps, params.app)
		const people = selected === null
			? null
			: await api.appPeople.list({ app: selected.app, ...(params.after === undefined ? {} : { after: params.after }) })
		return { apps, selected, people, self: session.principal?.id ?? null, administersIam: session.iam !== null && session.iam !== false }
	})
	.route('/people')
	.render(reloadable(({ data, invalidate, params }) => {
		const { apps, selected, people, self, administersIam } = data
		const [adding, setAdding] = useState(false)
		const [notice, setNotice] = useState<Notice | null>(null)
		// A notice speaks of the application it was made in.
		const said = notice !== null && notice.app === selected?.app ? notice : null

		function done(app: string, text: string) {
			setNotice({ app, text })
			invalidate()
		}

		return (
			<>
				<div className="page-head">
					<div className="page-head-row">
						<div>
							<h1>People</h1>
							<p className="hint">
								Who uses the applications you look after, and what each person may do there. You can give a role when you hold everything it allows; a change
								takes effect within five minutes.
							</p>
							{administersIam && (
								<p className="hint">
									You also administer access: invite people and manage every role in <Link to="access/users">Access, Users</Link>.
								</p>
							)}
						</div>
						{selected !== null && selected.roles.length > 0 && (
							<button type="button" className="primary" onClick={() => setAdding(true)}>
								<Icon name="plus" />
								Add person
							</button>
						)}
					</div>
				</div>
				{/* There from the start: a screen reader announces what changes in it, not one that appears. */}
				<div role="status" className={said === null ? undefined : 'notice people-notice'}>{said?.text}</div>
				{selected === null || people === null
					? params.app !== undefined && apps.length > 0
						? (
							<>
								<div className="filters">
									<AppPicker apps={apps} selected={null} />
								</div>
								<EmptyState title={`You do not administer the people of ${params.app}`} body="Choose an application whose people you administer." />
							</>
						)
						: (
							<EmptyState
								title="You administer no application's people"
								body="An application's own administrator gives its roles here. An IAM administrator grants the role that allows it."
							/>
						)
					: (
						// Keyed, so a search never carries over to another application or page of people.
						<PeopleList
							key={`${selected.app} ${params.after ?? ''}`}
							apps={apps}
							app={selected}
							people={people}
							after={params.after}
							self={self}
							onDone={(text) => done(selected.app, text)}
						/>
					)}
				{adding && selected !== null && (
					<AddPersonDialog
						app={selected}
						members={people?.members ?? []}
						onDone={(text) => done(selected.app, text)}
						onClose={() => setAdding(false)}
					/>
				)}
			</>
		)
	}))

interface Notice {
	readonly app: string
	readonly text: string
}

/**
 * The application a people page shows: the one asked for, else the first. One the caller does not administer is never
 * swapped for another, so a grant made there cannot land on an application the link did not name.
 */
export function selectedPeopleApp<T extends { readonly app: string }>(apps: readonly T[], requested: string | undefined): T | null {
	return requested === undefined ? apps[0] ?? null : apps.find((app) => app.app === requested) ?? null
}

const appTitle = (app: AdministeredAppDto): string => app.displayName ?? app.app

function AppPicker({ apps, selected }: { apps: AdministeredAppDto[]; selected: string | null }) {
	const navigate = useNavigate()
	return (
		<label>
			Application
			<select value={selected ?? ''} onChange={(e) => navigate('people', { params: { app: e.target.value } })}>
				{selected === null && <option value="" disabled>Choose an application</option>}
				{apps.map((app) => <option key={app.app} value={app.app}>{appTitle(app)}</option>)}
			</select>
		</label>
	)
}

function PeopleList(
	{ apps, app, people, after, self, onDone }: {
		apps: AdministeredAppDto[]
		app: AdministeredAppDto
		people: AppPeopleDto
		after: string | undefined
		self: string | null
		onDone: (text: string) => void
	},
) {
	const [query, setQuery] = useState('')
	const [editing, setEditing] = useState<{ act: 'change' | 'remove'; member: AppMemberItem } | null>(null)
	const { members, next } = people
	const paged = next !== null || after !== undefined
	const searchable = paged || members.length >= SEARCH_FROM
	const shown = searchable ? findMembers(app, members, query) : members

	return (
		<>
			<div className="filters">
				{apps.length > 1 ? <AppPicker apps={apps} selected={app.app} /> : <span className="people-app">{appTitle(app)}</span>}
				{searchable && (
					<>
						<SearchField label="Search people" value={query} onChange={setQuery} placeholder="Name, e-mail or role" />
						<span className="count">{`${shown.length} of ${members.length}${paged ? ' on this page' : ''}`}</span>
					</>
				)}
			</div>
			{app.roles.length === 0 && (
				<p className="hint">
					This application has no role you can give: each allows something you do not hold yourself. An IAM administrator gives them.
				</p>
			)}
			<Table
				layout="stack-narrow"
				colSpan={4}
				isEmpty={shown.length === 0}
				empty={members.length === 0
					? <EmptyState title={`Nobody has a role in ${appTitle(app)} yet`} body={app.roles.length === 0 ? undefined : 'Add the first person above.'} />
					: <EmptyState title="Nobody matches" body={paged ? 'The search covers this page of people only.' : 'Try another name, e-mail or role.'} />}
				head={
					<tr>
						<th>Person</th>
						<th className="grow">Roles</th>
						<th>Last sign-in</th>
						<th>
							<span className="sr-only">Actions</span>
						</th>
					</tr>
				}
			>
				{shown.map((member) => (
					<tr key={member.principalId} className="people-row">
						<td className="stack-full">
							{personName(member)}
							{member.principalId === self && <span className="muted">{' (you)'}</span>}
							{member.disabled && (
								<>
									{' '}
									<Chip title="This account cannot sign in">disabled</Chip>
								</>
							)}
							{member.affiliation === 'external' && (
								<>
									{' '}
									<Chip title="A person from outside the organization, who holds only roles its application declares external">external</Chip>
								</>
							)}
							{/* The address is said once when it is the label too. */}
							{member.email !== null && member.email.toLowerCase() !== personName(member).toLowerCase() && <div className="muted small">{member.email}</div>}
						</td>
						<td>
							{member.roles.map((held, index) => (
								<span key={`${held.role}:${held.scope === null ? '' : fmtScope(held.scope)}`}>
									{index > 0 && ', '}
									<span title={held.role}>{roleName(app, held.role)}</span>
									{held.scope !== null && <span className="muted small">{` in ${fmtScope(held.scope)}`}</span>}
								</span>
							))}
						</td>
						<td className="muted small" data-label="Last sign-in">
							{member.lastSignInAt === null
								? <Status lamp="wait" title={`Has not signed in to ${appTitle(app)} yet`}>never</Status>
								: <When at={member.lastSignInAt} />}
						</td>
						<td className="row-actions stack-full">
							{rolesToChangeInto(app, member).length > 0 && (
								<button
									type="button"
									className="small"
									aria-label={`Change role of ${personName(member)}`}
									onClick={() => setEditing({ act: 'change', member })}
								>
									Change role
								</button>
							)}
							{removableRoles(app, member).length > 0 && (
								<button
									type="button"
									className="danger small"
									aria-label={`Remove role of ${personName(member)}`}
									onClick={() => setEditing({ act: 'remove', member })}
								>
									Remove
								</button>
							)}
						</td>
					</tr>
				))}
			</Table>
			{paged && (
				<div className="form-actions people-pages">
					{after !== undefined && <Link to="people" params={{ app: app.app }} className="btn small">First page</Link>}
					{next !== null && <Link to="people" params={{ app: app.app, after: next }} className="btn small">Next page</Link>}
				</div>
			)}
			{editing?.act === 'change' && (
				<ChangeRoleDialog
					app={app}
					member={editing.member}
					isSelf={editing.member.principalId === self}
					onDone={onDone}
					onClose={() => setEditing(null)}
				/>
			)}
			{editing?.act === 'remove' && (
				<RemoveRoleDialog
					app={app}
					member={editing.member}
					isSelf={editing.member.principalId === self}
					onDone={onDone}
					onClose={() => setEditing(null)}
				/>
			)}
		</>
	)
}

function AddPersonDialog(
	{ app, members, onDone, onClose }: { app: AdministeredAppDto; members: AppMemberItem[]; onDone: (text: string) => void; onClose: () => void },
) {
	const [email, setEmail] = useState('')
	// No role is chosen for the person: a quick Add must not give a role nobody picked.
	const [role, setRole] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const address = email.trim()
	const known = address === '' ? undefined : members.find((member) => member.email?.toLowerCase() === address.toLowerCase())

	async function submit(e: FormEvent) {
		e.preventDefault()
		setBusy(true)
		setError(null)
		try {
			const granted = await api.appPeople.grant({ app: app.app, role, email: address })
			const person = known === undefined ? address : personName(known)
			onDone(
				granted.pending !== undefined
					? `Giving ${roleName(app, role)} to ${person} waits for another administrator's approval. Nothing changes until then.`
					: granted.granted
					? `${person} now has ${roleName(app, role)}.`
					: `${person} already has ${roleName(app, role)}.`,
			)
			onClose()
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'The person was not added.')
			setBusy(false)
		}
	}

	return (
		<Modal title={`Add person to ${appTitle(app)}`} onClose={busy ? undefined : onClose}>
			<form className="form" onSubmit={submit}>
				<label>
					E-mail
					<input type="email" required autoFocus autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
					<span className="hint">
						The address they sign in with. They must have signed in here once before, to any application; an IAM administrator invites someone new.
					</span>
				</label>
				<RolePicker roles={app.roles} value={role} onChange={setRole} idPrefix="add-person" />
				{known !== undefined && (
					<p className="hint">
						{`${personName(known)} already has ${
							listed(known.roles.map((held) => roleName(app, held.role)))
						}. This role is added; to replace one, use Change role in the list.`}
					</p>
				)}
				{error !== null && <p className="error-text" role="alert">{error}</p>}
				<div className="modal-actions">
					<button type="button" onClick={onClose} disabled={busy}>Cancel</button>
					<button type="submit" className="primary" disabled={busy || role === ''}>{busy ? 'Adding…' : 'Add person'}</button>
				</div>
			</form>
		</Modal>
	)
}

interface RoleDialogProps {
	app: AdministeredAppDto
	member: AppMemberItem
	isSelf: boolean
	onDone: (text: string) => void
	onClose: () => void
}

/** Which of the person's roles the dialog acts on; asked only when they hold several. */
function HeldRoleField({ app, held, value, onChange }: { app: AdministeredAppDto; held: string[]; value: string; onChange: (role: string) => void }) {
	if (held.length < 2) return null
	return (
		<label>
			Current role
			<select value={value} onChange={(e) => onChange(e.target.value)}>
				{held.map((role) => <option key={role} value={role}>{roleName(app, role)}</option>)}
			</select>
			<span className="hint">The other roles stay as they are.</span>
		</label>
	)
}

const SelfNotice = () => <p className="notice">This is you. You may lose this page, and with it the way to give the role back to yourself.</p>

/** One role for another in one step: IAM replaces it whole (`appPeople.change`), or asks for approval of the whole change. */
function ChangeRoleDialog({ app, member, isSelf, onDone, onClose }: RoleDialogProps) {
	const held = removableRoles(app, member)
	const [from, setFrom] = useState(held[0] ?? '')
	const [to, setTo] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const person = personName(member)

	async function submit(e: FormEvent) {
		e.preventDefault()
		setBusy(true)
		setError(null)
		try {
			const answer = await api.appPeople.change({ app: app.app, principalId: member.principalId, from, to })
			onDone(
				answer.pending === undefined
					? `${person} now has ${roleName(app, to)} instead of ${roleName(app, from)}.`
					: `Changing ${roleName(app, from)} to ${roleName(app, to)} for ${person} waits for another administrator's approval. ${
						roleName(app, from)
					} stays until then.`,
			)
			onClose()
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'The role was not changed.')
			setBusy(false)
		}
	}

	return (
		<Modal title={`Change role of ${person}`} onClose={busy ? undefined : onClose}>
			<form className="form" onSubmit={submit}>
				<HeldRoleField app={app} held={held} value={from} onChange={setFrom} />
				<RolePicker roles={rolesToChangeInto(app, member)} value={to} onChange={setTo} idPrefix="change-role" legend="New role" />
				<p role="status">{to === '' ? `Now ${roleName(app, from)}.` : `${roleName(app, from)} changes to ${roleName(app, to)} in one step.`}</p>
				{isSelf && <SelfNotice />}
				{error !== null && <p className="error-text" role="alert">{error}</p>}
				<div className="modal-actions">
					<button type="button" onClick={onClose} disabled={busy} data-autofocus>Cancel</button>
					<button type="submit" className="primary" disabled={busy || to === ''}>{busy ? 'Changing…' : 'Change role'}</button>
				</div>
			</form>
		</Modal>
	)
}

function RemoveRoleDialog({ app, member, isSelf, onDone, onClose }: RoleDialogProps) {
	const held = removableRoles(app, member)
	const [role, setRole] = useState(held[0] ?? '')
	const person = personName(member)
	const name = roleName(app, role)
	return (
		<ConfirmDialog
			title={`Remove role of ${person}`}
			confirmLabel={`Remove ${name}`}
			body={
				<div className="form">
					<HeldRoleField app={app} held={held} value={role} onChange={setRole} />
					<p>
						{member.roles.length > 1
							? `${person} loses ${name} and keeps the other roles.`
							: `${person} loses ${name}, the only role they hold in ${appTitle(app)}, and disappears from this list.`}
					</p>
					{isSelf && <SelfNotice />}
				</div>
			}
			onConfirm={async () => {
				const revoked = await api.appPeople.revoke({ app: app.app, role, principalId: member.principalId })
				onDone(
					revoked.pending === undefined
						? `${person} no longer has ${name}.`
						: `Taking ${name} from ${person} waits for another administrator's approval. Nothing changes until then.`,
				)
			}}
			onClose={onClose}
		/>
	)
}
