import { createPage } from '@buzola/router'
import { useState } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { reloadable } from '../../components/Reloadable'
import { api, type GitHubAccountLinkDto } from '../../lib/api'
import { fmtDate } from '../../lib/format'

/**
 * The signed-in person's GitHub account (ADR-0083). Once linked, an approving review of theirs on a pull request may count
 * as an approval plan on an environment that accepts GitHub reviews, where they hold `access.approve`.
 */
export default createPage()
	.loader(async () => ({ link: await api.githubAccount.get() }))
	.route('/account/github')
	.render(reloadable(({ data, invalidate }) => (
		<>
			<div className="page-head">
				<h1>GitHub account</h1>
				<p className="hint">
					Link your GitHub account so that your approving review of a pull request can approve its access change, on an environment that accepts GitHub
					reviews and where you may approve.
				</p>
			</div>
			<GitHubAccount link={data.link} onChanged={invalidate} />
		</>
	)))

export function GitHubAccount({ link, onChanged }: { link: GitHubAccountLinkDto; onChanged: () => void }) {
	const [busy, setBusy] = useState(false)
	const [failure, setFailure] = useState<string | null>(null)
	const [unlinking, setUnlinking] = useState(false)

	async function start() {
		setBusy(true)
		setFailure(null)
		try {
			const { url } = await api.githubAccount.start()
			window.location.assign(url)
		} catch (error) {
			setFailure(error instanceof Error ? error.message : 'The link could not be started.')
			setBusy(false)
		}
	}

	return (
		<section aria-labelledby="github-account">
			<h2 id="github-account">Your account</h2>
			{link.account === null
				? <p>No GitHub account is linked.</p>
				: (
					<p>
						Linked to <strong>{link.account.login}</strong> on {fmtDate(link.account.linkedAt)}.
					</p>
				)}
			{!link.available && (
				<p className="notice" role="status">
					This installation cannot link GitHub accounts yet: an administrator stores a GitHub App's client secret under Settings → Source first.
				</p>
			)}
			{failure !== null && <p className="error-text" role="alert">{failure}</p>}
			<div className="form-actions">
				{link.available && (
					<button type="button" className={link.account === null ? 'primary' : ''} disabled={busy} onClick={() => void start()}>
						{busy ? 'Opening GitHub…' : link.account === null ? 'Link GitHub account' : 'Link another GitHub account'}
					</button>
				)}
				{link.account !== null && <button type="button" className="danger" onClick={() => setUnlinking(true)}>Unlink</button>}
			</div>
			{unlinking && (
				<ConfirmDialog
					title="Unlink your GitHub account"
					confirmLabel="Unlink"
					body={<p>Your reviews on GitHub stop counting as approvals from now on. Plans they already approved stay approved.</p>}
					onConfirm={async () => {
						await api.githubAccount.unlink()
						onChanged()
					}}
					onClose={() => setUnlinking(false)}
				/>
			)}
		</section>
	)
}
