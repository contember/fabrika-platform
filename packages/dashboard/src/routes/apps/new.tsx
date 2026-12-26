import { createPage, Link, useNavigate } from '@buzola/router'
import { useEffect, useMemo, useState } from 'react'
import { CopyField } from '../../access/components/CopyField'
import { Icon } from '../../components/Icon'
import { reloadable } from '../../components/Reloadable'
import { SearchField } from '../../components/SearchField'
import { Chip } from '../../components/Status'
import { EmptyState, Table } from '../../components/Table'
import {
	api,
	ApiError,
	type DeploymentNamespaceDto,
	type OnboardingConnectionRepositoriesDto,
	type OnboardingRepositoryInspectionDto,
	type RegisterAppRequest,
} from '../../lib/api'
import {
	deriveAppId,
	filterRepositories,
	listedRepository,
	pastedRepository,
	type PickedRepository,
	publicOriginFor,
	registerCommand,
	triggerRefFor,
} from '../../lib/onboarding'
import { type FormProvider, formProvider, type ProviderRegistrationPayload, providerRegistrationPayload } from '../../lib/provider-registration'

// Onboarding starts from a repository the connected GitHub Apps can read and derives what it can: the app id, the
// source binding, the default branch, and on Cloudflare the config module. The person adds a domain if the app needs
// one now; everything else is an override under Advanced. On Zerops the manifest is built from the application's own
// code, which Control never runs (ADR-0003), so the page hands over a prefilled `fabrika app register` instead.

type RepositoriesRead =
	| { readonly kind: 'read'; readonly connections: readonly OnboardingConnectionRepositoriesDto[] }
	| { readonly kind: 'failed'; readonly message: string }

type Inspection =
	| { readonly kind: 'none' }
	| { readonly kind: 'reading' }
	| { readonly kind: 'read'; readonly result: OnboardingRepositoryInspectionDto }
	| { readonly kind: 'failed'; readonly message: string }

async function readRepositories(): Promise<RepositoriesRead> {
	try {
		return { kind: 'read', connections: (await api.apps.repositories.list()).connections }
	} catch (cause) {
		return { kind: 'failed', message: cause instanceof ApiError ? cause.message : 'Control did not list the repositories.' }
	}
}

export default createPage()
	.loader(async () => {
		const [installation, namespaces, apps, repositories] = await Promise.all([
			api.installation(),
			api.namespaces.list(),
			api.apps.list(),
			readRepositories(),
		])
		return { installation, namespaces: namespaces.items, appIds: new Set(apps.items.map((app) => app.id)), repositories }
	})
	.route('/apps/new')
	.render(reloadable(({ data }) => {
		const provider = formProvider(data.installation.provider)
		const [picked, setPicked] = useState<PickedRepository | null>(null)
		const connections = data.repositories.kind === 'read' ? data.repositories.connections : []

		return (
			<>
				<div className="page-head">
					<Link to="apps" className="back-link">
						<Icon name="chevron-left" size={14} />
						All applications
					</Link>
					<h1>Onboard an app</h1>
					<p className="hint">Pick the repository; fabrika derives the rest from it.</p>
				</div>

				{provider === null
					? (
						<p className="error-text" role="alert">
							This console has no onboarding form for provider <code>{data.installation.provider}</code>.
						</p>
					)
					: picked === null
					? <RepositoryPicker read={data.repositories} onPick={setPicked} />
					: (
						<RegistrationForm
							key={picked.repoUrl}
							provider={provider}
							repository={picked}
							appIds={data.appIds}
							namespaces={data.namespaces}
							connections={connections}
							onChange={() => setPicked(null)}
						/>
					)}
			</>
		)
	}))

