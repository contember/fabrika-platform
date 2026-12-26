import { createPage, Link } from '@buzola/router'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { OPERATIONS_ACTIONS } from '@fabrika/operations-contract/access'
import type { OperationsSourceHealthDto } from '@fabrika/operations-contract/operator-api'
import type { ReactNode } from 'react'
import { JurisdictionExceptionsSection } from '../../components/app-detail/JurisdictionExceptionsSection'
import { RecentRunsSection } from '../../components/app-detail/RecentRunsSection'
import { AppFrame, loadAppFrame, useEnvironmentStates } from '../../components/app/AppFrame'
import { DeployButton } from '../../components/app/DeployButton'
import { WaitingApprovals } from '../../components/app/WaitingApprovals'
import { reloadable } from '../../components/Reloadable'
import { RunStatus, Status } from '../../components/Status'
import { EmptyState, Table } from '../../components/Table'
import { api, type AppDto, type AppEnvDto, type RunDto } from '../../lib/api'
import { holdsAtApp, mayDo } from '../../lib/console-access'
import { type EnvironmentState, stateLabel, stateLamp, stateNote } from '../../lib/environment-state'
import { fmtAgo, fmtStamp, shortSha } from '../../lib/format'
import { openErrors, runtimeHealth } from '../../lib/health'
import { type OverviewRead, overviewRead, secretGaps } from '../../lib/overview'
import { consoleSession } from '../../lib/session'
import { operationsClient } from '../../operations/client'

// An application's Overview: each environment's state, runtime health, what it runs, its last run and open errors, what
// waits for a decision, and the newest runs. The environment states load one by one after the page, so a slow one blocks
// no row.

const RECENT_RUNS = 5

/** An environment's Operations sources and open errors; `sources` null when the caller may not read them or none answered. */
export interface EnvironmentErrors {
	readonly sources: OperationsSourceHealthDto[] | null
	readonly open: number | null
}

export default createPage()
	.params({ id: 'string' })
	.loader(async ({ params }) => {
		const { access } = await consoleSession()
		const frame = await loadAppFrame(params.id)
		const at = (env: AppEnvDto) => ({ app: params.id, env: env.env })
		const readsRuns = access === null || holdsAtApp(access, CONTROL_ACTIONS.DEPLOY_READ, params.id)
		const decides = access === null || mayDo(access, CONTROL_ACTIONS.ACCESS_APPROVE)
		const readsErrors = access === null || mayDo(access, OPERATIONS_ACTIONS.READ)
		// Secrets need `secret.manage` at the application, as on the console overview, which flags the same gaps.
		const readsSecrets = access === null || holdsAtApp(access, CONTROL_ACTIONS.SECRET_MANAGE, params.id)
		const [runs, approvals, health, secrets, exceptions, perEnv] = await Promise.all([
			overviewRead(readsRuns, () => api.runs.list({ appId: params.id, limit: RECENT_RUNS })),
			overviewRead(decides, () => api.approvals.list()),
			overviewRead(readsErrors, () => operationsClient.health()),
			overviewRead(readsSecrets, () => api.apps.secrets.list({ appId: params.id }).then((list) => list.items)),
			overviewRead(readsRuns, () => api.dataJurisdiction.exceptions({ appId: params.id }).then((list) => list.items)),
			Promise.all(frame.envs.map(async (env) => {
				const [published, last] = await Promise.all([
					publishedRun(env),
					overviewRead(access === null || mayDo(access, CONTROL_ACTIONS.DEPLOY_READ, at(env)), async () => {
						const page = await api.runs.list({ appId: params.id, env: env.env, limit: 1 })
						return page.items[0] ?? null
					}),
				])
				return { env: env.env, published, last }
			})),
		])
		const errors = await Promise.all(frame.envs.map(async (env): Promise<readonly [string, EnvironmentErrors]> => {
			if (health.data === null || (access !== null && !mayDo(access, OPERATIONS_ACTIONS.READ, at(env)))) return [env.env, { sources: null, open: null }]
			// The enabled sources, as the console overview counts them.
			const sources = health.data.sources.filter((source) =>
				source.source.appId === params.id && source.source.environment === env.env && source.source.enabled
			)
			const counts = await Promise.all(
				sources.map((source) =>
					overviewRead(true, () => operationsClient.issues({ sourceId: source.source.id, status: 'open', window: 'all', limit: 1 }))
				),
			)
			const open = counts.every((read) => read.data !== null) ? counts.reduce((sum, read) => sum + (read.data?.summary.open ?? 0), 0) : null
			return [env.env, { sources, open }]
		}))
		return {
			...frame,
			runs,
			exceptions: exceptions.data ?? [],
			waiting: approvals.data?.items.filter((approval) => approval.run.appId === params.id) ?? [],
			perEnv: new Map(perEnv.map((entry) => [entry.env, entry])),
			errors: new Map(errors),
			secretGaps: secrets.data === null ? null : secretGaps(frame.envs, secrets.data),
			secretsUnavailable: secrets.problem === 'unavailable',
			loadedAt: Date.now(),
		}
	})
	.route('/apps/:id')
	.render(reloadable(({ data }) => {
		const { app, envs, runs, waiting, perEnv, errors } = data
		const states = useEnvironmentStates(envs)
		return (
			<AppFrame app={app} envs={envs} tab="overview" states={states}>
				<section>
					<div className="section-head">
						<h2>Environments</h2>
					</div>
					<Table
						colSpan={7}
						isEmpty={envs.length === 0}
						empty={
							<EmptyState
								icon="bay"
								title="No environments yet"
								body={
									<>
										Add one in <Link to="apps/settings" params={{ id: app.id }}>Settings</Link> to give this application an address.
									</>
								}
							/>
						}
						head={
							<tr>
								<th className="grow">Environment</th>
								<th>State</th>
								<th>Runtime health</th>
								<th>Running</th>
								<th>Last run</th>
								<th>Errors</th>
								<th aria-label="Actions" />
							</tr>
						}
					>
						{envs.map((env) => (
							<EnvironmentRow
								key={env.env}
								app={app}
								env={env}
								state={states.get(env.env) ?? { kind: 'reading' }}
								published={perEnv.get(env.env)?.published ?? null}
								last={perEnv.get(env.env)?.last ?? { data: null, problem: 'unavailable' }}
								errors={errors.get(env.env) ?? { sources: null, open: null }}
								missingSecrets={data.secretGaps?.get(env.env) ?? []}
								secretsUnavailable={data.secretsUnavailable}
								loadedAt={data.loadedAt}
							/>
						))}
					</Table>
				</section>
				<JurisdictionExceptionsSection exceptions={data.exceptions} />
				{waiting.length > 0 && <WaitingApprovals waiting={waiting} />}
				{runs.data !== null && <RecentRunsSection appId={app.id} runs={runs.data.items} />}
			</AppFrame>
		)
	}))

