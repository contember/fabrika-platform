import { createPage, useRouter, useSearchParams } from '@buzola/router'
import { useEffect, useState } from 'react'
import { CopyField } from '../../access/components/CopyField'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Icon } from '../../components/Icon'
import { reloadable, useReloading } from '../../components/Reloadable'
import { SettingsBackLink } from '../../components/SettingsBackLink'
import { type Lamp, Status } from '../../components/Status'
import { EmptyState, Table } from '../../components/Table'
import {
	api,
	ApiError,
	GITHUB_SETUP_OUTCOME_PARAM,
	GITHUB_SOURCE_CONNECTION_DEFAULT_PAGE_SIZE,
	type GitHubSourceConnectionAppDto,
	type GitHubSourceConnectionConnectedDto,
	type GitHubSourceConnectionHandoffDto,
	type GitHubSourceConnectionListItemDto,
	type GitHubSourceConnectionRepairRequiredDto,
	type GitHubSourceConnectionStatusDto,
	type GitHubSourceConnectionWorkflowDto,
	type GitHubSourceOwnerType,
} from '../../lib/api'
import { fmtDate } from '../../lib/format'
import {
	appendSourceConnectionPage,
	initialSourceConnectionCollection,
	MAX_SOURCE_APP_NAME_LENGTH,
	MAX_SOURCE_ORGANIZATION_LENGTH,
	MAX_SOURCE_REPOSITORIES_TEXT_LENGTH,
	parseSourceRepositories,
	privateSourceConnectionRequest,
	reconcileSourceConnectionFirstPage,
	scheduleSourceConnectionPoll,
	sourceChain,
	sourceConnectionInput,
	sourceManifestContinuePath,
	sourceOwnerNoun,
	sourceSetupNotice,
	sourceStartContinuePath,
} from '../../lib/source-connection'

export default createPage()
	.loader(async () => ({ page: await api.sourceConnection.list({ limit: GITHUB_SOURCE_CONNECTION_DEFAULT_PAGE_SIZE }) }))
	.route('/settings/source')
	.render(reloadable(({ data, invalidate }) => {
		const [collection, setCollection] = useState(() => initialSourceConnectionCollection(data.page))
		const [adding, setAdding] = useState(false)
		const [loadingMore, setLoadingMore] = useState(false)
		const [loadError, setLoadError] = useState<string | null>(null)
		const setupOutcome = useSearchParams()[GITHUB_SETUP_OUTCOME_PARAM]

		useEffect(() => {
			setCollection((current) => reconcileSourceConnectionFirstPage(current, data.page))
			if (data.page.workflow !== null && data.page.workflow.state !== 'anonymous') setAdding(false)
		}, [data.page])

		const reloading = useReloading()
		useEffect(() => {
			if (reloading) return
			return scheduleSourceConnectionPoll(data.page.workflow, invalidate, (callback, delayMs) => {
				const timer = window.setTimeout(callback, delayMs)
				return () => window.clearTimeout(timer)
			})
		}, [data.page.workflow, reloading, invalidate])

		async function loadMore() {
			if (collection.nextCursor === null) return
			setLoadingMore(true)
			setLoadError(null)
			try {
				const page = await api.sourceConnection.list({
					cursor: collection.nextCursor,
					limit: GITHUB_SOURCE_CONNECTION_DEFAULT_PAGE_SIZE,
				})
				setCollection((current) => appendSourceConnectionPage(current, page))
			} catch (cause) {
				setLoadError(cause instanceof ApiError ? cause.message : 'More source connections could not be loaded.')
			} finally {
				setLoadingMore(false)
			}
		}

		return (
			<>
				<div className="page-head">
					<SettingsBackLink />
					<h1>Source connection</h1>
					<p className="hint">Connect one private GitHub App per organization or personal account without placing App credentials in this browser.</p>
				</div>
				<ConnectedConnections connections={collection.items} invalidate={invalidate} />
				{loadError !== null && <p className="error-text" role="alert">{loadError}</p>}
				{collection.nextCursor !== null && (
					<div className="pager source-connections-pager">
						<button type="button" onClick={loadMore} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load more connections'}</button>
					</div>
				)}
				<SourceWorkflow
					workflow={data.page.workflow}
					setupOutcome={setupOutcome}
					connectionCount={collection.items.length}
					adding={adding}
					onAdd={() => setAdding(true)}
					onCancelAdd={() => setAdding(false)}
					invalidate={invalidate}
				/>
			</>
		)
	}))

