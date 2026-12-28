import { createPage, Link } from '@buzola/router'
import { INSTALLATION_ENVIRONMENT, type OperationsSourceHealthDto } from '@fabrika/operations-contract/operator-api'
import { reloadable } from '../../../components/Reloadable'
import { type Lamp, Status } from '../../../components/Status'
import { fmtDate } from '../../../lib/format'
import { healthLamp, runtimeHealth } from '../../../lib/health'
import { tableFrame } from '../../../lib/table-frame'
import { operationsClient } from '../../../operations/client'
import { PageHead } from '../../../operations/components/PageHead'

/**
 * Trouble first: a failing source, then a degraded one, then one whose signal is stale, unavailable or unknown (the
 * quiet lamp), then a healthy one. A disabled source shares the quiet lamp but says nothing is wrong, so it goes last
 * of all (`rowRank`).
 */
const LAMP_RANK: Readonly<Record<Lamp, number>> = { stop: 0, run: 1, wait: 2, idle: 3, ok: 4 }
const DISABLED_RANK = 5

function rowRank(row: SourceRow): number {
	return row.source.source.enabled ? LAMP_RANK[row.lamp] : DISABLED_RANK
}

interface SourceRow {
	readonly source: OperationsSourceHealthDto
	readonly lamp: Lamp
	readonly text: string
	readonly note: string | undefined
	readonly telemetry: string
	readonly http: string
	readonly httpNote: string | undefined
}

/**
 * One source's overall state: the worse of its telemetry and its HTTP checks, said with the reason. Telemetry and HTTP
 * stay beside it as their own columns, in words, so the lamp is the one place the eye goes.
 */
export function sourceRow(source: OperationsSourceHealthDto, now: number): SourceRow {
	const health = runtimeHealth([source], now)
	const telemetry = source.source.enabled ? source.telemetryState : 'disabled'
	const telemetryLamp = healthLamp(telemetry)
	const http = source.source.enabled ? health.label : 'Disabled'
	const base = { source, telemetry, http, httpNote: health.note }
	if (!source.source.enabled) return { ...base, lamp: 'idle', text: 'Disabled', note: undefined }
	// No enabled HTTP check says nothing either way: the telemetry alone decides, and the HTTP column says it is unwatched.
	if (!health.monitored) return { ...base, lamp: telemetryLamp, text: `Telemetry ${telemetry}`, note: undefined }
	if (LAMP_RANK[health.lamp] < LAMP_RANK[telemetryLamp]) {
		return { ...base, lamp: health.lamp, text: `HTTP ${health.label.toLowerCase()}`, note: health.note }
	}
	if (LAMP_RANK[telemetryLamp] < LAMP_RANK[health.lamp]) return { ...base, lamp: telemetryLamp, text: `Telemetry ${telemetry}`, note: undefined }
	if (telemetryLamp === 'ok') return { ...base, lamp: 'ok', text: 'Healthy', note: undefined }
	return { ...base, lamp: health.lamp, text: `HTTP ${health.label.toLowerCase()}, telemetry ${telemetry}`, note: health.note }
}

/** Where a source runs, under its name: the installation's own source is named, not shown by its reserved coordinate. */
export function sourceNote(source: OperationsSourceHealthDto): string {
	return source.source.environment === INSTALLATION_ENVIRONMENT
		? 'the installation itself'
		: `${source.source.environment} · ${source.source.serviceKey}`
}

export function sortedRows(sources: readonly OperationsSourceHealthDto[], now: number): SourceRow[] {
	// Sorting is stable: sources keep their catalog order within one rank.
	return sources.map((source) => sourceRow(source, now)).sort((a, b) => rowRank(a) - rowRank(b))
}

export default createPage()
	.loader(async () => ({ health: await operationsClient.health(), loadedAt: Date.now() }))
	.route('/operations/health')
	.render(reloadable(({ data }) => (
		<>
			<PageHead
				title="Health and telemetry"
				description="Every visible source, the ones in trouble first: its state and why, then its telemetry and HTTP checks."
			/>
			<div className="table-wrap" ref={tableFrame}>
				<table aria-label="Operations health">
					<thead>
						<tr>
							<th>Status</th>
							<th className="grow">Source</th>
							<th>Telemetry</th>
							<th>HTTP checks</th>
							<th>Latest HTTP observation</th>
							<th>HTTP health</th>
						</tr>
					</thead>
					<tbody>
						{data.health.sources.length === 0
							? (
								<tr>
									<td colSpan={6} className="empty">
										No sources are visible. The control catalog must reconcile before health signals appear.
									</td>
								</tr>
							)
							: sortedRows(data.health.sources, data.loadedAt).map((row) => {
								const { source } = row
								const enabled = source.httpChecks.filter((check) => source.source.enabled && check.enabled)
								const latest = source.httpChecks
									.flatMap((check) => check.current === null ? [] : [check.current])
									.sort((left, right) => right.observedAt - left.observedAt)[0] ?? null
								return (
									<tr key={source.source.id} className="row-link">
										<td>
											<Status lamp={row.lamp} {...(row.note === undefined ? {} : { title: row.note })}>{row.text}</Status>
										</td>
										<td>
											<Link to="operations/sources/detail" params={{ sourceId: source.source.id }} className="row-link-target">
												<strong>{source.source.displayName}</strong>
											</Link>
											<div className="cell-note">
												{sourceNote(source)}
											</div>
										</td>
										<td className="muted">{row.telemetry}</td>
										<td>{enabled.length} enabled / {source.httpChecks.length}</td>
										<td>{fmtDate(latest === null ? null : latest.observedAt / 1000, 'never')}</td>
										<td className="muted" {...(row.httpNote === undefined ? {} : { title: row.httpNote })}>{row.http}</td>
									</tr>
								)
							})}
					</tbody>
				</table>
			</div>
		</>
	)))