/** The run an environment publishes, by its id: never a guess from the newest run. */
async function publishedRun(env: AppEnvDto): Promise<RunDto | null> {
	if (env.publishedRunId === null) return null
	return api.runs.get({ runId: env.publishedRunId }).catch(() => null)
}

/**
 * One environment's row. A deploy waiting for a decision is listed once, in "Waiting for a decision" below the table,
 * not here again; a missing secret has no other place on the page, so its row names it.
 */
export function EnvironmentRow({ app, env, state, published, last, errors, missingSecrets, secretsUnavailable, loadedAt }: {
	app: Pick<AppDto, 'id' | 'defaultBranch'>
	env: AppEnvDto
	state: EnvironmentState
	published: RunDto | null
	last: OverviewRead<RunDto | null>
	errors: EnvironmentErrors
	missingSecrets: readonly string[]
	secretsUnavailable: boolean
	loadedAt: number
}) {
	const health = runtimeHealth(errors.sources, loadedAt)
	const shown = openErrors(errors.sources, errors.open)
	const [only] = errors.sources ?? []
	// The Errors page narrows to one source; an environment with several has no page of its own errors.
	const errorFilter = errors.sources?.length === 1 && only !== undefined ? { window: 'all', source: only.source.id } : null
	return (
		<tr>
			<td>
				<div className="cell-stack">
					<strong>{env.env}</strong>
					<span className="muted small">{env.publicOrigin?.replace(/^https?:\/\//, '') ?? env.domain ?? 'No public address'}</span>
					<EnvironmentIssues issues={environmentIssues({ appId: env.appId, env: env.env, state, missingSecrets, secretsUnavailable })} />
				</div>
			</td>
			<td>
				<Status lamp={stateLamp(state)}>{stateLabel(state)}</Status>
			</td>
			<td>
				<div className="cell-stack">
					<Status lamp={health.lamp}>{health.label}</Status>
					<span className="muted small">{health.note}</span>
				</div>
			</td>
			<td>
				{env.publishedRunId === null ? <span className="muted">Not published</span> : (
					<div className="cell-stack">
						<Link to="runs/detail" params={{ id: env.publishedRunId }}>
							<code>{published === null ? 'Published run' : shortSha(published.commitSha)}</code>
						</Link>
						{published?.finishedAt != null && <span className="muted small">{fmtAgo(published.finishedAt)}</span>}
					</div>
				)}
			</td>
			<td>
				{last.data === null
					? <span className="muted">{last.problem === null ? 'None' : 'Unknown'}</span>
					: (
						<div className="cell-stack">
							<Link to="runs/detail" params={{ id: last.data.id }}>
								<RunStatus status={last.data.status} />
							</Link>
							<span className="muted small" title={fmtStamp(last.data.createdAt)}>{fmtAgo(last.data.createdAt)}</span>
						</div>
					)}
			</td>
			<td>
				<div className="cell-stack">
					{shown.kind === 'unknown'
						? <span className="muted">Unknown</span>
						: shown.open === 0
						? <span className="muted">0 open</span>
						: errorFilter === null
						? <span>{shown.open} open</span>
						: <Link to="operations/errors" params={errorFilter}>{shown.open} open</Link>}
					{shown.note !== null && <span className="muted small">{shown.note}</span>}
				</div>
			</td>
			<td>
				<DeployButton app={app} env={env} running={published?.commitSha ?? null} />
			</td>
		</tr>
	)
}

/** One thing about an environment that asks a person to act, or that the state's word leaves out (`quiet`). */
interface EnvironmentIssue {
	key: string
	text: ReactNode
	action: ReactNode | null
	quiet: boolean
}

/**
 * What the environment's row says beyond its state's lamp and word, most pressing first: why the data is not live, with
 * the tab that acts on it, then the secrets it lacks. The row shows the first and counts the rest, so the State cell
 * keeps one lamp and one word however much is wrong.
 */
export function environmentIssues({ appId, env, state, missingSecrets, secretsUnavailable }: {
	appId: string
	env: string
	state: EnvironmentState
	missingSecrets: readonly string[]
	secretsUnavailable: boolean
}): EnvironmentIssue[] {
	const issues: EnvironmentIssue[] = []
	const data = (label: string) => <Link to="apps/data" params={{ id: appId, env }}>{label}</Link>
	switch (state.kind) {
		case 'operation':
			issues.push({
				key: 'data',
				text: `${state.operation.state === 'running' ? 'Started' : 'Failed'} ${fmtAgo(state.operation.updatedAt)} at step ${state.operation.step}`,
				action: data(state.operation.state === 'running' ? 'Open Data' : 'Recover in Data'),
				quiet: false,
			})
			break
		case 'boot-failure':
			issues.push({ key: 'data', text: 'The application failed to boot', action: data('Open Data'), quiet: false })
			break
		case 'mode':
			issues.push({ key: 'data', text: 'Maintenance is on', action: data('Open Data'), quiet: false })
			break
		case 'suspended':
			issues.push({ key: 'data', text: `Control took it offline ${fmtAgo(state.at)}`, action: null, quiet: false })
			break
		default: {
			const note = stateNote(state)
			if (note !== null) issues.push({ key: 'data', text: note, action: data('Open Data'), quiet: true })
		}
	}
	if (missingSecrets.length > 0) {
		const shown = missingSecrets.slice(0, 2)
		issues.push({
			key: 'secrets',
			text: (
				<>
					{missingSecrets.length === 1 ? 'Secret' : `${missingSecrets.length} secrets`} <code>{shown.join(', ')}</code>
					{`${missingSecrets.length > shown.length ? ' and more' : ''} missing here, set on another environment`}
				</>
			),
			action: <Link to="apps/secrets" params={{ id: appId }}>Set secrets</Link>,
			quiet: false,
		})
	}
	if (secretsUnavailable) issues.push({ key: 'secrets-unknown', text: 'Missing secrets could not be checked', action: null, quiet: true })
	// What asks a person to act leads; a note on what the console cannot read follows it.
	return [...issues.filter((issue) => !issue.quiet), ...issues.filter((issue) => issue.quiet)]
}

/** Under the environment's name: its first issue with the link that acts on it, and the others folded behind a count. */
function EnvironmentIssues({ issues }: { issues: readonly EnvironmentIssue[] }) {
	const [first, ...rest] = issues
	if (first === undefined) return null
	const line = (issue: EnvironmentIssue) => (
		<span className={`env-issue small${issue.quiet ? ' muted' : ''}`}>
			{issue.text}
			{issue.action !== null && <>{' · '}{issue.action}</>}
		</span>
	)
	return (
		<>
			{line(first)}
			{rest.length > 0 && (
				<details className="env-issue-more small">
					<summary>{rest.length} more</summary>
					{rest.map((issue) => <div key={issue.key}>{line(issue)}</div>)}
				</details>
			)}
		</>
	)
}