function RepositoryPicker({ read, onPick }: { read: RepositoriesRead; onPick: (repository: PickedRepository) => void }) {
	const [query, setQuery] = useState('')
	const connections = read.kind === 'read' ? read.connections : []
	const shown = useMemo(() => filterRepositories(connections, query), [connections, query])
	const total = connections.reduce((sum, connection) => sum + connection.repositories.length, 0)

	return (
		<>
			{read.kind === 'failed' && (
				<div className="notice notice-bad" role="alert">
					<Icon name="alert" />
					<span>{read.message}</span>
				</div>
			)}
			{read.kind === 'read' && connections.length === 0 && (
				<EmptyState
					icon="branch"
					title="No GitHub source connection"
					body="Connect the GitHub App of the account that owns the repository, and its repositories are listed here."
					action={<Link to="settings/source" className="btn small">Connect GitHub</Link>}
				/>
			)}
			{connections.length > 0 && (
				<>
					<div className="filters">
						<SearchField label="Repository" value={query} onChange={setQuery} placeholder="owner/name" />
						<span className="count">{shown.reduce((sum, connection) => sum + connection.repositories.length, 0)} of {total}</span>
					</div>
					{connections.filter((connection) => connection.error !== null).map((connection) => (
						<div key={connection.connectionId} className="notice notice-bad" role="alert">
							<Icon name="alert" />
							<span>
								<strong>{connection.owner}</strong>: {connection.error} · <Link to="settings/source">Open Source connection</Link>
							</span>
						</div>
					))}
					<Table
						colSpan={3}
						isEmpty={shown.length === 0}
						empty={<EmptyState icon="search" title="No repository matches" body="Try another part of its name, or paste its URL below." />}
						head={
							<tr>
								<th className="grow">Repository</th>
								<th>Default branch</th>
								<th />
							</tr>
						}
					>
						{shown.flatMap((connection) =>
							repositoryOrder(connection.repositories).map((repository) => (
								<tr key={repository.repoUrl}>
									<td>
										<strong>{repository.owner}/{repository.name}</strong>
										<div className="muted small">
											{repository.private ? 'Private' : 'Public'}
											{repository.archived ? ' · archived' : ''}
											{repository.appIds.length > 0 && ' · registered as '}
											{repository.appIds.map((appId, index) => (
												<span key={appId}>
													{index > 0 && ', '}
													<Link to="apps/detail" params={{ id: appId }}>{appId}</Link>
												</span>
											))}
										</div>
									</td>
									<td>
										<Chip>
											<Icon name="branch" size={11} />
											{repository.defaultBranch}
										</Chip>
									</td>
									<td className="nowrap">
										<RepositoryActions repository={repository} onPick={onPick} />
									</td>
								</tr>
							))
						)}
					</Table>
					{connections.some((connection) => connection.truncated) && (
						<p className="hint">GitHub listed the first 1,000 repositories of an installation; paste the URL of one not shown below.</p>
					)}
				</>
			)}
			<PastedRepository connections={connections} onPick={onPick} />
		</>
	)
}

type ListedRepository = OnboardingConnectionRepositoriesDto['repositories'][number]

/**
 * A connection's repositories in the order someone onboarding looks for them: the ones no application builds from yet,
 * then the registered ones, then the archived ones nothing can be registered from; GitHub's order within each.
 */
export function repositoryOrder(repositories: readonly ListedRepository[]): ListedRepository[] {
	const rank = (repository: ListedRepository) => repository.archived ? 2 : repository.appIds.length > 0 ? 1 : 0
	return [0, 1, 2].flatMap((group) => repositories.filter((repository) => rank(repository) === group))
}

/**
 * A new repository is selected. One an application already builds from links that application in its row, and
 * re-selecting it is rarely what the person meant; but a repository can hold more than one `fabrika.config.ts`, so
 * registering another application from it stays offered, quietly.
 */
function RepositoryActions({ repository, onPick }: { repository: ListedRepository; onPick: (repository: PickedRepository) => void }) {
	if (repository.archived) return <span className="muted small">Archived</span>
	const registered = repository.appIds.length > 0
	return (
		<button type="button" className={registered ? 'small ghost' : 'small'} onClick={() => onPick(listedRepository(repository))}>
			{registered ? 'Register another app' : 'Select'}
		</button>
	)
}