export function ConnectedConnections(
	{ connections, invalidate }: { connections: readonly GitHubSourceConnectionListItemDto[]; invalidate: () => void },
) {
	const connected = connections.filter((connection) => connection.state === 'connected')
	return (
		<>
			<section aria-labelledby="connected-source-connections">
				<div className="section-head">
					<h2 id="connected-source-connections">Connected accounts</h2>
				</div>
				<p className="section-note">
					Each organization or personal account uses its own GitHub App, installation and private source credential. Reconcile repairs the credential
					binding and reapplies the stored webhook configuration without exposing or replacing the private key.
				</p>
				<Table
					colSpan={5}
					isEmpty={connections.length === 0}
					empty={<EmptyState icon="link" title="No accounts connected" body="Add the first private GitHub source connection below." />}
					head={
						<tr>
							<th className="grow">Account and App</th>
							<th>Installation</th>
							<th>Repository access</th>
							<th>Status</th>
							<th />
						</tr>
					}
				>
					{connections.map((connection) =>
						connection.state === 'repair-required'
							? <RepairRequiredRow key={connection.connectionId} connection={connection} invalidate={invalidate} />
							: (
								<tr key={connection.connectionId} aria-label={`GitHub source connection for ${connection.app.owner.login}`}>
									<td>
										<strong>{connection.app.owner.login}</strong>
										<div className="muted small">
											<a href={connection.app.htmlUrl} target="_blank" rel="noreferrer" className="external-url">
												{connection.app.slug}
												<Icon name="external" size={12} />
											</a>
											{' · '}
											{connection.app.public ? 'legacy public App' : 'private App'}
										</div>
									</td>
									<td>
										<code>{connection.installation.id}</code>
										<div className="muted small">{connection.installation.accountLogin}</div>
									</td>
									<td className="wrap">
										{connection.installation.repositorySelection === 'all' ? 'All repositories' : 'Selected repositories'}
										<div className="muted small">{verifiedRepositoryCopy(connection)}</div>
									</td>
									<ConnectionStatusCell connection={connection} />
									<td className="row-actions">
										<ConnectionMutation
											label="Reconcile"
											ariaLabel={`Reconcile GitHub source connection ${connection.app.owner.login}`}
											connectionId={connection.connectionId}
											pending="Reconciling…"
											action={() => api.sourceConnection.reconcile(sourceConnectionInput(connection.connectionId))}
											onDone={invalidate}
										/>
										<RemoveConnection connectionId={connection.connectionId} account={connection.app.owner.login} onDone={invalidate} />
									</td>
								</tr>
							)
					)}
				</Table>
			</section>
			{connected.length > 0 && <AccountLinking connections={connected} invalidate={invalidate} />}
		</>
	)
}

/** A connection whose installation GitHub reported suspended or uninstalled needs repair, though Control can describe it. */
function ConnectionStatusCell({ connection }: { connection: GitHubSourceConnectionConnectedDto }) {
	const state = connection.installation.state ?? 'active'
	if (state === 'active') {
		return (
			<td className="nowrap">
				<Status lamp="ok">Connected</Status>
				<div className="muted small">{checkRunsCopy(connection.checkRuns)}</div>
			</td>
		)
	}
	return (
		<td className="wrap">
			<Status lamp="stop">Repair required</Status>
			<div className="muted small">{installationStateCopy(state)}</div>
		</td>
	)
}

