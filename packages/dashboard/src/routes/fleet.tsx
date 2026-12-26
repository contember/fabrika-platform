import { createPage, Link, useNavigate } from '@buzola/router'
import { type ReactNode, useEffect, useState } from 'react'
import { Clip } from '../components/Clip'
import { FilterGroup } from '../components/FilterGroup'
import { Icon } from '../components/Icon'
import { reloadable } from '../components/Reloadable'
import { SearchField } from '../components/SearchField'
import { Snapshot } from '../components/Snapshot'
import { Chip, Status } from '../components/Status'
import { EmptyState, Table } from '../components/Table'
import { flagCount, FLEET_FLAGS, type FleetData, type FleetFlag, type FleetRow, loadFleet, UNUSED_AFTER_DAYS, visibleFleet } from '../lib/fleet'
import { filterOf, type FleetFilter, FleetLoads } from '../lib/fleet-loads'
import { fmtAgo, fmtStamp, NONE, shortSha } from '../lib/format'
import type { OverviewRead } from '../lib/overview'
import type { OwnerRead } from '../lib/owner'
import { consoleSession } from '../lib/session'

// Fleet: one row per environment of the installation, with what each plane knows of it (`lib/fleet.ts`). The filters
// live in the page's address and work on the rows already loaded.

const FLAG_LABELS: Record<FleetFlag, string> = {
	'no-owner': 'No owner',
	unused: 'Unused',
	'framework-refused': 'Framework refused',
	'framework-floor': 'Framework at the floor',
	'framework-behind': 'Framework behind',
	'framework-unknown': 'Framework unknown',
	'idle-sandboxes': 'Idle sandboxes',
}

/** What each flag means, said under the filters while it is on. */
const FLAG_HINTS: Record<FleetFlag, string> = {
	'no-owner': 'The application names no owner, or the account of the one it names is disabled or gone.',
	unused: `Older than ${UNUSED_AFTER_DAYS} days, and in the last ${UNUSED_AFTER_DAYS} nobody signed in and nothing was released. `
		+ 'Public, API-key and job traffic does not count, nor does a sign-in from before Fabrika 0.4, the first release that records them.',
	'framework-refused': "The platform no longer deploys this framework release: raise the application's pin first.",
	'framework-floor': 'The oldest framework release the platform deploys: a later platform release drops it.',
	'framework-behind': 'An older framework release that the platform still deploys.',
	'framework-unknown': 'Published before the platform recorded the framework release; the next deploy records it.',
	'idle-sandboxes': 'The environment keeps dev sandboxes and every one of them is parked.',
}

const loads = new FleetLoads(async () => loadFleet(await consoleSession()))

export default createPage()
	.params({ flag: '?string', q: '?string' })
	.loader(({ params }) => loads.load(filterOf(params)))
	.route('/fleet')
	.render(reloadable(({ data, params, invalidate }) => {
		const navigate = useNavigate()
		useEffect(() => loads.open(), [])
		return (
			<FleetView
				key={data.view}
				data={data.fleet}
				initialFilter={filterOf(params)}
				refresh={invalidate}
				onFilter={(filter) => {
					loads.choose(filter)
					navigate('fleet', {
						params: { flag: filter.flag ?? undefined, q: filter.query || undefined },
						replace: true,
						resetScroll: false,
					})
				}}
			/>
		)
	}))

