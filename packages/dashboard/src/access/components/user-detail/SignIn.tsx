import { Link } from '@buzola/router'
import type {
	AppDto,
	CursorList,
	EmailSignInState,
	PasskeyDto,
	PasswordActionDelivery,
	PrincipalDetail,
	SecondFactorDto,
	SessionDto,
	SessionList,
	UserConnectionDto,
} from '@fabrika/iam-contract'
import { useState } from 'react'
import { ConfirmDialog } from '../../../components/ConfirmDialog'
import { Status } from '../../../components/Status'
import { EmptyState } from '../../../components/Table'
import { ApiError } from '../../../lib/api'
import { fmtAgo, fmtDate, fmtStamp } from '../../../lib/format'
import { api } from '../../lib/api'
import { AppName, appOptionLabel, appText, useAppNames } from '../../lib/app-names'
import { passwordLinkApps, passwordLinkFailure } from '../../lib/password-link'
import { SecretModal } from '../SecretModal'

const propagation = 'Previously issued tokens can remain valid for up to five minutes.'
const methodLabels = {
	oidc: 'Organization sign-in',
	password: 'Email and password',
	email: 'Email link or code',
	local_dev: 'Local development',
	terminal_assertion: 'Terminal',
}
const sessionReasons = {
	revoked: 'Signed out',
	expired: 'Expired',
	parent_ended: 'Parent sign-in ended',
	account_disabled: 'Account disabled',
	method_disabled: 'Sign-in method disabled',
}

export function UserSignIn({ principal, apps, secondFactor, passkeys, sessions, connections, before, connectionsBefore, onDone }: {
	principal: PrincipalDetail
	/** The registered applications, to keep the installation's own out of a password link's landing; null when unread. */
	apps: AppDto[] | null
	/** Null for a caller who is no installation administrator: only one reads or resets a second factor. */
	secondFactor: SecondFactorDto | null
	/** Null for a caller who is no installation administrator, as for `secondFactor`. */
	passkeys: PasskeyDto[] | null
	sessions: SessionList
	connections: CursorList<UserConnectionDto> | null
	before: string | undefined
	connectionsBefore: string | undefined
	onDone: () => void
}) {
	const [confirmAll, setConfirmAll] = useState(false)
	const [notice, setNotice] = useState<string | null>(null)
	return (
		<>
			{!principal.management.account && (
				<p className="user-state-note">
					An installation administrator manages sign-ins for this person because their access extends outside your administration.
				</p>
			)}
			<Authentication principal={principal} apps={apps} onDone={onDone} />
			{(principal.authentication.email.permitted || principal.authentication.email.state === 'disabled') && (
				<EmailSignIn principal={principal} apps={apps} onDone={onDone} />
			)}
			{secondFactor && <SecondFactor principal={principal} secondFactor={secondFactor} onDone={onDone} />}
			{passkeys && <Passkeys principal={principal} passkeys={passkeys} onDone={onDone} />}
			<section>
				<div className="section-head">
					<h2>Browser sign-ins</h2>
					<span className="spacer" />
					<button type="button" className="small danger" disabled={!principal.management.account} onClick={() => setConfirmAll(true)}>
						Sign out everywhere
					</button>
				</div>
				<p className="section-note">Each sign-in includes its connected application sessions. Ending it also ends those sessions. {propagation}</p>
				{notice && <p className="notice" role="status">{notice}</p>}
				{sessions.items.length === 0 && (
					<EmptyState title="No sign-ins on record" body="Old sign-ins are cleaned up automatically. The Activity tab holds the retained history." />
				)}
				<div className="user-access-list">
					{sessions.items.map((session) => (
						<div className="user-access-item" key={session.id}>
							<SessionLine session={session} canManage={principal.management.account} onDone={onDone} />
							{sessions.applications.some((child) => child.parentSessionId === session.id) && (
								<details className="user-session-apps">
									<summary>Connected applications ({sessions.applications.filter((child) => child.parentSessionId === session.id).length})</summary>
									{sessions.applications.filter((child) => child.parentSessionId === session.id).map((child) => (
										<SessionLine key={child.id} session={child} canManage={principal.management.account} onDone={onDone} />
									))}
								</details>
							)}
						</div>
					))}
				</div>
				<div className="pager">
					{before && (
						<Link className="btn" to="access/users/detail" params={{ id: principal.id, tab: 'sign-in', connectionsBefore }}>
							Latest sign-ins
						</Link>
					)}
					<span className="pull" />
					{sessions.nextCursor && (
						<Link className="btn" to="access/users/detail" params={{ id: principal.id, tab: 'sign-in', before: sessions.nextCursor, connectionsBefore }}>
							Older sign-ins
						</Link>
					)}
				</div>
			</section>
			{connections && (
				<section>
					<div className="section-head">
						<h2>Connected clients</h2>
					</div>
					<p className="section-note">OAuth clients this person authorized to act on their behalf. Disconnecting stops token renewal. {propagation}</p>
					{connections.items.length === 0 && <EmptyState title="No connected clients on record" />}
					<div className="user-access-list">
						{connections.items.map((connection) => <Connection key={connection.id} connection={connection} onDone={onDone} />)}
					</div>
					<div className="pager">
						{connectionsBefore && (
							<Link className="btn" to="access/users/detail" params={{ id: principal.id, tab: 'sign-in', before }}>Latest connections</Link>
						)}
						<span className="pull" />
						{connections.nextCursor && (
							<Link
								className="btn"
								to="access/users/detail"
								params={{ id: principal.id, tab: 'sign-in', before, connectionsBefore: connections.nextCursor }}
							>
								Older connections
							</Link>
						)}
					</div>
				</section>
			)}
			{confirmAll && (
				<ConfirmDialog
					title="Sign out everywhere"
					confirmLabel="Sign out everywhere"
					body={
						<p>
							End every browser sign-in for{' '}
							<strong>{principal.label}</strong>, including those on other pages? They keep their account and can sign in again. {propagation}
						</p>
					}
					onClose={() => setConfirmAll(false)}
					onConfirm={async () => {
						const result = await api.sessions.revokeAll({ principalId: principal.id })
						setNotice(result.revoked === 0 ? 'There were no remaining sessions to end.' : 'All browser sign-ins have been ended.')
						onDone()
					}}
				/>
			)}
		</>
	)
}