function PastedRepository({ connections, onPick }: {
	connections: readonly OnboardingConnectionRepositoriesDto[]
	onPick: (repository: PickedRepository) => void
}) {
	const [url, setUrl] = useState('')
	const [error, setError] = useState<string | null>(null)

	function use(e: React.FormEvent) {
		e.preventDefault()
		const repository = pastedRepository(url, connections)
		if (repository === null) {
			setError('Paste a repository URL of the form https://github.com/<owner>/<name>.')
			return
		}
		onPick(repository)
	}

	return (
		<details className="disclosure">
			<summary>
				<span className="disclosure-title">Repository not listed?</span>
				A public repository, or one an installation does not show.
			</summary>
			<form className="form inline" onSubmit={use}>
				<label>
					GitHub repository URL
					<input
						required
						value={url}
						onChange={(e) => setUrl(e.target.value)}
						placeholder="https://github.com/acme/storefront"
						autoComplete="off"
					/>
				</label>
				<button type="submit">Use this repository</button>
			</form>
			{error && <p className="error-text" role="alert">{error}</p>}
		</details>
	)
}

function RegistrationForm({ provider, repository, appIds, namespaces, connections, onChange }: {
	provider: FormProvider
	repository: PickedRepository
	appIds: ReadonlySet<string>
	namespaces: readonly DeploymentNamespaceDto[]
	connections: readonly OnboardingConnectionRepositoriesDto[]
	onChange: () => void
}) {
	const navigate = useNavigate()
	const [id, setId] = useState(() => deriveAppId(repository.name, appIds))
	const [domain, setDomain] = useState('')
	const [deployOnPush, setDeployOnPush] = useState(true)
	const [env, setEnv] = useState('prod')
	const [publicOrigin, setPublicOrigin] = useState('')
	const [triggerOverride, setTriggerOverride] = useState('')
	const [configOverride, setConfigOverride] = useState('')
	const [chosenConfig, setChosenConfig] = useState('')
	const [chosenNamespace, setChosenNamespace] = useState('')
	const [manifest, setManifest] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const inspection = useInspection(provider, repository)

	const branch = repository.defaultBranch ?? (inspection.kind === 'read' ? inspection.result.defaultBranch : null)
	const triggerRef = triggerRefFor(deployOnPush, branch, triggerOverride)
	const configPaths = inspection.kind === 'read' ? inspection.result.configPaths : []
	const configPath = configOverride.trim() !== ''
		? configOverride.trim()
		: inspection.kind === 'failed'
		? 'fabrika.config.ts'
		: configPaths.includes(chosenConfig)
		? chosenConfig
		: configPaths.length === 1
		? (configPaths[0] ?? '')
		: ''
	const ready = namespaces.filter((namespace) => namespace.state === 'ready' && namespace.env === env.trim())
	const namespaceId = ready.some((namespace) => namespace.id === chosenNamespace)
		? chosenNamespace
		: ready.length === 1
		? (ready[0]?.id ?? '')
		: ''
	// On Zerops the domain is the public origin only where the namespace serves it, which its detail says at submit.
	const shownOrigin = provider === 'cloudflare' ? publicOriginFor(provider, domain, publicOrigin, undefined) : null
	// Cloudflare reads no repository without its owner's connection (`source.anonymous: 'refused'`).
	const unreadable = provider === 'cloudflare' && !repository.connected
	const missing = id.trim() === ''
		|| env.trim() === ''
		|| (deployOnPush && triggerRef === null)
		|| (provider === 'cloudflare' && (unreadable || configPath === ''))
		|| (provider === 'zerops' && (namespaceId === '' || manifest.trim() === ''))

	async function submit(e: React.FormEvent) {
		e.preventDefault()
		setError(null)
		let registration: ProviderRegistrationPayload
		try {
			registration = providerRegistrationPayload(provider, { configPath, manifest, namespaceId })
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : 'Paste a valid fabrika.manifest.json.')
			return
		}
		setBusy(true)
		try {
			const hosts = provider === 'zerops' && publicOrigin.trim() === '' && domain.trim() !== ''
				? (await api.namespaces.get({ namespaceId })).hosts
				: undefined
			const origin = publicOriginFor(provider, domain, publicOrigin, hosts)
			const body: RegisterAppRequest = {
				id: id.trim(),
				repoUrl: repository.repoUrl,
				env: env.trim(),
				...(domain.trim() === '' ? {} : { domain: domain.trim() }),
				...(origin === null ? {} : { publicOrigin: origin }),
				...(triggerRef === null ? {} : { triggerRef }),
				...registration,
				...(repository.connected ? { resolveInstallationId: true } : {}),
			}
			const result = await api.register(body)
			navigate('apps/detail', { params: { id: result.app.id } })
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : 'Onboarding failed.')
		} finally {
			setBusy(false)
		}
	}

	const errorLine = error && <p className="error-text" role="alert">{error}</p>

	return (
		<form className="panel form" onSubmit={submit}>
			<div className="form-row">
				<div>
					<strong>{repository.owner}/{repository.name}</strong>
					<div className="muted small">
						{repository.connected ? `Read through the GitHub App of ${repository.owner}` : 'Public repository, read without credentials'}
						{branch === null ? '' : ` · default branch ${branch}`}
						{provider === 'cloudflare' && configPath !== '' && configOverride.trim() === '' && configPaths.length === 1 ? ` · ${configPath}` : ''}
					</div>
				</div>
				<button type="button" className="ghost small" onClick={onChange}>Change repository</button>
			</div>

			{unreadable && (
				<div className="notice notice-bad" role="alert">
					<Icon name="alert" />
					<span>
						{repository.owner} has no GitHub source connection, and this installation reads no repository without one. Connect its GitHub App in{' '}
						<Link to="settings/source">Source connection</Link> first.
					</span>
				</div>
			)}
			{provider === 'cloudflare' && !unreadable && <ConfigStatus inspection={inspection} repository={repository} />}

			<label>
				App id
				<input required value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" />
				<span className="hint">Stable identifier across environments, taken from the repository name.</span>
			</label>
			<label>
				Domain (optional)
				<input value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="store.acme.com" autoComplete="off" />
			</label>
			<label className="checkbox">
				<input type="checkbox" checked={deployOnPush} onChange={(e) => setDeployOnPush(e.target.checked)} />
				<span>
					Deploy on every push to {triggerOverride.trim() !== '' ? <code>{triggerRef}</code> : branch === null ? 'the branch' : <code>{branch}</code>}
				</span>
			</label>
			{deployOnPush && branch === null && (
				<label>
					Branch
					<input required value={triggerOverride} onChange={(e) => setTriggerOverride(e.target.value)} placeholder="main" autoComplete="off" />
					<span className="hint">A push to this branch deploys the environment.</span>
				</label>
			)}
			{provider === 'cloudflare' && configPaths.length > 1 && configOverride.trim() === '' && (
				<label>
					Config module
					<select required value={configPath} onChange={(e) => setChosenConfig(e.target.value)}>
						<option value="">Select the app's fabrika.config.ts</option>
						{configPaths.map((path) => <option key={path} value={path}>{path}</option>)}
					</select>
					<span className="hint">The repository holds several; pick the one this app deploys.</span>
				</label>
			)}
			{provider === 'zerops' && (
				<label>
					Deployment namespace
					<select required value={namespaceId} onChange={(e) => setChosenNamespace(e.target.value)}>
						<option value="">Select a ready namespace</option>
						{ready.map((namespace) => <option key={namespace.id} value={namespace.id}>{namespace.id}</option>)}
					</select>
					{ready.length === 0 && (
						<span className="hint">
							No ready namespace for <code>{env.trim() || 'this env'}</code> yet. <Link to="namespaces/create">Provision one</Link> first.
						</span>
					)}
				</label>
			)}
			{provider === 'zerops' && (
				<div>
					{deployOnPush && triggerRef === null
						? <p className="hint">Name the branch above, and the command to register the app appears here.</p>
						: (
							<CopyField
								label="Register from a checkout of the repository"
								multiline
								value={registerCommand({
									controlOrigin: window.location.origin,
									appId: id,
									repoUrl: repository.repoUrl,
									env,
									namespaceId,
									domain,
									publicOrigin,
									triggerRef: !deployOnPush ? null : triggerOverride.trim() !== '' ? triggerOverride.trim() : branch,
									connected: repository.connected,
								})}
							/>
						)}
					<p className="hint">
						It builds the app's manifest and registers it, with the credential every <code>fabrika control</code>{' '}
						command takes (<code>fabrika control auth device</code>).
					</p>
				</div>
			)}

			<details className="disclosure">
				<summary>
					<span className="disclosure-title">Advanced</span>
					Environment, public origin, trigger ref{provider === 'cloudflare' ? ', config path' : ''}
				</summary>
				<div className="form">
					<label>
						Environment
						<input value={env} onChange={(e) => setEnv(e.target.value)} autoComplete="off" />
					</label>
					<label>
						Public origin
						<input
							type="url"
							value={publicOrigin}
							onChange={(e) => setPublicOrigin(e.target.value)}
							placeholder={shownOrigin ?? 'https://store.acme.com'}
							autoComplete="off"
						/>
						<span className="hint">
							Where people reach the app, for sign-in and monitoring. Empty takes <code>https://</code> and the domain
							{provider === 'zerops' ? ' when the namespace serves it' : ''}.
						</span>
					</label>
					{branch !== null && (
						<label>
							Trigger ref
							<input
								value={triggerOverride}
								onChange={(e) => setTriggerOverride(e.target.value)}
								placeholder={`refs/heads/${branch}`}
								autoComplete="off"
							/>
							<span className="hint">
								Another branch, or a tag pattern such as <code>refs/tags/v*</code>.
							</span>
						</label>
					)}
					{provider === 'cloudflare' && (
						<label>
							Config path
							<input
								value={configOverride}
								onChange={(e) => setConfigOverride(e.target.value)}
								placeholder={configPath === '' ? 'fabrika.config.ts' : configPath}
								autoComplete="off"
							/>
							<span className="hint">Path of the app's fabrika config module in the repository.</span>
						</label>
					)}
				</div>
			</details>

			{provider === 'cloudflare' && (
				<>
					{errorLine}
					<div className="form-actions">
						<button type="submit" className="primary" disabled={busy || missing}>
							{busy ? 'Registering…' : 'Register app'}
						</button>
						<Link to="apps" className="btn">Cancel</Link>
					</div>
				</>
			)}
			{provider === 'zerops' && (
				<details className="disclosure">
					<summary>
						<span className="disclosure-title">Register with a built manifest instead</span>
						Paste the output of <code>fabrika app build --env={env.trim() || 'prod'}</code>
					</summary>
					<div className="form">
						<label>
							Built fabrika manifest
							<textarea
								required
								rows={10}
								value={manifest}
								onChange={(e) => setManifest(e.target.value)}
								placeholder='{ "manifestVersion": 3, "app": { … }, "target": { … } }'
								autoComplete="off"
								spellCheck={false}
							/>
						</label>
						{errorLine}
						<div className="form-actions">
							<button type="submit" className="primary" disabled={busy || missing}>
								{busy ? 'Registering…' : 'Register app'}
							</button>
						</div>
					</div>
				</details>
			)}
		</form>
	)
}

