import { createPage, Link, useNavigate } from '@buzola/router'
import type { AppSchemaDto, PolicyDto, RoleDto, UpdatePolicyRequest } from '@fabrika/iam-contract'
import { useState } from 'react'
import { ActionPicker } from '../../../access/components/ActionPicker'
import { Badge } from '../../../access/components/Badge'
import { api } from '../../../access/lib/api'
import { appOptionLabel } from '../../../access/lib/app-names'
import { ConfirmDialog } from '../../../components/ConfirmDialog'
import { Icon } from '../../../components/Icon'
import { reloadable } from '../../../components/Reloadable'
import { EmptyState, Table } from '../../../components/Table'
import { ApiError } from '../../../lib/api'
import { fmtDate } from '../../../lib/format'

// The authorization vocabulary for one app, in the order you read it: what you can grant (roles), what
// the roles are made of (actions), and what a grant can be narrowed to (scope dimensions).
//
// These were three pages (Roles, Policies, Schema) showing overlapping slices of the same thing
// behind three separate app pickers: Roles listed all three origins read-only, Policies re-listed the
// custom ones so they could be edited, Schema re-listed the app ones alongside the catalog. One page,
// one picker, and a custom role is edited where it is listed.

/** A label per role origin, for the reference table's badge. */
const ORIGIN_LABEL: Record<RoleDto['origin'], string> = {
	builtin: 'built-in',
	app: 'app',
	custom: 'policy',
}

/** The address's value for the built-in roles alone; `*` is never an application id. */
export const BUILT_IN_ONLY = '*'

/**
 * The application the page opens on: the one asked for, the built-in roles alone for `BUILT_IN_ONLY`, else the first
 * application, because the built-in roles alone are one row and an application's catalog is what a reader came for.
 */
export function permissionsApp(
	apps: readonly { readonly id: string; readonly installation: boolean }[],
	requested: string | undefined,
): string | null {
	if (requested === BUILT_IN_ONLY) return null
	if (requested !== undefined) return apps.some((candidate) => candidate.id === requested) ? requested : null
	return (apps.find((candidate) => !candidate.installation) ?? apps[0])?.id ?? null
}

export default createPage()
	.params({ app: '?string' })
	.loader(async ({ params }) => {
		const apps = await api.apps.list()
		const app = permissionsApp(apps.items, params.app)
		if (app === null) {
			const roles = await api.roles.list({})
			return { apps: apps.items, app: null, roles: roles.items, policies: [], schema: null }
		}
		const [roles, policies, schema] = await Promise.all([
			api.roles.list({ app }),
			api.policies.list({ app }),
			api.apps.getSchema({ app }),
		])
		return { apps: apps.items, app, roles: roles.items, policies: policies.items, schema }
	})
	.route('/access/permissions')
	.render(reloadable(({ data, invalidate }) => {
		const navigate = useNavigate()
		// `/roles` already returns the custom ones, but flat and read-only. Drop them and render the
		// policy rows instead, which carry what it takes to edit them.
		const declared = data.roles.filter((role) => role.origin !== 'custom')
		const roleCount = declared.length + data.policies.length

		return (
			<>
				<div className="page-head">
					<h1>Permissions</h1>
					<p className="hint">
						Look up what a role lets someone do, and compose a policy when no role fits. Built-in roles hold in every app; each app declares its own roles,
						actions and scopes in its code.
					</p>
				</div>

				<div className="filters">
					<label>
						App
						<select
							value={data.app ?? BUILT_IN_ONLY}
							onChange={(e) => navigate('access/permissions', { params: { app: e.target.value }, replace: true })}
						>
							<option value={BUILT_IN_ONLY}>Built-in only</option>
							{data.apps.map((app) => <option key={app.id} value={app.id}>{appOptionLabel(app)}</option>)}
						</select>
					</label>
					<span className="count">{roleCount} grantable</span>
				</div>

				<section>
					<div className="section-head">
						<Icon name="medal" size={15} />
						<h2>Roles</h2>
						<span className="spacer" />
						{data.app !== null && (
							<Link to="access/permissions/policies/new" params={{ app: data.app }} className="btn small primary">
								<Icon name="plus" size={13} />
								Create policy
							</Link>
						)}
					</div>
					<p className="section-note">Everything a grant can name. A policy is a role you composed here, so it is listed and edited with the rest.</p>
					<Table
						colSpan={4}
						isEmpty={roleCount === 0}
						empty={<EmptyState title="No roles" body="Pick an app above to see the roles its code declares alongside the built-ins." />}
						head={
							<tr>
								<th className="grow">Role</th>
								<th>Origin</th>
								<th className="grow">Permission patterns</th>
								<th />
							</tr>
						}
					>
						{declared.map((role) => (
							<tr key={role.key}>
								<td>
									<strong>{role.name}</strong>
									<div className="muted small">
										<code>{role.key}</code>
									</div>
									{role.description !== undefined && <div className="muted small">{role.description}</div>}
								</td>
								<td>
									<Badge tone="muted">{ORIGIN_LABEL[role.origin]}</Badge>
								</td>
								<td>
									{role.permissions.length === 0
										? <span className="muted">none</span>
										: role.permissions.map((permission) => <code key={permission} className="perm-chip">{permission}</code>)}
								</td>
								<td />
							</tr>
						))}
						{data.app !== null
							&& data.policies.map((policy) => (
								<PolicyRow key={policy.key} app={data.app} policy={policy} actions={data.schema?.actions ?? []} onDone={invalidate} />
							))}
					</Table>
				</section>

				{data.schema === null
					? (
						<div className="empty-panel">
							<EmptyState
								title="Pick an app for its catalog"
								body="Actions and scope dimensions belong to one app's vocabulary. They are declared in its code and reconciled into IAM."
							/>
						</div>
					)
					: (
						<>
							<section>
								<div className="section-head">
									<Icon name="schema" size={15} />
									<h2>Actions</h2>
								</div>
								<p className="section-note">
									The catalog a role's patterns match against, reconciled from the app's code (<code>PUT /admin/apps/:app/schema</code>). Read-only here.
								</p>
								<Table
									colSpan={2}
									isEmpty={data.schema.actions.length === 0 && (data.schema.relationActions ?? []).length === 0}
									empty={<EmptyState title="No actions declared" body="This app has not reconciled a vocabulary yet." />}
									head={
										<tr>
											<th>Action</th>
											<th className="grow">Description</th>
										</tr>
									}
								>
									{data.schema.actions.map((action) => (
										<tr key={action.action}>
											<td>
												<code>{action.action}</code>
											</td>
											<td>
												{action.description ?? <span className="muted">none</span>}
												{action.consent === 'explicit' && <ByNameNote />}
											</td>
										</tr>
									))}
									{(data.schema.relationActions ?? []).map((action) => (
										<tr key={action.action}>
											<td>
												<code>{action.action}</code>
											</td>
											<td>
												{action.description ?? <span className="muted">none</span>}
												<div className="muted small">
													Held through a relation only: no grant, policy or key names it, and an administrator does not hold it.
												</div>
												{action.consent === 'explicit' && <ByNameNote />}
											</td>
										</tr>
									))}
								</Table>
							</section>

							<section>
								<div className="section-head">
									<Icon name="bay" size={15} />
									<h2>Scope dimensions</h2>
								</div>
								<p className="section-note">What a grant can be narrowed to. The values are opaque to IAM: the app owns what they mean.</p>
								<Table
									colSpan={2}
									isEmpty={data.schema.scopes.length === 0}
									empty={<EmptyState title="No scope dimensions declared" body="Every grant for this app is global." />}
									head={
										<tr>
											<th>Dimension</th>
											<th className="grow">Label</th>
										</tr>
									}
								>
									{data.schema.scopes.map((scope) => (
										<tr key={scope.type}>
											<td>
												<code>{scope.type}</code>
											</td>
											<td>{scope.label ?? <span className="muted">none</span>}</td>
										</tr>
									))}
								</Table>
							</section>
						</>
					)}
			</>
		)
	}))