function Authentication({ principal, apps, onDone }: { principal: PrincipalDetail; apps: AppDto[] | null; onDone: () => void }) {
	const names = useAppNames()
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [notice, setNotice] = useState<string | null>(null)
	const [manual, setManual] = useState<{ delivery: Extract<PasswordActionDelivery, { delivery: 'manual' }>; opens: string } | null>(null)
	const [confirmDisable, setConfirmDisable] = useState(false)
	// The application the completed action opens; '' is the installation's console, an action with no application.
	const [landing, setLanding] = useState('')
	const { oidc, password } = principal.authentication
	const latest = password.latestAction
	const external = principal.affiliation === 'external'
	const organizationAvailable = !external && oidc.state !== 'unavailable'
	const passwordAction = password.state === 'enabled' ? 'reset' : 'enrollment'
	const landingApps = passwordLinkApps(principal.grants, apps, Date.now() / 1000)
	const landingApp = landingApps.includes(landing) ? landing : null
	const canIssue = !busy && principal.status !== 'disabled' && principal.management.passwordLinks
	async function issue() {
		setBusy(true)
		setError(null)
		setNotice(null)
		const app = landingApp
		const input = app === null ? { principalId: principal.id } : { principalId: principal.id, app }
		const opens = app === null ? '' : ` Once the password is set, it opens ${appText(names, app)}.`
		try {
			const result = passwordAction === 'reset' ? await api.passwords.issueReset(input) : await api.passwords.issueEnrollment(input)
			if (result.delivery === 'manual') setManual({ delivery: result, opens })
			else {
				setNotice(
					`The ${passwordAction === 'reset' ? 'reset' : 'setup'} link was emailed to ${result.email}. It expires ${fmtDate(result.expiresAt)}.${opens}`,
				)
			}
			onDone()
		} catch (cause) {
			setError(passwordLinkFailure(cause, app === null ? null : appText(names, app)))
		} finally {
			setBusy(false)
		}
	}
	return (
		<section>
			<div className="section-head">
				<h2>Sign-in methods</h2>
			</div>
			<div className="authentication-grid">
				<div className="authentication-method">
					<div>
						<strong>Organization sign-in</strong>
						<p>
							{external
								? 'External people cannot use organization sign-in.'
								: oidc.state === 'unavailable'
								? 'Not enabled on this installation.'
								: oidc.state === 'linked'
								? 'Linked to the organization’s identity provider (OpenID Connect).'
								: 'Available. This person has not linked their organization identity yet.'}
						</p>
					</div>
					<Status lamp={!external && oidc.state === 'linked' ? 'ok' : 'idle'}>
						{external ? 'Not available' : oidc.state === 'linked' ? 'Linked' : oidc.state === 'unlinked' ? 'Not linked yet' : 'Not available'}
					</Status>
				</div>
				<div className="authentication-method">
					<div>
						<strong>Email and password</strong>
						<p>
							{password.state === 'unavailable'
								? 'Not enabled on this installation.'
								: password.state === 'enabled'
								? 'A password is set. A reset link lets the person choose a new one.'
								: password.state === 'pending'
								? 'Waiting for the person to set their password.'
								: 'Send a setup link to let the person choose their password.'}
						</p>
					</div>
					<Status lamp={password.state === 'enabled' ? 'ok' : password.state === 'pending' ? 'run' : 'idle'}>
						{password.state === 'enabled'
							? 'Password set'
							: password.state === 'pending'
							? 'Setup pending'
							: password.state === 'unavailable'
							? 'Not available'
							: 'Not enabled'}
					</Status>
				</div>
				<EmailMethod state={principal.authentication.email.state} />
			</div>
			{password.state !== 'unavailable' && (
				<div className="user-password-actions">
					<LandingChoice
						label="After setting the password, open"
						offered={landingApps}
						apps={apps}
						chosen={landingApp}
						disabled={!canIssue}
						onChoose={setLanding}
					/>
					<div className="user-item-actions">
						<button type="button" disabled={!canIssue} onClick={issue}>
							{busy ? 'Issuing link…' : `${password.delivery === 'email' ? 'Send' : 'Create'} ${passwordAction === 'reset' ? 'reset' : 'setup'} link`}
						</button>
						{(password.state === 'enabled' || password.state === 'pending') && (
							<button
								type="button"
								className="danger"
								disabled={busy || !principal.management.account}
								onClick={() => setConfirmDisable(true)}
							>
								Disable password sign-in
							</button>
						)}
					</div>
					<p className="hint">
						{!principal.management.passwordLinks && principal.management.account
							? 'Email delivery is not configured. Ask an installation administrator to issue the link.'
							: password.delivery === 'email'
							? 'Links go to the person’s email. A new link replaces the previous link for the same action.'
							: 'Email delivery is not configured. The link is shown once for you to send to the person.'}
					</p>
					{latest && (
						<p className="hint">
							Last {latest.purpose === 'reset' ? 'reset' : 'setup'} link issued {fmtDate(latest.createdAt)}. {latest.closedAt !== null
								? 'This link has been used or closed.'
								: latest.expiresAt <= Date.now() / 1000
								? 'This link has expired.'
								: `Valid until ${fmtDate(latest.expiresAt)}${principal.status === 'disabled' ? ', but the account is disabled' : ''}.`}
						</p>
					)}
				</div>
			)}
			{notice && <p className="notice" role="status">{notice}</p>}
			{error && <p className="error-text" role="alert">{error}</p>}
			{manual && (
				<SecretModal
					title="Password link created"
					fields={[{ label: 'Password link', value: manual.delivery.url, multiline: true }]}
					note={
						<p className="hint">
							Send this link to the person over a trusted channel. It expires {fmtDate(manual.delivery.expiresAt)}.{manual.opens}
						</p>
					}
					onClose={() => setManual(null)}
				/>
			)}
			{confirmDisable && (
				<ConfirmDialog
					title="Disable password sign-in"
					confirmLabel="Disable password sign-in"
					body={
						<p>
							Remove this person’s password and end their password sessions?{' '}
							{organizationAvailable ? 'Organization sign-ins stay available.' : 'They will need a new password setup link to sign in again.'} {propagation}
						</p>
					}
					onClose={() => setConfirmDisable(false)}
					onConfirm={async () => {
						await api.passwords.disable({ principalId: principal.id })
						setNotice(
							organizationAvailable
								? 'Password sign-in disabled. Organization sign-ins are unaffected.'
								: 'Password sign-in disabled. Send a new setup link to restore it.',
						)
						onDone()
					}}
				/>
			)}
		</section>
	)
}