function installationStateCopy(state: 'suspended' | 'deleted'): string {
	if (state === 'suspended') {
		return "GitHub reports the App's installation suspended, so deploys from this connection fail. Unsuspend it in the account's GitHub settings; "
			+ 'GitHub then notifies Control, or Reconcile reads it again.'
	}
	return 'GitHub reports the App uninstalled, so deploys from this connection fail. Neither Reconcile nor installing the App again repairs it: '
		+ 'a new installation is not this connection. Remove the connection and connect the account again; Control refuses the removal while '
		+ 'an application is bound to it.'
}

/** A connection Control cannot describe; no action repairs it, so the row says so and offers only its removal. */
function RepairRequiredRow({ connection, invalidate }: { connection: GitHubSourceConnectionRepairRequiredDto; invalidate: () => void }) {
	return (
		<tr aria-label={`GitHub source connection ${connection.connectionId}`}>
			<td>
				<strong>{connection.app?.owner.login ?? connection.connectionId}</strong>
			</td>
			<td />
			<td />
			<td className="wrap">
				<Status lamp="stop">Repair required</Status>
				<div className="muted small">{repairCopy(connection.reason)}</div>
			</td>
			<td className="row-actions">
				<RemoveConnection connectionId={connection.connectionId} account={connection.app?.owner.login ?? connection.connectionId} onDone={invalidate} />
			</td>
		</tr>
	)
}

/**
 * Whether Control holds each App's client secret, which linking people's GitHub accounts takes (ADR-0083), with the
 * callback URL the App's settings must list as well: an App made before linking gets both once, by hand.
 */
function AccountLinking(
	{ connections, invalidate }: { connections: readonly GitHubSourceConnectionConnectedDto[]; invalidate: () => void },
) {
	return (
		<section aria-labelledby="source-account-linking">
			<div className="section-head">
				<h2 id="source-account-linking">GitHub account linking</h2>
			</div>
			<p className="section-note">
				A person links their GitHub account through an App, so their approving review can approve a pull request's access change. Linking takes two
				things: the App's settings on GitHub list the callback URL below, and Control holds the App's client secret. An App created before linking existed
				lists no callback URL: add it in the App's settings, generate a client secret there and store it here.
			</p>
			{connections.map((connection) => (
				<div key={connection.connectionId} className="source-linking" aria-label={`Account linking through ${connection.app.slug}`}>
					<div>
						<strong>{connection.app.slug}</strong> {connection.accountLinking?.enabled === true
							? <Status lamp="ok">Client secret stored</Status>
							: <Status lamp="idle">No client secret stored</Status>}
					</div>
					{connection.accountLinking?.callbackUrl != null && <CopyField label="Callback URL" value={connection.accountLinking.callbackUrl} />}
					<ClientSecretForm connectionId={connection.connectionId} replacing={connection.accountLinking?.enabled === true} onDone={invalidate} />
				</div>
			))}
		</section>
	)
}

function ClientSecretForm({ connectionId, replacing, onDone }: { connectionId: string; replacing: boolean; onDone: () => void }) {
	const [value, setValue] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	async function submit(event: React.FormEvent) {
		event.preventDefault()
		setBusy(true)
		setError(null)
		try {
			await api.sourceConnection.setUserAuthorization({ connectionId, clientSecret: value.trim() })
			setValue('')
			onDone()
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'The client secret could not be stored.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<>
			<form className="form inline" onSubmit={(event) => void submit(event)}>
				<label>
					{replacing ? 'Replace the client secret' : 'Client secret'}
					<input type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} required />
				</label>
				<button type="submit" disabled={busy || value.trim() === ''}>{busy ? 'Storing…' : 'Store'}</button>
			</form>
			{error !== null && <p className="error-text" role="alert">{error}</p>}
		</>
	)
}