export function FleetView({ data, initialFilter, refresh, onFilter }: {
	data: FleetData
	initialFilter: FleetFilter
	refresh: () => void
	onFilter: (filter: FleetFilter) => void
}) {
	const [filter, setFilter] = useState(initialFilter)
	const { rows, platform, orphanedSandboxHosts, unavailable } = data
	const shown = visibleFleet(rows, filter.flag, filter.query)
	const unchecked = filter.flag === null ? 0 : rows.filter((row) => filter.flag !== null && row.flags[filter.flag] === null).length

	function apply(next: FleetFilter) {
		if (next.flag === filter.flag && next.query === filter.query) return
		setFilter(next)
		onFilter(next)
	}

	return (
		<>
			<div className="page-head">
				<div className="page-head-row">
					<div>
						<h1>Fleet</h1>
						<p className="hint">
							Every environment of this installation: who to ask about it, whether anyone uses it and what it runs. The platform is {platform.release}{' '}
							and deploys framework {platform.floor} and newer.
						</p>
					</div>
					<div className="ov-head-actions">
						<Snapshot loadedAt={data.loadedAt} label="Refresh fleet" onRefresh={refresh} />
					</div>
				</div>
			</div>

			{unavailable.length > 0 && (
				<p className="notice" role="status">
					<Icon name="alert" size={15} />
					<span>Could not load {unavailable.join(' and ')}. Nothing else on this page is affected.</span>
				</p>
			)}
			{orphanedSandboxHosts.length > 0 && (
				<p className="notice" role="status">
					<Icon name="bay" size={15} />
					<span>
						{orphanedSandboxHosts.length === 1 ? 'A namespace keeps' : `${orphanedSandboxHosts.length} namespaces keep`}{' '}
						a dev sandbox host with no dev environment: {orphanedSandboxHosts.map((id, index) => (
							<span key={id}>
								{index > 0 && ', '}
								<Link to="namespaces/detail" params={{ id }}>{id}</Link>
							</span>
						))}.
					</span>
				</p>
			)}

			{rows.length > 0 && (
				<div className="filters">
					<FilterGroup
						label="Filter environments"
						options={[
							{ value: 'all', label: 'All', count: rows.length },
							...FLEET_FLAGS.map((flag) => ({ value: flag, label: FLAG_LABELS[flag], count: flagCount(rows, flag) })),
						]}
						value={filter.flag ?? 'all'}
						onChange={(value) => apply({ ...filter, flag: value === 'all' ? null : value })}
					/>
					<SearchField
						label="Search"
						value={filter.query}
						onChange={(query) => apply({ ...filter, query })}
						placeholder="Application, environment or owner's name"
					/>
					<span className="count">{shown.length} of {rows.length}</span>
				</div>
			)}
			{filter.flag !== null && rows.length > 0 && (
				<p className="hint">
					{FLAG_HINTS[filter.flag]}
					{unchecked > 0
						&& ` ${unchecked === 1 ? 'One environment' : `${unchecked} environments`} could not be checked and ${
							unchecked === 1 ? 'is' : 'are'
						} not listed.`}
				</p>
			)}

			<Table
				layout="stack-narrow"
				colSpan={7}
				isEmpty={shown.length === 0}
				empty={rows.length === 0
					? <EmptyState icon="fleet" title="No environments yet" body="An application's environments are added in its settings." />
					: <EmptyState icon="search" title="No environments match" body="Try another filter or a shorter search." />}
				head={
					<tr>
						<th className="grow">Environment</th>
						<th>State and framework</th>
						<th>Owner</th>
						<th>Last release</th>
						<th>Last sign-in, people</th>
						<th>Errors</th>
						<th>Last backup</th>
					</tr>
				}
			>
				{shown.map((row) => <EnvironmentRow key={`${row.env.appId}@${row.env.env}`} row={row} data={data} />)}
			</Table>
		</>
	)
}