/** The application a link ends in; nothing to choose while the person may open none. `''` is the installation's console. */
function LandingChoice({ label, offered, apps, chosen, disabled, onChoose }: {
	label: string
	offered: readonly string[]
	apps: AppDto[] | null
	chosen: string | null
	disabled: boolean
	onChoose: (app: string) => void
}) {
	if (offered.length === 0) return null
	return (
		<label className="user-password-landing">
			{label}
			<select value={chosen ?? ''} disabled={disabled} onChange={(event) => onChoose(event.target.value)}>
				<option value="">Installation console</option>
				{offered.map((app) => {
					const listed = apps?.find((candidate) => candidate.id === app)
					return <option key={app} value={app}>{listed === undefined ? app : appOptionLabel(listed)}</option>
				})}
			</select>
		</label>
	)
}

const emailStates: Record<EmailSignInState, { text: string; status: string }> = {
	unavailable: { text: 'Not enabled on this installation.', status: 'Not available' },
	external_only: { text: 'This installation lets only external people sign in by e-mail.', status: 'Not available' },
	disabled: { text: 'Allow it, and the person signs in with a link or a code from their mailbox, without a password.', status: 'Not allowed' },
	enabled: { text: 'The person asks for a link and a code on the sign-in page. Whoever reads their mailbox signs in.', status: 'Allowed' },
}