export function SourceWorkflow(
	{ workflow, setupOutcome, connectionCount, adding, onAdd, onCancelAdd, invalidate }: {
		workflow: GitHubSourceConnectionWorkflowDto | null
		/** What Control's GitHub setup URL reported, from the page URL. */
		setupOutcome?: string
		connectionCount: number
		adding: boolean
		onAdd: () => void
		onCancelAdd: () => void
		invalidate: () => void
	},
) {
	const idle = workflow === null || workflow.state === 'anonymous'
	const notice = sourceSetupNotice(setupOutcome, workflow, connectionCount)
	return (
		<section aria-labelledby="source-connection-workflow">
			<div className="section-head">
				<h2 id="source-connection-workflow">Connection setup</h2>
			</div>
			{notice !== null && (
				<p className={notice.lamp === 'stop' ? 'notice notice-bad source-notice' : 'notice source-notice'} role="status">
					<Status lamp={notice.lamp}>{notice.text}</Status>
				</p>
			)}
			{idle && connectionCount > 0 && !adding
				? (
					<div className="source-checkpoint">
						<CheckpointHead lamp="ok" title="Ready for another account" />
						<p>Connected accounts remain active while you add another private GitHub App.</p>
						<div className="form-actions">
							<button className="primary" type="button" onClick={onAdd}>Add connection</button>
						</div>
					</div>
				)
				: idle
				? <ConnectionForm onCancel={connectionCount > 0 ? onCancelAdd : undefined} />
				: (
					<>
						<ConnectionChain status={workflow} />
						<SourceAction status={workflow} connectionCount={connectionCount} invalidate={invalidate} />
					</>
				)}
		</section>
	)
}

function ConnectionChain({ status }: { status: GitHubSourceConnectionStatusDto }) {
	return (
		<section className="source-chain" aria-label="Source connection path">
			{sourceChain(status).map((node, index) => (
				<div className="source-chain-segment" key={node.label}>
					<div className="source-chain-node">
						<Status lamp={node.lamp}>{node.label}</Status>
						<span>{node.detail}</span>
					</div>
					{index < 2 && (
						<span className="source-chain-link" aria-hidden="true">
							<Icon name="arrow-right" size={15} />
						</span>
					)}
				</div>
			))}
		</section>
	)
}

function SourceAction(
	{ status, connectionCount, invalidate }: { status: GitHubSourceConnectionWorkflowDto; connectionCount: number; invalidate: () => void },
) {
	if (status.state === 'anonymous') return null
	if (status.state === 'unavailable') {
		return (
			<section className="source-checkpoint">
				<CheckpointHead lamp="idle" title="Source connections unavailable" />
				<p>
					Control has no vault key (<code>FABRIKA_CONTROL_VAULT_KEY</code>), so it cannot keep a GitHub App key. Configure the key and redeploy Control.
				</p>
			</section>
		)
	}
	if (status.state === 'setup-pending') {
		const continuePath = sourceManifestContinuePath(status)
		return (
			<section className="source-checkpoint" aria-live="polite">
				<CheckpointHead lamp="run" title="Setup is in progress" />
				<p>{phaseCopy(status.phase)}</p>
				<div className="source-checkpoint-meta">
					<code>{status.connectionId}</code>
					<span>Refreshes automatically</span>
				</div>
				<div className="form-actions">
					{continuePath !== null && (
						<a className="btn primary" href={continuePath} aria-label={`Continue GitHub setup ${status.connectionId}`}>Continue to GitHub</a>
					)}
					<button type="button" onClick={invalidate}>
						<Icon name="refresh" size={14} /> Refresh now
					</button>
					{continuePath !== null && (
						<ConnectionMutation
							label="Cancel setup"
							ariaLabel={`Cancel GitHub setup ${status.connectionId}`}
							connectionId={status.connectionId}
							pending="Cancelling…"
							action={() => api.sourceConnection.cancel(sourceConnectionInput(status.connectionId))}
							onDone={invalidate}
						/>
					)}
				</div>
				{continuePath !== null && <OwnerHandoff connectionId={status.connectionId} outstanding={status.handoff?.expiresAt ?? null} />}
			</section>
		)
	}
	if (status.state === 'installation-required') return <InstallationSteps status={status} invalidate={invalidate} />
	if (status.state === 'repair-required') {
		return (
			<section className="source-checkpoint source-checkpoint-failed">
				<CheckpointHead lamp="stop" title="Connection repair required" />
				<p>{repairCopy(status.reason)}</p>
				{status.app !== undefined && <AppFacts app={status.app} />}
				<div className="form-actions">
					<ConnectionMutation
						primary
						label="Repair connection"
						ariaLabel={`Repair GitHub source connection ${status.app?.owner.login ?? status.connectionId}`}
						connectionId={status.connectionId}
						pending="Repairing…"
						action={() => api.sourceConnection.repair(sourceConnectionInput(status.connectionId))}
						onDone={invalidate}
					/>
					<DiscardSetup
						connectionId={status.connectionId}
						account={status.app?.owner.login ?? null}
						appSlug={status.app?.slug ?? null}
						onDone={invalidate}
					/>
				</div>
			</section>
		)
	}
}

