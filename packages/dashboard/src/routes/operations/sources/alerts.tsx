import { createPage, Link } from '@buzola/router'
import type { OperationsAlertKind } from '@fabrika/operations-contract/operator-api'
import { useState } from 'react'
import { Clip } from '../../../components/Clip'
import { reloadable } from '../../../components/Reloadable'
import { fmtAgo, fmtStamp } from '../../../lib/format'
import { tableFrame } from '../../../lib/table-frame'
import { operationsClient } from '../../../operations/client'

const APPLICATION_ALERT_KINDS: OperationsAlertKind[] = [
	'new_issue',
	'regression',
	'spike',
	'failed_check',
	'recovery',
	'unhealthy_telemetry',
]
/** The installation source carries sign-in alerts only; it is the one source with sign-in thresholds. */
const INSTALLATION_ALERT_KINDS: OperationsAlertKind[] = ['security']

export default createPage()
	.params({ sourceId: 'string' })
	.loader(async ({ params }) => {
		const [source, alerts] = await Promise.all([
			operationsClient.source({ sourceId: params.sourceId }),
			operationsClient.alerts({ sourceId: params.sourceId }),
		])
		return { source: source.source, alerts }
	})
	.route('/operations/sources/:sourceId/alerts')
	.render(reloadable(({ data, invalidate }) => {
		const security = data.alerts.security
		const kinds = security === null ? APPLICATION_ALERT_KINDS : INSTALLATION_ALERT_KINDS
		const [threshold, setThreshold] = useState(String(data.alerts.spike?.threshold ?? 20))
		const [accountThreshold, setAccountThreshold] = useState(String(security?.accountThreshold ?? ''))
		const [installationThreshold, setInstallationThreshold] = useState(String(security?.installationThreshold ?? ''))
		const [scope, setScope] = useState<OperationsAlertKind>(kinds[0] ?? 'new_issue')
		const [target, setTarget] = useState('')
		const [busy, setBusy] = useState(false)
		const [error, setError] = useState<string | null>(null)

		async function perform(action: () => Promise<unknown>): Promise<boolean> {
			setBusy(true)
			setError(null)
			try {
				await action()
				invalidate()
				return true
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : 'Alert settings could not be changed.')
				return false
			} finally {
				setBusy(false)
			}
		}

		return (
			<>
				<Link to="operations/sources/detail" params={{ sourceId: data.source.id }} className="back-link">← {data.source.displayName}</Link>
				<div className="page-head">
					<p className="eyebrow">Alert routing</p>
					<h1>{data.source.displayName}</h1>
					<p className="hint">
						{security === null
							? 'Configure issue, health and telemetry notifications. Stored destinations remain redacted.'
							: 'Configure sign-in security notifications. Stored destinations remain redacted.'}
					</p>
				</div>
				{error && <p className="error-text" role="alert">{error}</p>}

				<div className="board">
					{security !== null && (
						<section className="card">
							<div className="card-head">
								<h2>Sign-in thresholds</h2>
							</div>
							<div className="card-body form">
								<label>
									Refused sign-ins per account in 15 minutes
									<input
										type="number"
										min={1}
										value={accountThreshold}
										onChange={(event) => setAccountThreshold(event.target.value)}
									/>
								</label>
								<label>
									Refused sign-ins across the installation in 15 minutes
									<input
										type="number"
										min={1}
										value={installationThreshold}
										onChange={(event) => setInstallationThreshold(event.target.value)}
									/>
								</label>
								<div className="form-row">
									<button
										type="button"
										className="primary"
										disabled={busy || !positiveInteger(accountThreshold) || !positiveInteger(installationThreshold)}
										onClick={() =>
											perform(() =>
												operationsClient.updateSecurityAlert({
													sourceId: data.source.id,
													input: {
														accountThreshold: Number(accountThreshold),
														installationThreshold: Number(installationThreshold),
													},
												})
											)}
									>
										Save
									</button>
								</div>
								<p className="hint">Each privileged sign-in alerts on its own. Nothing is sent until a Security rule and channel are enabled.</p>
							</div>
						</section>
					)}
					{security === null && (
						<section className="card">
							<div className="card-head">
								<h2>Spike detection</h2>
							</div>
							<div className="card-body">
								<label>
									Events in the evaluation window
									<input
										type="number"
										min={1}
										value={threshold}
										onChange={(event) => setThreshold(event.target.value)}
									/>
								</label>
								<div className="form-row">
									<button
										type="button"
										className="primary"
										disabled={busy || Number(threshold) < 1}
										onClick={() =>
											perform(() =>
												operationsClient.updateSpikeAlert({
													sourceId: data.source.id,
													input: {
														threshold: Number(threshold),
														enabled: true,
													},
												})
											)}
									>
										Save and enable
									</button>
									<button
										type="button"
										disabled={busy || data.alerts.spike === null}
										onClick={() =>
											perform(() =>
												operationsClient.updateSpikeAlert({
													sourceId: data.source.id,
													input: {
														threshold: data.alerts.spike?.threshold ?? Number(threshold),
														enabled: false,
													},
												})
											)}
									>
										Disable
									</button>
								</div>
							</div>
						</section>
					)}

					<section className="card">
						<div className="card-head">
							<h2>Event rules</h2>
						</div>
						<div className="card-body flush">
							<div className="feed">
								{kinds.map((kind) => {
									const enabled = data.alerts.rules.find((rule) => rule.kind === kind)?.enabled ?? false
									return (
										<div className="feed-row" key={kind}>
											<span className="feed-main">
												<strong className="feed-title">{label(kind)}</strong>
												<span className="feed-meta">{enabled ? 'Enabled' : 'Disabled'}</span>
											</span>
											<button
												type="button"
												className="small"
												disabled={busy}
												aria-label={`${enabled ? 'Disable' : 'Enable'} ${label(kind)} alerts`}
												onClick={() => perform(() => operationsClient.updateAlertRule({ sourceId: data.source.id, kind, input: { enabled: !enabled } }))}
											>
												{enabled ? 'Disable' : 'Enable'}
											</button>
										</div>
									)
								})}
							</div>
						</div>
					</section>
				</div>

				<section>
					<div className="section-head">
						<h2>Webhook channels</h2>
					</div>
					<div className="table-wrap" ref={tableFrame}>
						<table aria-label={`Webhook channels for ${data.source.displayName}`}>
							<thead>
								<tr>
									<th>Scope</th>
									<th className="grow">Destination</th>
									<th>State</th>
									<th>
										<span className="sr-only">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{data.alerts.channels.length === 0
									? (
										<tr>
											<td colSpan={4} className="empty">No webhook channels configured.</td>
										</tr>
									)
									: data.alerts.channels.map((channel) => (
										<tr key={channel.id}>
											<td>{label(channel.scope)}</td>
											<td>
												<code>{channel.targetDisplay}</code>
												<div className="muted small">
													ID <Clip code value={channel.id} />
												</div>
											</td>
											<td>{channel.enabled ? 'enabled' : 'disabled'}</td>
											<td>
												<div className="row-actions">
													<button
														type="button"
														className="small"
														disabled={busy}
														aria-label={`${channel.enabled ? 'Disable' : 'Enable'} ${label(channel.scope)} webhook ${channel.targetDisplay}`}
														onClick={() =>
															perform(() =>
																operationsClient.updateAlertChannel({
																	sourceId: data.source.id,
																	channelId: channel.id,
																	input: {
																		scope: channel.scope,
																		type: 'webhook',
																		enabled: !channel.enabled,
																	},
																})
															)}
													>
														{channel.enabled ? 'Disable' : 'Enable'}
													</button>
													<button
														type="button"
														className="danger small"
														disabled={busy}
														aria-label={`Delete ${label(channel.scope)} webhook ${channel.targetDisplay}`}
														onClick={() => perform(() => operationsClient.deleteAlertChannel({ sourceId: data.source.id, channelId: channel.id }))}
													>
														Delete
													</button>
												</div>
											</td>
										</tr>
									))}
							</tbody>
						</table>
					</div>
				</section>

				<section className="card">
					<div className="card-head">
						<h2>Add webhook channel</h2>
					</div>
					<div className="card-body">
						<div className="form-row">
							<label>
								Alert scope
								<select value={scope} onChange={(event) => setScope(readKind(kinds, event.target.value))}>
									{kinds.map((kind) => <option key={kind} value={kind}>{label(kind)}</option>)}
								</select>
							</label>
							<label className="field-wide">
								Webhook URL
								<input
									type="url"
									value={target}
									onChange={(event) => setTarget(event.target.value)}
									placeholder="https://hooks.example.test/…"
									autoComplete="off"
								/>
							</label>
							<button
								type="button"
								className="primary"
								disabled={busy || target.trim() === ''}
								onClick={async () => {
									const created = await perform(() =>
										operationsClient.createAlertChannel({
											sourceId: data.source.id,
											input: {
												scope,
												type: 'webhook',
												target: target.trim(),
												enabled: true,
											},
										})
									)
									if (created) setTarget('')
								}}
							>
								Add channel
							</button>
						</div>
						<p className="hint">The complete URL is write-only. The API returns only a redacted destination.</p>
					</div>
				</section>

				<section>
					<div className="section-head">
						<h2>Notification deliveries</h2>
					</div>
					<div className="table-wrap" ref={tableFrame}>
						<table aria-label={`Notification deliveries for ${data.source.displayName}`}>
							<thead>
								<tr>
									<th>Created</th>
									<th>Alert</th>
									<th className="grow">Destination</th>
									<th>Attempts</th>
									<th>Status</th>
								</tr>
							</thead>
							<tbody>
								{data.alerts.deliveries.length === 0
									? (
										<tr>
											<td colSpan={5} className="empty">No notifications have been queued.</td>
										</tr>
									)
									: data.alerts.deliveries.map((delivery) => {
										const destination = data.alerts.channels.find((channel) => channel.id === delivery.channelId)?.targetDisplay ?? 'Removed channel'
										return (
											<tr key={delivery.id}>
												<td title={fmtStamp(delivery.createdAt / 1000)}>{fmtAgo(delivery.createdAt / 1000)}</td>
												<td>{label(delivery.kind)}</td>
												<td>
													<code>{destination}</code>
												</td>
												<td>
													<details>
														<summary>{delivery.attemptCount} / {delivery.maxAttempts}</summary>
														{delivery.attempts.length === 0
															? <p className="hint">Waiting for the first attempt.</p>
															: (
																<ol>
																	{delivery.attempts.map((attempt) => (
																		<li key={attempt.id}>{fmtStamp(attempt.attemptedAt / 1000)} · {attempt.delivered ? 'delivered' : attempt.errorCode ?? 'failed'}</li>
																	))}
																</ol>
															)}
													</details>
												</td>
												<td>{delivery.status}</td>
											</tr>
										)
									})}
							</tbody>
						</table>
					</div>
				</section>
			</>
		)
	}))

function readKind(kinds: OperationsAlertKind[], value: string): OperationsAlertKind {
	return kinds.find((kind) => kind === value) ?? kinds[0] ?? 'new_issue'
}

function positiveInteger(value: string): boolean {
	const parsed = Number(value)
	return Number.isInteger(parsed) && parsed >= 1
}

function label(kind: OperationsAlertKind): string {
	return kind.split('_').map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`).join(' ')
}
