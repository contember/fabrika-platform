import { useNavigate } from '@buzola/router'
import { ERASE_AFTER_DISABLED_SECONDS, type PrincipalDetail } from '@fabrika/iam-contract'
import { useState } from 'react'
import { ConfirmDialog } from '../../../components/ConfirmDialog'
import { fmtDate } from '../../../lib/format'
import { useAdministration } from '../../lib/administration'
import { api } from '../../lib/api'

/** IAM's wait between disabling an account and erasing it, in whole minutes. */
const ERASE_WAIT_MINUTES = Math.ceil(ERASE_AFTER_DISABLED_SECONDS / 60)

export function UserAccount({ principal, onDone }: { principal: PrincipalDetail; onDone: () => void }) {
	const [action, setAction] = useState<'toggle' | 'promote' | 'erase' | null>(null)
	const administration = useAdministration()
	const navigate = useNavigate()
	const disabled = principal.status === 'disabled'
	// IAM refuses erasure until the disabling has reached every proxy (`ERASE_AFTER_DISABLED_SECONDS`).
	const eraseWait = principal.disabledAt !== null && principal.disabledAt > Math.floor(Date.now() / 1000) - ERASE_AFTER_DISABLED_SECONDS
	return (
		<>
			<section>
				<div className="section-head">
					<h2>Account details</h2>
				</div>
				<dl className="detail-grid user-account-facts">
					<div>
						<dt>Email</dt>
						<dd>{principal.email ?? 'Not recorded'}</dd>
					</div>
					<div>
						<dt>Affiliation</dt>
						<dd>{principal.affiliation === 'external' ? 'External, password sign-in and external roles only' : 'Internal'}</dd>
					</div>
					<div>
						<dt>Created</dt>
						<dd>{fmtDate(principal.createdAt)}</dd>
					</div>
					<div>
						<dt>Activated</dt>
						<dd>{principal.activatedAt === null ? 'Not yet activated' : fmtDate(principal.activatedAt)}</dd>
					</div>
					{principal.disabledAt !== null && (
						<div>
							<dt>Disabled</dt>
							<dd>{fmtDate(principal.disabledAt)}</dd>
						</div>
					)}
					<div>
						<dt>User ID</dt>
						<dd>
							<code>{principal.id}</code>
						</dd>
					</div>
					<div>
						<dt>Identity provider ID</dt>
						<dd>
							<code>{principal.externalId ?? 'Not linked'}</code>
						</dd>
					</div>
				</dl>
			</section>
			{!principal.management.account && (
				<p className="user-state-note">
					This person has access outside your administration. An installation administrator manages their account and sign-ins.
				</p>
			)}
			{principal.affiliation === 'external' && administration.kind === 'installation' && (
				<div className="danger-zone">
					<div className="danger-zone-copy">
						<strong>Make this person internal</strong>Allows organization sign-in and internal roles. Ends their sign-ins and outstanding password links.
					</div>
					<button type="button" className="danger" onClick={() => setAction('promote')}>Make internal</button>
				</div>
			)}
			<div className="danger-zone">
				<div className="danger-zone-copy">
					<strong>{disabled ? 'Enable account' : 'Disable account'}</strong>
					{disabled
						? 'Restore assigned access. Existing unexpired sign-ins can work again too.'
						: 'Block this account while keeping its access assignments. Existing tokens expire within five minutes.'}
				</div>
				<button type="button" className={disabled ? '' : 'danger'} disabled={!principal.management.account} onClick={() => setAction('toggle')}>
					{disabled ? 'Enable account' : 'Disable account'}
				</button>
			</div>
			{disabled && principal.management.account && administration.kind === 'installation' && (
				<div className="danger-zone">
					<div className="danger-zone-copy">
						<strong>Erase account</strong>
						{principal.bootstrapMailbox
							? 'This address is an installation administrator in configuration, so its next sign-in would create the account again. Remove it from IAM_BOOTSTRAP_ADMINS first.'
							: eraseWait
							? `Possible ${ERASE_WAIT_MINUTES} minutes after the account was disabled, once every sign-in it held has run out.`
							: 'Delete this person and everything that is theirs. Records of what they did stay, without their IP address and browser.'}
					</div>
					<button type="button" className="danger" disabled={principal.bootstrapMailbox || eraseWait} onClick={() => setAction('erase')}>
						Erase account
					</button>
				</div>
			)}
			{action === 'erase' && (
				<ConfirmDialog
					title={`Erase ${principal.label} permanently?`}
					confirmLabel={`Erase ${principal.label}`}
					onClose={() => setAction(null)}
					body={<EraseConsequences label={principal.label} />}
					onConfirm={async () => {
						await api.principals.erase({ principalId: principal.id })
						navigate('access/users')
					}}
				/>
			)}
			{action !== null && action !== 'erase' && (
				<ConfirmDialog
					title={action === 'promote' ? 'Make user internal' : disabled ? 'Enable account' : 'Disable account'}
					confirmLabel={action === 'promote' ? 'Make internal' : disabled ? 'Enable account' : 'Disable account'}
					onClose={() => setAction(null)}
					body={action === 'promote'
						? (
							<>
								<p>
									Make <strong>{principal.label}</strong>{' '}
									internal? They can then receive internal roles and use organization sign-in. All existing sign-ins and password links end
									{principal.authentication.email.state === 'enabled' && ', and so does the permission to sign in by e-mail'}. This cannot be undone.
								</p>
								{principal.bootstrapMailbox && (
									<p className="error-text">This address is an installation administrator in configuration. Making it internal activates that authority.</p>
								)}
							</>
						)
						: (
							<p>
								{disabled ? 'Enable' : 'Disable'} <strong>{principal.label}</strong>? {disabled
									? 'Their assigned access becomes available again, including through existing unexpired sign-ins.'
									: 'Their assignments stay, but new tokens will be refused. Existing tokens can remain valid for up to five minutes.'}
							</p>
						)}
					onConfirm={async () => {
						if (action === 'promote') await api.principals.promote({ principalId: principal.id })
						else await api.principals.update({ principalId: principal.id, disabled: !disabled })
						onDone()
					}}
				/>
			)}
		</>
	)
}

/** What erasing an account removes and what it keeps, as `principals.erase` does it. */
export function EraseConsequences({ label }: { label: string }) {
	return (
		<>
			<p>
				<strong>{label}</strong>{' '}
				and everything that is theirs is deleted: sign-ins, passwords, passkeys, second factors, keys, access assignments, linked identities, and the
				invitations they sent or received. This cannot be undone.
			</p>
			<p>
				Access they gave to other people stays. Keys and share links they issued for others stop working. The audit trail keeps what they did under their
				user ID, without their address, IP address and browser.
			</p>
			<p>
				If they can still sign in through single sign-on, they get a new account without access. Remove them at the identity provider first.
			</p>
		</>
	)
}