/**
 * Discard a setup that needs repair, so a dead attempt never blocks a connection for another account. It deletes what
 * the setup stored; the App it created stays on GitHub, which the confirmation says.
 */
function DiscardSetup(
	{ connectionId, account, appSlug, onDone }: { connectionId: string; account: string | null; appSlug: string | null; onDone: () => void },
) {
	const [confirming, setConfirming] = useState(false)
	const name = account ?? connectionId
	return (
		<>
			<button type="button" className="danger" aria-label={`Discard GitHub setup ${name}`} onClick={() => setConfirming(true)}>
				Discard setup
			</button>
			{confirming && (
				<ConfirmDialog
					title={`Discard the setup for ${name}?`}
					confirmLabel="Discard setup"
					onClose={() => setConfirming(false)}
					body={<DiscardSetupConsequences appSlug={appSlug} />}
					onConfirm={async () => {
						await api.sourceConnection.cancel(sourceConnectionInput(connectionId))
						onDone()
					}}
				/>
			)}
		</>
	)
}

export function DiscardSetupConsequences({ appSlug }: { appSlug: string | null }) {
	return (
		<>
			<p>The setup stops, and the App key and webhook secret it stored are deleted. You can then connect this or another GitHub account.</p>
			<p>
				{appSlug === null
					? 'If GitHub already created an App for it, the App stays on GitHub: delete it in the account’s developer settings.'
					: (
						<>
							The App <strong>{appSlug}</strong> stays on GitHub: delete it in the account’s developer settings.
						</>
					)}
			</p>
		</>
	)
}

/**
 * Only an owner of the GitHub account can create its App. When that is someone else, they finish the setup from a link in
 * their own browser, with no console account; this page then follows the setup as it does for the administrator.
 */
const HANDOFF_SPANS: readonly { readonly seconds: number; readonly label: string }[] = [
	{ seconds: 60 * 60, label: '1 hour' },
	{ seconds: 8 * 60 * 60, label: '8 hours' },
	{ seconds: 24 * 60 * 60, label: '24 hours' },
]

function OwnerHandoff({ connectionId, outstanding }: { connectionId: string; outstanding: number | null }) {
	const [handoff, setHandoff] = useState<GitHubSourceConnectionHandoffDto | null>(null)
	const [span, setSpan] = useState(HANDOFF_SPANS[0]?.seconds ?? 3600)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	async function mint() {
		setBusy(true)
		setError(null)
		try {
			setHandoff(await api.sourceConnection.handoff({ connectionId, expiresInSeconds: span }))
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'The link could not be created.')
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className="source-handoff">
			<p className="muted small">
				Cannot create the App on that GitHub account yourself? Send its owner a link: they create and install the App from their own browser, without a
				console account.
			</p>
			{handoff === null && outstanding !== null && (
				<p className="muted small">
					A link for an owner is out and works until {fmtDate(outstanding)}. A new link replaces it, and the owner's page stops working.
				</p>
			)}
			{handoff === null
				? (
					<div className="source-handoff-mint">
						<label>
							Valid for{' '}
							<select value={span} onChange={(event) => setSpan(Number(event.target.value))} disabled={busy}>
								{HANDOFF_SPANS.map((option) => <option key={option.seconds} value={option.seconds}>{option.label}</option>)}
							</select>
						</label>
						<button type="button" disabled={busy} onClick={mint} aria-label={`Create a link for the account owner ${connectionId}`}>
							{busy ? 'Creating…' : outstanding === null ? 'Create a link for an owner' : 'Replace the link'}
						</button>
					</div>
				)
				: (
					<>
						<CopyField label="Link for the account owner" value={handoff.url} multiline />
						<p className="muted small">
							Shown once. It works until {fmtDate(handoff.expiresAt)}{' '}
							or until the App is created, and a new link replaces it. No other setup can start meanwhile; cancel the setup to end it sooner.
						</p>
					</>
				)}
			{error !== null && <p className="error-text" role="alert">{error}</p>}
		</div>
	)
}