/** An action of the catalog an agent's grant must name (ADR-0109). */
function ByNameNote() {
	return <div className="muted small">An agent holds it only when its person allows it by name.</div>
}

function PolicyRow({ app, policy, actions, onDone }: { app: string; policy: PolicyDto; actions: AppSchemaDto['actions']; onDone: () => void }) {
	const [editing, setEditing] = useState(false)
	const [confirming, setConfirming] = useState(false)
	const [name, setName] = useState(policy.name)
	const [description, setDescription] = useState(policy.description ?? '')
	const [permissions, setPermissions] = useState<string[]>(policy.permissions)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)

	async function save(e: React.FormEvent) {
		e.preventDefault()
		setError(null)
		if (permissions.length === 0) {
			setError('Pick at least one action.')
			return
		}
		setBusy(true)
		try {
			const body: UpdatePolicyRequest = {
				name: name.trim(),
				...(description.trim() === '' ? {} : { description: description.trim() }),
				permissions,
			}
			await api.policies.update({ app, key: policy.key, policy: body })
			setEditing(false)
			onDone()
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'Save failed.')
		} finally {
			setBusy(false)
		}
	}

	async function remove() {
		await api.policies.delete({ app, key: policy.key })
		onDone()
	}

	if (editing) {
		return (
			<tr>
				<td>
					<code>{policy.key}</code>
				</td>
				<td colSpan={3}>
					<form className="inline-edit-form" onSubmit={save}>
						<label>
							Name
							<input value={name} onChange={(e) => setName(e.target.value)} required />
						</label>
						<label>
							Description
							<input value={description} onChange={(e) => setDescription(e.target.value)} />
						</label>
						<ActionPicker actions={actions} value={permissions} onChange={setPermissions} idPrefix={`edit-${policy.key}-action`} />
						{error && <p className="error-text" role="alert">{error}</p>}
						<div className="form-actions">
							<button type="submit" className="small primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
							<button
								type="button"
								className="small"
								onClick={() => {
									setEditing(false)
									setName(policy.name)
									setDescription(policy.description ?? '')
									setPermissions(policy.permissions)
									setError(null)
								}}
								disabled={busy}
							>
								Cancel
							</button>
						</div>
					</form>
				</td>
			</tr>
		)
	}

	return (
		<tr>
			<td>
				<strong>{policy.name}</strong>
				<div className="muted small">
					<code>{policy.key}</code>
				</div>
				{policy.description !== undefined && <div className="muted small">{policy.description}</div>}
			</td>
			<td>
				<Badge tone="neutral" title={`Composed here on ${fmtDate(policy.createdAt)}`}>{ORIGIN_LABEL.custom}</Badge>
			</td>
			<td>{policy.permissions.map((permission) => <code key={permission} className="perm-chip">{permission}</code>)}</td>
			<td className="row-actions">
				<button type="button" className="small" onClick={() => setEditing(true)}>Edit</button>
				<button type="button" className="danger small" onClick={() => setConfirming(true)}>Delete</button>
				{confirming && (
					<ConfirmDialog
						title="Delete policy"
						confirmLabel="Delete"
						body={
							<p>
								Delete the policy <code>{policy.key}</code>? Existing grants referencing it will become dangling.
							</p>
						}
						onConfirm={remove}
						onClose={() => setConfirming(false)}
					/>
				)}
			</td>
		</tr>
	)
}
