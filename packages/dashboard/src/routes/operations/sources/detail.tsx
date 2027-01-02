import { createPage, Link } from '@buzola/router'
import { OPERATIONS_ACTIONS } from '@fabrika/operations-contract/access'
import type { OperationsHealthCheckUpsertRequestDto } from '@fabrika/operations-contract/operator-api'
import { useState } from 'react'
import { Clip } from '../../../components/Clip'
import { reloadable } from '../../../components/Reloadable'
import { Status } from '../../../components/Status'
import { mayDo } from '../../../lib/console-access'
import { fmtDate } from '../../../lib/format'
import { healthCheckState, healthLamp } from '../../../lib/health'
import { consoleSession } from '../../../lib/session'
import { tableFrame } from '../../../lib/table-frame'
import { operationsClient } from '../../../operations/client'

const DEFAULT_CHECK: OperationsHealthCheckUpsertRequestDto = {
	path: '/healthz',
	enabled: true,
	intervalMs: 60_000,
	timeoutMs: 5_000,
	expectedStatus: 200,
	failureThreshold: 3,
	recoveryThreshold: 2,
	staleAfterMs: 180_000,
}

export default createPage()
	.params({ sourceId: 'string' })
	.loader(async ({ params }) => {
		const [source, health, { access }] = await Promise.all([
			operationsClient.source({ sourceId: params.sourceId }),
			operationsClient.sourceHealth({ sourceId: params.sourceId }),
			consoleSession(),
		])
		const manages = mayDo(access, OPERATIONS_ACTIONS.MANAGE, { app: source.source.appId, env: source.source.environment })
		return { source: source.source, health, manages, loadedAt: Date.now() }
	})
	.route('/operations/sources/:sourceId')
	.render(reloadable(({ data, invalidate }) => {
		const [path, setPath] = useState(DEFAULT_CHECK.path)
		const [busy, setBusy] = useState(false)
		const [error, setError] = useState<string | null>(null)
		const telemetry = data.source.enabled ? data.health.telemetryState : 'disabled'

		async function perform(action: () => Promise<unknown>) {
			setBusy(true)
			setError(null)
			try {
				await action()
				invalidate()
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : 'The health check could not be changed.')
			} finally {
				setBusy(false)
			}
		}

		return (
			<>
				<Link to="operations/sources" className="back-link">← All sources</Link>
				<div className="page-head">
					<div className="page-head-row">
						<div>
							<h1>{data.source.displayName}</h1>
							<p className="hint">{data.source.appId} · {data.source.environment} · {data.source.serviceKey}</p>
						</div>
						{data.manages && <Link to="operations/sources/alerts" params={{ sourceId: data.source.id }} className="btn">Alert routing</Link>}
					</div>
				</div>

				<div className="detail-grid">
					<Fact label="Application" value={data.source.appId} />
					<Fact label="Environment" value={data.source.environment} />
					<Fact label="Service" value={data.source.serviceKey} />
					<Fact label="Public origin" value={data.source.publicOrigin ?? 'Not configured'} />
				</div>

				<section>
					<div className="section-head">
						<h2>HTTP health checks</h2>
						<Status lamp={healthLamp(telemetry)}>telemetry {telemetry}</Status>
					</div>
					{error && <p className="error-text" role="alert">{error}</p>}
					<div className="table-wrap" ref={tableFrame}>
						<table aria-label={`HTTP health checks for ${data.source.displayName}`}>
							<thead>
								<tr>
									<th className="grow">Path</th>
									<th>State</th>
									<th>Observed</th>
									<th>Latency</th>
									<th>Policy</th>
									{data.manages && (
										<th>
											<span className="sr-only">Actions</span>
										</th>
									)}
								</tr>
							</thead>
							<tbody>
								{data.health.httpChecks.length === 0
									? (
										<tr>
											<td colSpan={data.manages ? 6 : 5} className="empty">No HTTP health checks configured.</td>
										</tr>
									)
									: data.health.httpChecks.map((check) => {
										const state = data.source.enabled ? healthCheckState(check, data.loadedAt) : 'disabled'
										return (
											<tr key={check.id}>
												<td>
													<Clip code value={check.path} />
													<div className="muted small">
														ID <Clip code value={check.id} />
													</div>
												</td>
												<td>
													<Status lamp={healthLamp(state)}>{state}</Status>
												</td>
												<td>{fmtDate(check.current === null ? null : check.current.observedAt / 1000, 'never')}</td>
												<td>{check.current?.latencyMs === null || check.current === null ? 'none' : `${check.current.latencyMs} ms`}</td>
												<td>{check.expectedStatus} · {Math.round(check.intervalMs / 1000)}s</td>
												{data.manages && (
													<td>
														<div className="row-actions">
															<button
																type="button"
																className="small"
																disabled={busy}
																aria-label={`${check.enabled ? 'Disable' : 'Enable'} health check ${check.path}`}
																onClick={() =>
																	perform(() =>
																		operationsClient.updateHealthCheck({
																			sourceId: data.source.id,
																			checkId: check.id,
																			input: {
																				path: check.path,
																				enabled: !check.enabled,
																				intervalMs: check.intervalMs,
																				timeoutMs: check.timeoutMs,
																				expectedStatus: check.expectedStatus,
																				failureThreshold: check.failureThreshold,
																				recoveryThreshold: check.recoveryThreshold,
																				staleAfterMs: check.staleAfterMs,
																			},
																		})
																	)}
															>
																{check.enabled ? 'Disable' : 'Enable'}
															</button>
															<button
																type="button"
																className="danger small"
																disabled={busy}
																aria-label={`Delete health check ${check.path}`}
																onClick={() => perform(() => operationsClient.deleteHealthCheck({ sourceId: data.source.id, checkId: check.id }))}
															>
																Delete
															</button>
														</div>
													</td>
												)}
											</tr>
										)
									})}
							</tbody>
						</table>
					</div>
				</section>

				{data.manages && (
					<section className="card">
						<div className="card-head">
							<h2>Add HTTP check</h2>
						</div>
						<div className="card-body">
							<div className="form-row">
								<label className="field-wide">
									Path on the configured public origin
									<input value={path} onChange={(event) => setPath(event.target.value)} placeholder="/healthz" />
								</label>
								<button
									type="button"
									className="primary"
									disabled={busy || !path.startsWith('/')}
									onClick={() => perform(() => operationsClient.createHealthCheck({ sourceId: data.source.id, input: { ...DEFAULT_CHECK, path } }))}
								>
									Add check
								</button>
							</div>
							<p className="hint">Default policy: every 60s, 5s timeout, three failures to fail and two successes to recover.</p>
						</div>
					</section>
				)}
			</>
		)
	}))

function Fact({ label, value }: { label: string; value: string }) {
	return (
		<div>
			<dt>{label}</dt>
			<dd>{value}</dd>
		</div>
	)
}