/** GitHub's return to the setup URL normally finishes both steps; these are for when it did not come back. */
function InstallationSteps(
	{ status, invalidate }: {
		status: Extract<GitHubSourceConnectionWorkflowDto, { state: 'installation-required' }>
		invalidate: () => void
	},
) {
	const [opened, setOpened] = useState(false)
	const organization = status.app.owner.login
	return (
		<section className="source-checkpoint">
			<CheckpointHead lamp="run" title="Install the GitHub App" />
			<p>The App exists and its private key is in the Control vault. Install it on {organization} to finish the connection.</p>
			<AppFacts app={status.app} />
			<ol className="source-steps">
				<li className={opened ? undefined : 'current'}>
					<div>
						<strong>Install the App on GitHub</strong>
						<span>Choose the repositories and confirm. GitHub then returns you to Fabrika, which verifies the installation.</span>
					</div>
					<a
						className={opened ? 'btn' : 'btn primary'}
						href={status.installationUrl}
						target="_blank"
						rel="noreferrer"
						onClick={() => setOpened(true)}
						aria-label={`Open GitHub installation for ${organization}`}
					>
						Open GitHub <Icon name="external" size={14} />
					</a>
				</li>
				<li className={opened ? 'current' : undefined}>
					<div>
						<strong>Verify the installation</strong>
						<span>This page updates by itself when GitHub returns. If the App is installed and it did not, verify it here.</span>
					</div>
					<ConnectionMutation
						primary={opened}
						label="Verify installation"
						ariaLabel={`Verify GitHub installation for ${organization}`}
						connectionId={status.connectionId}
						pending="Verifying…"
						action={() => api.sourceConnection.verifyInstallation(sourceConnectionInput(status.connectionId))}
						onDone={invalidate}
					/>
				</li>
			</ol>
		</section>
	)
}