function EmailMethod({ state }: { state: EmailSignInState }) {
	const { text, status } = emailStates[state]
	return (
		<div className="authentication-method">
			<div>
				<strong>Email link or code</strong>
				<p>{text}</p>
			</div>
			<Status lamp={state === 'enabled' ? 'ok' : 'idle'}>{status}</Status>
		</div>
	)
}

/** Signing in by e-mail for one person (ADR-0102): allow it, withdraw it, and send them a link. */
export function EmailSignIn({ principal, apps, onDone }: { principal: PrincipalDetail; apps: AppDto[] | null; onDone: () => void }) {
	const names = useAppNames()
	const landingApps = passwordLinkApps(principal.grants, apps, Date.now() / 1000)
	// An external person has no business in the console, so a link of theirs opens their application unless told otherwise.
	const [landing, setLanding] = useState(principal.affiliation === 'external' ? landingApps[0] ?? '' : '')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [notice, setNotice] = useState<string | null>(null)
	const [confirmDisable, setConfirmDisable] = useState(false)
	const landingApp = landingApps.includes(landing) ? landing : null
	const { state, permitted } = principal.authentication.email
	const enabled = state === 'enabled'
	const canAct = !busy && principal.management.account && principal.status !== 'disabled'
	async function run(work: () => Promise<string>, failure: (cause: unknown) => string) {
		setBusy(true)
		setError(null)
		setNotice(null)
		try {
			setNotice(await work())
			onDone()
		} catch (cause) {
			setError(failure(cause))
		} finally {
			setBusy(false)
		}
	}
	const allow = () =>
		run(async () => {
			await api.emailSignIn.enable({ principalId: principal.id })
			return 'The person may now sign in by e-mail.'
		}, (cause) => cause instanceof ApiError ? cause.message : 'Could not allow it.')
	const send = () =>
		run(async () => {
			const { email } = await api.emailSignIn.send(landingApp === null ? { principalId: principal.id } : { principalId: principal.id, app: landingApp })
			return `A sign-in link was emailed to ${email}. It works once, for 15 minutes; opened later, it offers a new one.`
		}, (cause) =>
			cause instanceof ApiError ? passwordLinkFailure(cause, landingApp === null ? null : appText(names, landingApp)) : 'Could not send the link.')
	return (
		<section>
			<div className="section-head">
				<h2>Sign-in by e-mail</h2>
			</div>
			<div className="user-password-actions">
				{enabled && (
					<LandingChoice
						label="After signing in, open"
						offered={landingApps}
						apps={apps}
						chosen={landingApp}
						disabled={!canAct}
						onChoose={setLanding}
					/>
				)}
				<div className="user-item-actions">
					{enabled && <button type="button" disabled={!canAct} onClick={send}>{busy ? 'Working…' : 'Send sign-in link'}</button>}
					{state === 'disabled' && <button type="button" disabled={!canAct} onClick={allow}>{busy ? 'Working…' : 'Allow e-mail sign-in'}</button>}
					{permitted && (
						<button type="button" className="danger" disabled={busy || !principal.management.account} onClick={() => setConfirmDisable(true)}>
							Withdraw e-mail sign-in
						</button>
					)}
				</div>
				<p className="hint">
					{enabled
						? 'The person can also ask for a link on the sign-in page, whenever they need one.'
						: permitted
						? 'The person was allowed to sign in by e-mail, and may again once this installation lets them. Withdraw it if they should not.'
						: 'Allowing it sends nothing. You can send the person a link afterwards.'}
				</p>
			</div>
			{notice && <p className="notice" role="status">{notice}</p>}
			{error && <p className="error-text" role="alert">{error}</p>}
			{confirmDisable && (
				<ConfirmDialog
					title="Withdraw e-mail sign-in"
					confirmLabel="Withdraw"
					body={
						<p>
							Stop <strong>{principal.label}</strong>{' '}
							from signing in by e-mail? Their sign-ins of this kind and the links already sent end. Other ways to sign in stay. {propagation}
						</p>
					}
					onClose={() => setConfirmDisable(false)}
					onConfirm={async () => {
						await api.emailSignIn.disable({ principalId: principal.id })
						setNotice('E-mail sign-in was withdrawn.')
						onDone()
					}}
				/>
			)}
		</section>
	)
}

