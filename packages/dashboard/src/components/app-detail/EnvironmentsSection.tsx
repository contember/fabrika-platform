import { useId, useRef, useState } from 'react'
import { api, type AppEnvDto, type DeploymentNamespaceDto } from '../../lib/api'
import { editableTriggerRef } from '../../lib/format'
import { formProvider } from '../../lib/provider-registration'
import { ConfirmDialog } from '../ConfirmDialog'
import { Icon } from '../Icon'
import { EmptyState, Table } from '../Table'
import { EnvironmentForm } from './EnvironmentForm'
import { hasRemovalReport, type RemovalOutcome, RemovalReport } from './RemovalReport'

export function EnvironmentsSection(
	{ appId, envs, deployed, namespaces, providerId, onDone }: {
		appId: string
		envs: AppEnvDto[]
		/** Per environment, whether it has a succeeded deploy; null when its runs could not be read. */
		deployed: ReadonlyMap<string, boolean | null>
		namespaces: DeploymentNamespaceDto[]
		/** The installation's provider; it decides what a new environment's form collects. */
		providerId: string
		onDone: () => void
	},
) {
	const provider = formProvider(providerId)
	const [adding, setAdding] = useState(false)
	const [removal, setRemoval] = useState<{ readonly env: string; readonly outcome: RemovalOutcome } | null>(null)
	const addButton = useRef<HTMLButtonElement>(null)

	function closeAdd() {
		setAdding(false)
		requestAnimationFrame(() => addButton.current?.focus())
	}

	return (
		<section>
			<div className="section-head">
				<h2>Environments</h2>
				<span className="spacer" />
				{provider !== null && (
					<button ref={addButton} type="button" className="small" onClick={() => setAdding(true)} disabled={adding}>
						<Icon name="plus" size={13} />
						Add environment
					</button>
				)}
			</div>
			<p className="section-note">Where each environment runs, what deploys it, and which other websites may call it.</p>
			{removal !== null && hasRemovalReport(removal.outcome) && (
				<RemovalReport
					subject={
						<>
							environment <strong>{removal.env}</strong>
						</>
					}
					outcome={removal.outcome}
				/>
			)}
			<div className="environment-table">
				<Table
					colSpan={6}
					isEmpty={envs.length === 0}
					empty={<EmptyState icon="bay" title="No environments yet" body="Add an environment to give this app an address and a deployment target." />}
					head={
						<tr>
							<th>Environment</th>
							<th className="grow">Address</th>
							<th>Auto-deploy from</th>
							<th>Placement</th>
							<th>Cross-origin pages</th>
							<th aria-label="Actions" />
						</tr>
					}
				>
					{envs.map((env) => (
						<EnvironmentRow
							key={env.env}
							appId={appId}
							env={env}
							deployed={deployed.get(env.env) ?? null}
							namespaces={namespaces}
							onRemoved={(outcome) => setRemoval({ env: env.env, outcome })}
							onDone={onDone}
						/>
					))}
				</Table>
			</div>
			{adding && provider !== null && (
				<div className="environment-editor environment-add">
					<div className="environment-head">
						<h3>New environment</h3>
					</div>
					<EnvironmentForm
						appId={appId}
						initial={null}
						existing={envs}
						provider={provider}
						namespaces={namespaces}
						onDone={() => {
							closeAdd()
							onDone()
						}}
						onCancel={closeAdd}
					/>
				</div>
			)}
			{provider === null && (
				<p className="hint">
					This console has no environment form for provider <code>{providerId}</code>.
				</p>
			)}
		</section>
	)
}