function ConnectionForm({ onCancel }: { onCancel?: () => void }) {
	const router = useRouter()
	const [ownerType, setOwnerType] = useState<GitHubSourceOwnerType>('Organization')
	const [owner, setOwner] = useState('')
	const [appName, setAppName] = useState('')
	const [repositories, setRepositories] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)

	const noun = sourceOwnerNoun(ownerType)

	async function submit(event: React.FormEvent) {
		event.preventDefault()
		setError(null)
		let parsedRepositories: ReturnType<typeof parseSourceRepositories>
		try {
			parsedRepositories = parseSourceRepositories(repositories, owner, ownerType)
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : 'Repository list is invalid.')
			return
		}
		setBusy(true)
		try {
			const started = await api.sourceConnection.start(privateSourceConnectionRequest(owner, appName, parsedRepositories, ownerType))
			const continuePath = sourceStartContinuePath(started)
			if (continuePath === null) throw new Error('invalid source connection handoff')
			// Control serves this path, not the console (ADR-0029). `location.assign` would raise a
			// navigate event the router's catch-all 404 matches, and it would render "Not found"
			// without a request ever leaving the browser.
			router.leaveApp(continuePath)
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'Source connection could not start.')
			setBusy(false)
		}
	}

	return (
		<section className="source-checkpoint">
			<CheckpointHead lamp="idle" title="Create the GitHub App" />
			<p>
				GitHub asks you to create the App and then to install it on its{' '}
				{noun}. Fabrika keeps the App key in its vault, verifies the installation and brings you back here.
			</p>
			<form className="form source-form" onSubmit={submit}>
				<label>
					Owned by<select
						value={ownerType}
						onChange={(event) => setOwnerType(event.target.value === 'User' ? 'User' : 'Organization')}
					>
						<option value="Organization">A GitHub organization</option>
						<option value="User">A personal account</option>
					</select>
				</label>
				<div className="form-row">
					<label>
						{ownerType === 'User' ? 'GitHub account' : 'GitHub organization'}
						<input
							required
							value={owner}
							onChange={(event) => setOwner(event.target.value)}
							placeholder="acme"
							maxLength={MAX_SOURCE_ORGANIZATION_LENGTH}
							autoComplete="off"
						/>
					</label>
					<label>
						GitHub App name<input
							required
							value={appName}
							onChange={(event) => setAppName(event.target.value)}
							placeholder="acme-fabrika"
							maxLength={MAX_SOURCE_APP_NAME_LENGTH}
							autoComplete="off"
						/>
					</label>
				</div>
				<p className="hint">
					{ownerType === 'User'
						? 'The new App is private and belongs only to this personal account. GitHub creates it on the account you are signed in as, so sign in to GitHub as this account first.'
						: 'The new App is private and belongs only to this organization.'}
				</p>
				<label>
					Repositories (optional)<textarea
						value={repositories}
						onChange={(event) => setRepositories(event.target.value)}
						placeholder="acme/api\nacme/web"
						maxLength={MAX_SOURCE_REPOSITORIES_TEXT_LENGTH}
						spellCheck={false}
					/>
					<span className="hint">One owner/repository per line. Every repository must belong to the {noun} above.</span>
				</label>
				{error !== null && <p className="error-text" role="alert">{error}</p>}
				<div className="form-actions">
					<button className="primary" type="submit" disabled={busy || owner.trim() === '' || appName.trim() === ''}>
						{busy ? 'Starting…' : 'Connect GitHub source'}
					</button>
					{onCancel !== undefined && <button className="ghost" type="button" disabled={busy} onClick={onCancel}>Cancel</button>}
				</div>
			</form>
		</section>
	)
}

/** What a refused removal means, in the words of what to do about it. */
export function removeConnectionError(cause: unknown): string {
	if (cause instanceof ApiError && cause.httpStatus === 409) {
		return 'An application still builds from this connection: it is bound to it, or its repository belongs to this account. '
			+ 'Delete that application, or point an unbound one at another repository, first.'
	}
	if (cause instanceof ApiError && cause.httpStatus === 404) return 'This connection is already gone. Reload the page.'
	return cause instanceof ApiError ? cause.message : 'The connection could not be removed.'
}

/** Removes a connection after a confirmation that names its account; Control refuses while an application builds from it. */
function RemoveConnection({ connectionId, account, onDone }: { connectionId: string; account: string; onDone: () => void }) {
	const [confirming, setConfirming] = useState(false)
	return (
		<>
			<button type="button" className="danger" aria-label={`Remove GitHub source connection ${account}`} onClick={() => setConfirming(true)}>
				Remove
			</button>
			{confirming && (
				<ConfirmDialog
					title={`Remove the connection for ${account}?`}
					body={
						<>
							<p>
								Control forgets{' '}
								<strong>{account}</strong>'s GitHub App: its stored private key, webhook secret and client secret. Deploys and pull request checks from this
								account stop, and nobody can link a GitHub account through it, until the account is connected again. Accounts already linked stay linked.
							</p>
							<p>
								The App and its installation stay on GitHub. Delete them in the account's GitHub settings, or connect the account again here to create a new
								App. Removal is refused while an application builds from this connection.
							</p>
						</>
					}
					confirmLabel={`Remove ${account}`}
					onConfirm={async () => {
						await api.sourceConnection.remove(sourceConnectionInput(connectionId))
						onDone()
					}}
					onClose={() => setConfirming(false)}
					describeError={removeConnectionError}
				/>
			)}
		</>
	)
}