function SecondFactor({ principal, secondFactor, onDone }: { principal: PrincipalDetail; secondFactor: SecondFactorDto; onDone: () => void }) {
	const [confirmReset, setConfirmReset] = useState(false)
	const [notice, setNotice] = useState<string | null>(null)
	const enrolled = secondFactor.enrolledAt !== null
	return (
		<section>
			<div className="section-head">
				<h2>Two-step sign-in</h2>
			</div>
			<div className="authentication-grid">
				<div className="authentication-method">
					<div>
						<strong>Authenticator app</strong>
						<p>
							{secondFactor.enrolledAt !== null
								? `Enrolled ${
									fmtDate(secondFactor.enrolledAt)
								}. Every sign-in asks for a code from the app. ${secondFactor.recoveryCodesLeft} of 10 recovery codes left.`
								: secondFactor.available
								? 'Not enrolled. An administrator enrols from the account menu, under Two-step sign-in.'
								: 'Not available: this installation has no key to protect authenticator secrets (FABRIKA_IAM_DATA_KEY).'}
						</p>
					</div>
					<Status lamp={enrolled ? 'ok' : 'idle'}>{enrolled ? 'Enrolled' : secondFactor.available ? 'Not enrolled' : 'Not available'}</Status>
				</div>
			</div>
			{enrolled && (
				<div className="user-password-actions">
					<div className="user-item-actions">
						<button type="button" className="danger" onClick={() => setConfirmReset(true)}>Reset two-step sign-in</button>
					</div>
					<p className="hint">For a lost phone with no recovery codes left: the next sign-in asks for no code, and the person enrols again.</p>
				</div>
			)}
			{notice && <p className="notice" role="status">{notice}</p>}
			{confirmReset && (
				<ConfirmDialog
					title="Reset two-step sign-in"
					confirmLabel="Reset"
					body={
						<p>
							Remove{' '}
							<strong>{principal.label}</strong>’s authenticator app and every recovery code? Until they enrol again, their sign-in asks for no code. Confirm
							who is asking before you do this. The reset is recorded in the audit log.
						</p>
					}
					onClose={() => setConfirmReset(false)}
					onConfirm={async () => {
						await api.secondFactor.reset({ principalId: principal.id })
						setNotice('Two-step sign-in was reset. The person can enrol a new authenticator app.')
						onDone()
					}}
				/>
			)}
		</section>
	)
}

