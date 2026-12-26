import { createPage } from '@buzola/router'
import type { EmailSignInPolicyDto } from '@fabrika/iam-contract'
import { useState } from 'react'
import { api as iam } from '../../access/lib/api'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { reloadable } from '../../components/Reloadable'
import { SettingsBackLink } from '../../components/SettingsBackLink'
import { Status } from '../../components/Status'

/**
 * Signing in with an e-mailed link or code (ADR-0102). The installation's configuration turns it on and says for whom; here
 * an administrator sees that, and lets every external person use it at once. One person's is on their Sign-in tab.
 */
export default createPage()
	.loader(async () => ({ current: await iam.emailSignIn.get() }))
	.route('/settings/email-sign-in')
	.render(reloadable(({ data, invalidate }) => (
		<>
			<div className="page-head">
				<SettingsBackLink />
				<h1>Sign-in by e-mail</h1>
				<p className="hint">People get a link and an eight-digit code by e-mail and need no password. Whoever reads the mailbox signs in.</p>
			</div>
			<EmailSignInOverview current={data.current} onChanged={invalidate} />
		</>
	)))

const people = (count: number, kind = ''): string => `${count} ${kind}${count === 1 ? 'person' : 'people'}`

export function EmailSignInOverview({ current, onChanged }: { current: EmailSignInPolicyDto; onChanged: () => void }) {
	const [confirming, setConfirming] = useState(false)
	const [notice, setNotice] = useState<string | null>(null)
	const without = current.people?.externalsWithout ?? 0
	return (
		<>
			<section aria-labelledby="email-sign-in-method">
				<h2 id="email-sign-in-method">The method</h2>
				<div className="authentication-grid">
					<div className="authentication-method">
						<div>
							<strong>Email link or code</strong>
							<p>
								{current.enabled
									? `Serves ${current.audience === 'everyone' ? 'external people and people of the organization' : 'external people only'}. A sign-in lasts ${
										current.sessionDays === 1 ? 'a day' : `${current.sessionDays} days`
									} after the person’s last visit, a year at most.`
									: 'Turned on in the installation’s configuration, with FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED. It lets nobody in by itself.'}
							</p>
						</div>
						<Status lamp={current.enabled ? 'ok' : 'idle'}>{current.enabled ? 'On' : 'Off'}</Status>
					</div>
				</div>
			</section>
			{current.enabled && current.people !== null && (
				<section aria-labelledby="email-sign-in-people">
					<h2 id="email-sign-in-people">People</h2>
					<p className="section-note">
						{people(current.people.permitted)}{' '}
						may sign in by e-mail. Each person’s Sign-in tab turns it on or off. An invitation from an application that creates an external person lets them
						from the start.
					</p>
					{without > 0 && (
						<div className="form-actions">
							<button type="button" onClick={() => setConfirming(true)}>Allow all external people ({without})</button>
						</div>
					)}
					{notice !== null && <p className="notice" role="status">{notice}</p>}
				</section>
			)}
			{confirming && (
				<ConfirmDialog
					title="Allow all external people"
					confirmLabel={`Allow ${people(without)}`}
					tone="primary"
					body={
						<p>
							Let <strong>{people(without, 'external ')}</strong>{' '}
							sign in with a link or a code from their mailbox? Those with a password keep it. Disabled accounts are left out.
						</p>
					}
					onClose={() => setConfirming(false)}
					onConfirm={async () => {
						const { enabled } = await iam.emailSignIn.enableExternals({ expected: without }).catch((cause: unknown) => {
							// Refused because somebody changed the number: read it again, so the dialog asks about the new one.
							onChanged()
							throw cause
						})
						setNotice(`${people(enabled, 'external ')} may now sign in by e-mail.`)
						onChanged()
					}}
				/>
			)}
		</>
	)
}