function ConnectionMutation(
	{ label, ariaLabel, connectionId, pending, primary = false, action, onDone }: {
		label: string
		ariaLabel?: string
		connectionId?: string
		pending: string
		primary?: boolean
		action: () => Promise<unknown>
		onDone: () => void
	},
) {
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	async function run() {
		setBusy(true)
		setError(null)
		try {
			await action()
			onDone()
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'The connection action failed.')
		} finally {
			// Clear on EVERY path: an action that succeeds without changing the state re-renders this same
			// button, and leaving `busy` set locks it on its pending label with nothing to click.
			setBusy(false)
		}
	}
	return (
		<div className="source-mutation">
			<button
				aria-label={ariaLabel}
				data-connection-id={connectionId}
				className={primary ? 'primary' : undefined}
				type="button"
				disabled={busy}
				onClick={run}
			>
				{busy ? pending : label}
			</button>
			{error !== null && <p className="error-text" role="alert">{error}</p>}
		</div>
	)
}

function CheckpointHead({ lamp, title }: { lamp: Lamp; title: string }) {
	return (
		<div className="section-head">
			<Status lamp={lamp}>{title}</Status>
		</div>
	)
}

function AppFacts({ app }: { app: GitHubSourceConnectionAppDto }) {
	return (
		<div className="source-app">
			<a href={app.htmlUrl} target="_blank" rel="noreferrer">
				{app.slug} <Icon name="external" size={13} />
			</a>
			<span>{app.owner.login} · {sourceOwnerNoun(app.owner.type)}</span>
			<span>{app.public ? 'public App' : 'private App'}</span>
			<span>contents: {app.permissions.contents}{app.permissions.checks === undefined ? '' : `, checks: ${app.permissions.checks}`}</span>
			<span>{app.events.join(', ')} events</span>
		</div>
	)
}

/** Whether pull requests get the access check (`docs/reference/provider-bundles.md`, "The access check on pull requests"). */
export function checkRunsCopy(state: GitHubSourceConnectionConnectedDto['checkRuns']): string {
	if (state === 'on') return 'Access check on pull requests'
	if (state === 'awaiting_acceptance') return "Access check waits for the owner's acceptance on GitHub"
	return 'No access check on pull requests'
}

function verifiedRepositoryCopy(connection: GitHubSourceConnectionConnectedDto): string {
	const repositories = connection.installation.verifiedRepositories
	if (repositories.length === 0) return connection.installation.accountLogin
	return repositories.map((repository) => `${repository.owner}/${repository.name}`).join(', ')
}

function phaseCopy(phase: Extract<GitHubSourceConnectionStatusDto, { state: 'setup-pending' }>['phase']): string {
	if (phase === 'awaiting-manifest-callback') return 'Waiting for GitHub to return the one-time manifest conversion.'
	if (phase === 'persisting') return 'Persisting the App credentials on the private source service.'
	if (phase === 'activating') return 'Verifying the App identity and activating the source client.'
	return 'Preparing a bound GitHub manifest handoff.'
}

function repairCopy(reason: Extract<GitHubSourceConnectionStatusDto, { state: 'repair-required' }>['reason']): string {
	if (reason === 'credential-activation') return 'The durable App credentials are not active on the private source.'
	if (reason === 'installation-verification') return 'The App installation no longer matches the configured account or repositories.'
	if (reason === 'rate-limited') return "GitHub's rate limit stopped the setup. Repair it in a few minutes, once the limit resets."
	if (reason === 'stored-state-invalid') {
		return "Control cannot read this connection's stored record. Its deploys fail until an operator corrects the record."
	}
	return 'A previous setup stopped after GitHub created the App. Resume from the durable checkpoint.'
}