function EnvironmentRow(
	{ appId, env, deployed, namespaces, onRemoved, onDone }: {
		appId: string
		env: AppEnvDto
		deployed: boolean | null
		namespaces: DeploymentNamespaceDto[]
		/** Control's answer to the delete, which the section shows once the row is gone. */
		onRemoved: (outcome: RemovalOutcome) => void
		onDone: () => void
	},
) {
	const [editing, setEditing] = useState(false)
	const [confirming, setConfirming] = useState(false)
	const editButton = useRef<HTMLButtonElement>(null)
	const editorId = useId()

	function closeEdit() {
		setEditing(false)
		requestAnimationFrame(() => editButton.current?.focus())
	}

	async function remove() {
		onRemoved(await api.apps.environments.delete({ appId, env: env.env }))
		onDone()
	}

	return (
		<>
			<tr className="environment-row">
				<td>
					<div className="cell-stack">
						<strong>{env.env}</strong>
						<span className="muted small">{env.provider}</span>
					</div>
				</td>
				<td>
					<div className="cell-stack environment-address">
						{env.publicOrigin === null
							? <span className="muted">No public URL</span>
							: (
								<a className="environment-url" href={env.publicOrigin} target="_blank" rel="noreferrer">
									<code>{env.publicOrigin}</code>
									<Icon name="external" size={12} />
								</a>
							)}
						<span className="muted small">
							{env.domain === null ? 'No routing domain' : (
								<>
									Domain: <code>{env.domain}</code>
								</>
							)}
						</span>
					</div>
				</td>
				<td>
					{env.triggerRef === null
						? <span className="muted">Manual deploys only</span>
						: <code title={env.triggerRef}>{editableTriggerRef(env.triggerRef)}</code>}
				</td>
				<td>{env.namespaceId === null ? <span className="muted">Unassigned</span> : <code>{env.namespaceId}</code>}</td>
				<td>
					{env.crossOrigins.length === 0
						? <span className="muted small">None listed</span>
						: (
							<ul className="environment-origins">
								{env.crossOrigins.map((origin) => (
									<li key={origin}>
										<code>{origin}</code>
									</li>
								))}
							</ul>
						)}
				</td>
				<td>
					<div className="environment-row-actions">
						<button
							ref={editButton}
							type="button"
							className="small"
							onClick={() => setEditing(true)}
							disabled={editing}
							aria-expanded={editing}
							aria-controls={editing ? editorId : undefined}
						>
							{editing ? 'Editing' : 'Edit'}
							<span className="sr-only">{` ${env.env}`}</span>
						</button>
					</div>
					{confirming && (
						<ConfirmDialog
							title="Delete environment"
							confirmLabel="Delete environment"
							body={<DeleteEnvironmentConsequences appId={appId} env={env} />}
							onConfirm={remove}
							onClose={() => setConfirming(false)}
						/>
					)}
				</td>
			</tr>
			{editing && (
				<tr className="environment-editor-row">
					<td colSpan={6}>
						<div className="environment-editor" id={editorId}>
							<div className="environment-head">
								<h3>Edit {env.env}</h3>
							</div>
							<EnvironmentForm
								appId={appId}
								initial={env}
								deployed={deployed}
								existing={[]}
								provider={null}
								namespaces={namespaces}
								onDone={() => {
									closeEdit()
									onDone()
								}}
								onCancel={closeEdit}
								onDelete={() => setConfirming(true)}
							/>
						</div>
					</td>
				</tr>
			)}
		</>
	)
}

/**
 * What deleting an environment removes and what it leaves, read before it happens. A namespace proxy routes only the
 * environments the registry lists, so a routed one stops being served at its domain.
 */
export function DeleteEnvironmentConsequences(
	{ appId, env }: { appId: string; env: Pick<AppEnvDto, 'env' | 'domain' | 'namespaceId'> & Partial<Pick<AppEnvDto, 'provider' | 'storage'>> },
) {
	const routed = env.namespaceId !== null
	// On Cloudflare the delete removes a Postgres environment's Hyperdrive config, and waits until its Workers are gone.
	const hyperdrive = env.provider === 'cloudflare' && env.storage === 'postgres'
	return (
		<>
			<p>
				Delete environment <strong>{env.env}</strong> of <strong>{appId}</strong>?
			</p>
			<p>Goes:</p>
			<ul>
				{routed && (
					<li>
						{env.domain === null ? "its route: the platform's proxy no longer serves it" : (
							<>
								its route: <code>{env.domain}</code> no longer reaches it through the platform
							</>
						)};
					</li>
				)}
				<li>its settings here: domain, deploy trigger and placement, so a push no longer deploys {env.env};</li>
				<li>the keys and credentials the platform handed it;</li>
				<li>its list of backups (the backup files stay in storage).</li>
				{hyperdrive && (
					<li>
						its Hyperdrive config, which holds its database password. Delete its Workers in Cloudflare first: until they are gone, the delete is refused and
						changes nothing.
					</li>
				)}
			</ul>
			<p>Stays:</p>
			<ul>
				<li>
					what runs at the hosting, and its data: it keeps running{routed ? ', unreachable through the platform,' : ''} until you remove it there;
				</li>
				<li>its deploy history;</li>
				<li>secrets and variables set for {env.env} only, and its approval rules: an environment added again as {env.env} starts with them.</li>
			</ul>
		</>
	)
}
