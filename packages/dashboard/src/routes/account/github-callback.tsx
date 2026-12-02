import { createPage, Link, useSearchParams } from '@buzola/router'
import { useEffect, useRef, useState } from 'react'
import { api, type GitHubAccountLinkDto } from '../../lib/api'

/**
 * Where GitHub returns the person after its authorization page. The page posts the code and state back to Control from
 * this session, which must be the one that started the link; Control proves the account and links it.
 */
export default createPage()
	.route('/account/github/callback')
	.render(() => <GitHubCallback />)

type Outcome = { readonly kind: 'working' } | { readonly kind: 'linked'; readonly link: GitHubAccountLinkDto } | {
	readonly kind: 'failed'
	readonly message: string
}

export function GitHubCallback() {
	const params = useSearchParams()
	const [outcome, setOutcome] = useState<Outcome>({ kind: 'working' })
	const posted = useRef(false)
	const code = params['code'] ?? null
	const state = params['state'] ?? null
	const denied = params['error'] ?? null

	useEffect(() => {
		if (posted.current) return
		posted.current = true
		// The code is spent by this one post; keeping it out of the address bar keeps it out of history and a reload.
		window.history.replaceState(null, '', window.location.pathname)
		if (denied !== null || code === null || state === null) {
			setOutcome({ kind: 'failed', message: 'GitHub did not authorize the link. Start it again from your account page.' })
			return
		}
		api.githubAccount.complete({ code, state }).then(
			(link) => setOutcome({ kind: 'linked', link }),
			(error: unknown) => setOutcome({ kind: 'failed', message: error instanceof Error ? error.message : 'The link failed.' }),
		)
	}, [code, state, denied])

	return (
		<>
			<div className="page-head">
				<h1>GitHub account</h1>
			</div>
			<section>
				{outcome.kind === 'working' && <p role="status">Linking your GitHub account…</p>}
				{outcome.kind === 'linked' && (
					<p role="status">
						Linked to <strong>{outcome.link.account?.login ?? 'your account'}</strong>.
					</p>
				)}
				{outcome.kind === 'failed' && <p className="error-text" role="alert">{outcome.message}</p>}
				<p>
					<Link to="account/github">Back to your GitHub account</Link>
				</p>
			</section>
		</>
	)
}