function EnvironmentRow({ row, data }: { row: FleetRow; data: FleetData }) {
	const { env } = row
	const now = data.loadedAt
	return (
		<tr className="row-link fleet-row">
			<td className="stack-full">
				<div className="ov-app-name">
					<Link to="apps/detail" params={{ id: env.appId }} className="row-link-target">{env.appId}</Link>
					<Chip>{env.env}</Chip>
					{env.kind === 'dev' && env.env !== 'dev' && <Chip>dev</Chip>}
					{env.authoring && <Chip title="Agents may author this environment">authoring</Chip>}
					{env.protected && (
						<span title="Protected: a change of access waits for a person">
							<Icon name="lock" size={12} />
							<span className="sr-only">protected</span>
						</span>
					)}
				</div>
				<Clip className="muted small" value={env.publicOrigin?.replace(/^https?:\/\//, '') ?? env.domain ?? 'No public address'} />
				<Development env={env} now={now} />
			</td>
			<Fact label="State and framework">
				<State env={env} now={now} />
				<Framework env={env} />
			</Fact>
			<Fact label="Owner">
				<Owner owner={row.owner} id={env.ownerId} />
			</Fact>
			<Fact label="Last release">
				{env.lastRelease === null ? <span className="muted">Never</span> : (
					<>
						<span>
							<Link to="runs/detail" params={{ id: env.lastRelease.runId }}>
								<code>{env.lastRelease.commitSha === null ? 'Run' : shortSha(env.lastRelease.commitSha)}</code>
							</Link>{' '}
							<Ago at={env.lastRelease.finishedAt} now={now} />
						</span>
						<ReleaseActor actor={env.lastRelease.actor} owners={data.owners} />
					</>
				)}
			</Fact>
			<Fact label="Last sign-in, people">
				<Read read={row.signIns}>
					{(signIns) =>
						signIns.lastSignInAt === null ? <span className="muted">Never</span> : (
							<>
								<Ago at={signIns.lastSignInAt} now={now} />
								<span className="muted small" title="People whose last sign-in is at most 30 and 90 days old">
									{signIns.people30d} in 30 d, {signIns.people90d} in 90 d
								</span>
							</>
						)}
				</Read>
			</Fact>
			<Fact label="Errors">
				<Read read={row.errors}>
					{(errors) =>
						errors.sources === 0 ? <span className="muted">No telemetry</span> : (
							<>
								{errors.open === 0
									? <span className="muted">0 open</span>
									// The Errors page opens one source, so the sum over several has no page to link to.
									: errors.sourceId === null
									? <span>{errors.open} open</span>
									: <Link to="operations/errors" params={{ window: 'all', source: errors.sourceId }}>{errors.open} open</Link>}
								{errors.lastEventAt !== null && (
									<span className="muted small">
										last <Ago at={errors.lastEventAt} now={now} />
									</span>
								)}
							</>
						)}
				</Read>
			</Fact>
			<Fact label="Last backup">
				<Backup backup={env.backup} storage={env.storage} now={now} />
			</Fact>
		</tr>
	)
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<td data-label={label}>
			<div className="cell-stack">{children}</div>
		</td>
	)
}

function Ago({ at, now }: { at: number | null; now: number }) {
	return at === null ? <span className="muted">{NONE}</span> : <span title={fmtStamp(at)}>{fmtAgo(at, now)}</span>
}

/** A cell of another plane: its value, or why there is none, which never reads as an empty one. */
function Read<T>({ read, children }: { read: OverviewRead<T>; children: (data: T) => ReactNode }) {
	return read.problem === null ? children(read.data) : <Unread problem={read.problem} />
}

function Unread({ problem }: { problem: 'forbidden' | 'unavailable' }) {
	return problem === 'forbidden'
		? <span className="muted small" title="Your access does not include it">Not readable</span>
		: <span className="muted small" title="The service that keeps it did not answer">Unavailable</span>
}

/**
 * Control's own facts. Whether the environment's data admits requests is a live call to each one, left to its page, so
 * the lamp is not green: green says the object confirmed it (`stateLamp`).
 */
function State({ env, now }: { env: FleetRow['env']; now: number }) {
	if (env.suspendedAt !== undefined) {
		return (
			<Status lamp="stop">
				Offline · <Ago at={env.suspendedAt} now={now} />
			</Status>
		)
	}
	return env.published === null ? <Status lamp="idle">Not published</Status> : <Status lamp="idle">Published</Status>
}

function Owner({ owner, id }: { owner: OwnerRead | null; id: string | null }) {
	if (owner === null) return <span className="muted">No owner</span>
	switch (owner.kind) {
		case 'person':
			return (
				<>
					<span className="fleet-person truncate" title={owner.email === null ? owner.label : `${owner.label}, ${owner.email}`}>{owner.label}</span>
					{owner.disabled && <span className="muted small">account disabled</span>}
				</>
			)
		case 'gone':
			return <span className="muted" title={id ?? undefined}>Account gone</span>
		case 'unread':
			return <Unread problem={owner.problem} />
	}
}

function Backup({ backup, storage, now }: { backup: FleetRow['env']['backup']; storage: FleetRow['env']['storage']; now: number }) {
	if (backup === undefined) return <Unread problem="forbidden" />
	// The operator's Postgres: its operator backs it up, neither the platform nor the provider's backups page.
	if (backup === null && storage === 'postgres') {
		return <span className="muted" title="The data is in a Postgres database its operator runs and backs up">Operator's backups</span>
	}
	// Control backs nothing up here and does not know whether the provider does: that is that page's live read.
	if (backup === null) return <Link to="settings/backups">Provider backups</Link>
	return (
		<>
			{backup.lastSucceededAt === null ? <span className="muted">Never</span> : <Ago at={backup.lastSucceededAt} now={now} />}
			{!backup.daily && <span className="muted small">daily off</span>}
		</>
	)
}

/** Who released it, in the words Control's actor allows; its id stays in the tooltip. */
function ReleaseActor({ actor, owners }: { actor: string | null; owners: FleetData['owners'] }) {
	if (actor === null) return null
	const [kind, id = ''] = actor.split(':', 2)
	const person = owners.get(id)
	const name = person?.kind === 'person' ? person.label : null
	const label = name === null ? ACTOR_KINDS.get(kind ?? '') ?? actor : kind === 'oauth' ? `${name}, by an agent` : name
	return <span className="fleet-person truncate muted small" title={name === null ? actor : label}>{label}</span>
}

const ACTOR_KINDS: ReadonlyMap<string, string> = new Map([
	['user', 'by a person'],
	['oauth', 'by an agent'],
	['service', 'by a key'],
	['webhook', 'by a push'],
	['poll', 'by a poll'],
])

function Framework({ env }: { env: FleetRow['env'] }) {
	if (env.published === null) return null
	if (env.framework === null) {
		return (
			<span className="muted small" title={FLAG_HINTS['framework-unknown']}>
				framework unknown
			</span>
		)
	}
	const { release, standing } = env.framework
	switch (standing) {
		case 'refused':
			return (
				<Status lamp="stop" title={FLAG_HINTS['framework-refused']}>
					<code>{release}</code> refused
				</Status>
			)
		case 'floor':
			return (
				<Status lamp="wait" title={FLAG_HINTS['framework-floor']}>
					<code>{release}</code> at the floor
				</Status>
			)
		case 'behind':
			return (
				<span className="muted small" title={FLAG_HINTS['framework-behind']}>
					<code>{release}</code> behind
				</span>
			)
		case 'current':
			return (
				<span className="muted small">
					<code>{release}</code>
				</span>
			)
	}
}

/** What agents and people keep open in the environment; most keep nothing, so it takes a line and not a column. */
function Development({ env, now }: { env: FleetRow['env']; now: number }) {
	const { sandboxes, workspaces } = env
	const ready = sandboxes === null ? 0 : sandboxes.ready - sandboxes.parked
	const states = sandboxes === null ? [] : [
		...(ready > 0 ? [`${ready} ready`] : []),
		...(sandboxes.parked > 0 ? [`${sandboxes.parked} parked`] : []),
		...(sandboxes.creating > 0 ? [`${sandboxes.creating} creating`] : []),
		...(sandboxes.removing > 0 ? [`${sandboxes.removing} removing`] : []),
	]
	return (
		<>
			{states.length > 0 && (
				<div className="muted small">
					Dev sandboxes: {states.join(', ')}
					{sandboxes?.oldestActivityAt != null && (
						<>
							, oldest use <Ago at={sandboxes.oldestActivityAt} now={now} />
						</>
					)}
				</div>
			)}
			{workspaces.open > 0 && (
				<div className="muted small">
					{workspaces.open} open {workspaces.open === 1 ? 'workspace' : 'workspaces'}
					{workspaces.oldestCreatedAt !== null && (
						<>
							, oldest <Ago at={workspaces.oldestCreatedAt} now={now} />
						</>
					)}
				</div>
			)}
		</>
	)
}