/** On Cloudflare the page reads the repository's default branch and config modules; Zerops builds from the checkout. */
function useInspection(provider: FormProvider, repository: PickedRepository): Inspection {
	const [inspection, setInspection] = useState<Inspection>({ kind: 'none' })
	useEffect(() => {
		if (provider !== 'cloudflare' || !repository.connected) return
		let live = true
		setInspection({ kind: 'reading' })
		api.apps.repositories.inspect({ owner: repository.owner, name: repository.name }).then(
			(result) => {
				if (live) setInspection({ kind: 'read', result })
			},
			(cause: unknown) => {
				if (live) setInspection({ kind: 'failed', message: cause instanceof ApiError ? cause.message : 'Control did not read the repository.' })
			},
		)
		return () => {
			live = false
		}
	}, [provider, repository])
	return inspection
}

function ConfigStatus({ inspection, repository }: { inspection: Inspection; repository: PickedRepository }) {
	if (inspection.kind === 'reading') return <p className="hint">Reading {repository.owner}/{repository.name}…</p>
	if (inspection.kind === 'failed') {
		return (
			<div className="notice notice-bad" role="alert">
				<Icon name="alert" />
				<span>{inspection.message}</span>
			</div>
		)
	}
	if (inspection.kind === 'read' && inspection.result.configPaths.length === 0) {
		return (
			<div className="notice notice-bad" role="alert">
				<Icon name="alert" />
				<span>
					The branch <code>{inspection.result.defaultBranch}</code> holds no{' '}
					<code>fabrika.config.ts</code>. Add one to the repository, or name the path under Advanced.
				</span>
			</div>
		)
	}
	return null
}
