import { createPage, Link, useNavigate } from '@buzola/router'
import { useState } from 'react'
import { GateScreen } from '../../components/GateScreen'
import { Icon } from '../../components/Icon'
import { NamespaceSignature } from '../../components/NamespaceSignature'
import { reloadable } from '../../components/Reloadable'
import {
	api,
	ApiError,
	type CreateDeploymentNamespaceRequest,
	type PlanDeploymentNamespaceRequest,
	type PlanDeploymentNamespaceResponse,
} from '../../lib/api'

export default createPage()
	.loader(async () => {
		const [namespaces, apps] = await Promise.all([
			api.namespaces.list(),
			api.apps.list(),
		])
		return { operator: namespaces.operator, apps: apps.items }
	})
	.route('/namespaces/new')
	.render(reloadable(({ data }) => {
		const navigate = useNavigate()
		const firstPreset = data.operator?.presets[0]?.id ?? ''
		const [id, setId] = useState('')
		const [env, setEnv] = useState('prod')
		const [preset, setPreset] = useState(firstPreset)
		const [exclusiveAppId, setExclusiveAppId] = useState('')
		const access = data.operator?.publicAccess
		const [publicAccess, setPublicAccess] = useState(access?.installation ?? '')
		const [plan, setPlan] = useState<PlanDeploymentNamespaceResponse | null>(null)
		const [busy, setBusy] = useState<'plan' | 'provision' | null>(null)
		const [error, setError] = useState<string | null>(null)

		if (data.operator === null || data.operator.presets.length === 0) {
			return (
				<GateScreen icon="bay" title="Namespace provisioning unavailable">
					<p>The selected provider does not expose an operator placement preset.</p>
					<button type="button" onClick={() => navigate('namespaces')}>Back to namespaces</button>
				</GateScreen>
			)
		}

		const selectedPreset = data.operator.presets.find((item) => item.id === preset)
		const planDisabled = id.trim() === ''
			|| env.trim() === ''
			|| selectedPreset === undefined
			|| (selectedPreset.requiresExclusiveApp && exclusiveAppId === '')
			|| (access !== undefined && publicAccess === '')

		function change(setter: (value: string) => void, value: string) {
			setter(value)
			setPlan(null)
			setError(null)
		}

		async function preparePlan(event: React.FormEvent) {
			event.preventDefault()
			if (selectedPreset === undefined) return
			setBusy('plan')
			setError(null)
			const body: PlanDeploymentNamespaceRequest = {
				id: id.trim(),
				env: env.trim(),
				preset: selectedPreset.id,
				...(selectedPreset.requiresExclusiveApp ? { exclusiveAppId } : {}),
				...(access === undefined ? {} : { options: { publicAccess } }),
			}
			try {
				setPlan(await api.namespaces.plan(body))
			} catch (cause) {
				setError(cause instanceof ApiError ? cause.message : 'Placement plan failed.')
			} finally {
				setBusy(null)
			}
		}

		async function provision() {
			if (plan === null) return
			setBusy('provision')
			setError(null)
			const body: CreateDeploymentNamespaceRequest = {
				id: plan.namespace.id,
				env: plan.namespace.env,
				exclusiveAppId: plan.namespace.exclusiveAppId ?? null,
				target: plan.namespace.target,
			}
			try {
				// `create` answers as soon as the job is enqueued; the detail page follows it to `ready`.
				const created = await api.namespaces.create(body)
				navigate('namespaces/detail', { params: { id: created.id } })
			} catch (cause) {
				setError(cause instanceof ApiError ? cause.message : 'Could not start provisioning.')
				setBusy(null)
			}
		}

		return (
			<>
				<div className="page-head">
					<Link to="namespaces" className="back-link">
						<Icon name="chevron-left" size={14} />
						All namespaces
					</Link>
					<h1>Provision a namespace</h1>
					<p className="hint">Prepare the provider-owned plan, review its boundary, then provision it in the background.</p>
				</div>

				<form className="panel form" onSubmit={preparePlan}>
					<div className="form-row">
						<label>
							Namespace id
							<input required value={id} onChange={(event) => change(setId, event.target.value)} placeholder="apps-prod" autoComplete="off" />
						</label>
						<label>
							Environment
							<input required value={env} onChange={(event) => change(setEnv, event.target.value)} placeholder="prod" autoComplete="off" />
						</label>
					</div>
					<label>
						Placement preset
						<select value={preset} onChange={(event) => change(setPreset, event.target.value)}>
							{data.operator.presets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
						</select>
						{selectedPreset !== undefined && <span className="hint">{selectedPreset.description}</span>}
					</label>
					{selectedPreset?.requiresExclusiveApp === true && (
						<label>
							Exclusive app
							<select required value={exclusiveAppId} onChange={(event) => change(setExclusiveAppId, event.target.value)}>
								<option value="">Select an app</option>
								{data.apps.map((app) => <option key={app.id} value={app.id}>{app.id}</option>)}
							</select>
							<span className="hint">Only this app can be assigned to the placement.</span>
						</label>
					)}
					{access !== undefined && (
						<>
							<label>
								Public access
								<select required value={publicAccess} onChange={(event) => change(setPublicAccess, event.target.value)}>
									{access.installation === null && <option value="">Select how it is reached</option>}
									{access.choices.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
								</select>
								<span className="hint">
									{access.choices.find((item) => item.id === publicAccess)?.description} It cannot be changed later.
								</span>
							</label>
							{access.installation === null && (
								<p className="notice notice-bad" role="alert">
									<Icon name="alert" size={16} />
									<span>
										The console could not read how this installation itself is reached, so nothing is preselected. The choice is permanent: check with whoever
										installed fabrika before you create it.
									</span>
								</p>
							)}
						</>
					)}
					{error && <p className="error-text" role="alert">{error}</p>}
					<div className="form-actions">
						{/* The filled button follows the step you are on: prepare first, then provision. */}
						<button type="submit" className={plan === null ? 'primary' : ''} disabled={busy !== null || planDisabled}>
							{busy === 'plan' ? 'Preparing…' : plan === null ? 'Prepare plan' : 'Refresh plan'}
						</button>
					</div>
				</form>

				{plan !== null && (
					<section>
						<div className="section-head">
							<Icon name="bay" size={15} />
							<h2>Provider plan</h2>
						</div>
						<NamespaceSignature
							id={plan.namespace.id}
							env={plan.namespace.env}
							provider={plan.namespace.target.provider}
							exclusiveAppId={plan.namespace.exclusiveAppId ?? null}
							presentation={plan.presentation}
						/>
						<div className="form-actions namespace-provision-actions">
							<button type="button" className="primary" disabled={busy !== null} onClick={provision}>
								{busy === 'provision' ? 'Starting…' : 'Provision namespace'}
							</button>
							<button type="button" disabled={busy !== null} onClick={() => setPlan(null)}>Discard plan</button>
						</div>
					</section>
				)}
			</>
		)
	}))