function Passkeys({ principal, passkeys, onDone }: { principal: PrincipalDetail; passkeys: PasskeyDto[]; onDone: () => void }) {
	const [confirmReset, setConfirmReset] = useState(false)
	const [notice, setNotice] = useState<string | null>(null)
	return (
		<section>
			<div className="section-head">
				<h2>Passkeys</h2>
			</div>
			<div className="authentication-grid">
				<div className="authentication-method">
					<div>
						<strong>{passkeys.length === 0 ? 'No passkey' : passkeys.map((passkey) => passkey.label).join(', ')}</strong>
						<p>
							{passkeys.length === 0
								? 'The person adds one on their IAM account page, reached from the account menu under Passkeys.'
								: 'They confirm sensitive steps in the console, such as deciding an approval that asks for a passkey.'}
						</p>
					</div>
					<Status lamp={passkeys.length > 0 ? 'ok' : 'idle'}>{passkeys.length === 0 ? 'None' : `${passkeys.length} registered`}</Status>
				</div>
			</div>
			{passkeys.length > 0 && (
				<div className="user-password-actions">
					<div className="user-item-actions">
						<button type="button" className="danger" onClick={() => setConfirmReset(true)}>Remove all passkeys</button>
					</div>
					<p className="hint">For a person who lost every passkey: they add a new one on their IAM account page, reached from the account menu.</p>
				</div>
			)}
			{notice && <p className="notice" role="status">{notice}</p>}
			{confirmReset && (
				<ConfirmDialog
					title="Remove all passkeys"
					confirmLabel="Remove all"
					body={
						<p>
							Remove every passkey of{' '}
							<strong>{principal.label}</strong>? Until they add a new one, they cannot confirm a step that asks for a passkey, and the first one they add
							needs no other passkey. The agent access these passkeys confirmed ends with them. Confirm who is asking before you do this. The removal is
							recorded in the audit log.
						</p>
					}
					onClose={() => setConfirmReset(false)}
					onConfirm={async () => {
						const { removed } = await api.passkeys.reset({ principalId: principal.id })
						setNotice(removed === 0 ? 'There was no passkey left to remove.' : 'Every passkey was removed. The person can add a new one.')
						onDone()
					}}
				/>
			)}
		</section>
	)
}

function SessionLine({ session, canManage, onDone }: { session: SessionDto; canManage: boolean; onDone: () => void }) {
	const [confirm, setConfirm] = useState(false)
	return (
		<div className="user-item-row">
			<div className="user-item-title">
				<strong>{session.app === null ? methodLabels[session.authenticationMethod] : <AppName app={session.app} />}</strong>
				<span className="muted small" title={fmtStamp(session.createdAt)}>
					Signed in {fmtAgo(session.createdAt)} · expires {fmtDate(session.expiresAt)}
				</span>
			</div>
			<Status lamp={session.unavailableReason === null ? 'ok' : 'idle'}>
				{session.unavailableReason === null ? 'Active' : sessionReasons[session.unavailableReason]}
			</Status>
			{session.status === 'active' && session.unavailableReason !== 'parent_ended' && (
				<button
					type="button"
					className="small danger"
					disabled={!canManage}
					onClick={() => setConfirm(true)}
				>
					Sign out
				</button>
			)}
			{confirm && (
				<ConfirmDialog
					title="End sign-in"
					confirmLabel="Sign out"
					body={
						<p>
							{session.parentSessionId === null
								? 'End this sign-in and every application session connected to it?'
								: 'End only this application session? The person can return by signing in again.'} {propagation}
						</p>
					}
					onClose={() => setConfirm(false)}
					onConfirm={async () => {
						await api.sessions.revoke({ id: session.id })
						onDone()
					}}
				/>
			)}
		</div>
	)
}

function Connection({ connection, onDone }: { connection: UserConnectionDto; onDone: () => void }) {
	const [confirm, setConfirm] = useState(false)
	return (
		<div className="user-access-item">
			<div className="user-item-row">
				<div className="user-item-title">
					<strong>
						<AppName app={connection.app} />
					</strong>
					<span className="muted small">{connection.clientId}</span>
				</div>
				<Status lamp={connection.status === 'active' ? 'ok' : 'idle'}>{connection.status}</Status>
				{connection.status !== 'revoked' && connection.status !== 'expired' && (
					<button
						type="button"
						className="small danger"
						onClick={() => setConfirm(true)}
					>
						Disconnect
					</button>
				)}
			</div>
			<details className="user-access-explanation">
				<summary>Connection details</summary>
				<div className="user-item-detail">
					<p>{connection.resource}</p>
					<p>Scopes: {connection.scopes.join(', ')}</p>
					<p className="muted small">Authorized {fmtDate(connection.createdAt)} · expires {fmtDate(connection.expiresAt)}</p>
					{connection.status === 'unavailable' && <p className="hint">The account, original sign-in or OAuth service is unavailable.</p>}
				</div>
			</details>
			{confirm && (
				<ConfirmDialog
					title="Disconnect client"
					confirmLabel="Disconnect"
					body={<p>Revoke this client’s authorization? The person must authorize it again to reconnect. {propagation}</p>}
					onClose={() => setConfirm(false)}
					onConfirm={async () => {
						await api.connections.revoke({ id: connection.id })
						onDone()
					}}
				/>
			)}
		</div>
	)
}
