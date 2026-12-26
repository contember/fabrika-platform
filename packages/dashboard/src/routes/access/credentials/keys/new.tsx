import { createPage, Link, useNavigate } from '@buzola/router'
import { MAX_KEY_LIFETIME_SECONDS } from '@fabrika/auth-core'
import type { ProvisionApiKeyRequest, ProvisionApiKeyResponse } from '@fabrika/iam-contract'
import { useState } from 'react'
import { GrantComposer, useGrantComposerState } from '../../../../access/components/GrantComposer'
import { SecretModal } from '../../../../access/components/SecretModal'
import { api } from '../../../../access/lib/api'
import { parseDateTimeLocal, toDateTimeLocal } from '../../../../access/lib/format'
import { Icon } from '../../../../components/Icon'
import { reloadable } from '../../../../components/Reloadable'
import { ApiError } from '../../../../lib/api'

/**
 * Provision an API key. Its own page rather than a panel above the list: the grant composer is a
 * multi-step decision (app → role or inline actions → scope → expiry) and it deserves the screen.
 *
 * The plaintext key exists exactly once, in the response. So the success modal is shown HERE and the
 * navigation back to the list only happens when the operator dismisses it; leaving early is their
 * explicit choice, not a side effect of routing.
 */
export default createPage()
	.loader(async () => {
		const apps = await api.apps.list()
		return { apps: apps.items }
	})
	.route('/access/credentials/keys/new')
	.render(reloadable(({ data }) => {
		const navigate = useNavigate()
		const [label, setLabel] = useState('')
		const composer = useGrantComposerState()
		// A person may provision a key that never expires; the form starts at 30 days, and "No expiry" clears it.
		const [expiry, setExpiry] = useState(() => toDateTimeLocal(Math.floor(Date.now() / 1000) + MAX_KEY_LIFETIME_SECONDS - 3600))
		const [busy, setBusy] = useState(false)
		const [error, setError] = useState<string | null>(null)
		const [secret, setSecret] = useState<ProvisionApiKeyResponse | null>(null)

		async function submit(e: React.FormEvent) {
			e.preventDefault()
			setError(null)
			let authorization: ReturnType<typeof composer.build>
			try {
				authorization = composer.build()
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : 'Complete the grant first.')
				return
			}
			setBusy(true)
			try {
				const body: ProvisionApiKeyRequest = {
					label: label.trim(),
					type: 'service',
					...authorization,
					expiresAt: parseDateTimeLocal(expiry),
				}
				setSecret(await api.apiKeys.provision(body))
			} catch (cause) {
				setError(cause instanceof ApiError ? cause.message : 'Provisioning failed.')
			} finally {
				setBusy(false)
			}
		}

		return (
			<>
				<div className="page-head">
					<Link to="access/credentials" className="back-link">
						<Icon name="chevron-left" size={14} />
						All credentials
					</Link>
					<h1>Provision API key</h1>
					<p className="hint">
						Creates a service principal with an IAM-native <code>px_…</code> key. The key is shown once, here, and never stored.
					</p>
				</div>

				<form className="panel form" onSubmit={submit}>
					<label>
						Label
						<input value={label} onChange={(e) => setLabel(e.target.value)} required placeholder="ci-deploy-bot" autoFocus />
						<span className="hint">How this key shows up in the list and in the audit trail.</span>
					</label>
					<GrantComposer
						apps={data.apps}
						state={composer}
						idPrefix="apikey"
						expiry={expiry}
						onExpiryChange={setExpiry}
						expiryHint="The key and its access expire together. Without a date, neither expires."
					/>
					{error && <p className="error-text" role="alert">{error}</p>}
					<div className="form-actions">
						<button type="submit" className="primary" disabled={busy}>{busy ? 'Provisioning…' : 'Provision key'}</button>
						<button type="button" onClick={() => navigate('access/credentials')} disabled={busy}>Cancel</button>
					</div>
				</form>

				{secret && (
					<SecretModal
						title="API key provisioned"
						fields={[{ label: 'API key (IAM-native)', value: secret.apiKey, multiline: true }]}
						onClose={() => navigate('access/credentials')}
					/>
				)}
			</>
		)
	}))
