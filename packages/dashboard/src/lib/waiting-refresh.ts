import { useEffect } from 'react'

const REFRESH_MS = 60_000

/**
 * Reloads an open page once `changed` answers that what it shows has moved on: asked when the reader comes back to the
 * window, and once a minute while it is visible. Only a change reloads, because a page's loader may read IAM, which audits
 * every read, and a reload that fails replaces the page; a check that fails keeps the page as it is.
 */
export function useRefreshWhenChanged(changed: () => Promise<boolean>, refresh: () => void): void {
	useEffect(() => {
		let current = true
		// Coming back to a hidden tab raises both events: one check at a time.
		let checking = false
		const check = () => {
			if (checking || document.visibilityState !== 'visible') return
			checking = true
			changed()
				.then((moved) => {
					if (moved && current) refresh()
				}, () => undefined)
				.finally(() => {
					checking = false
				})
		}
		const timer = window.setInterval(check, REFRESH_MS)
		window.addEventListener('focus', check)
		document.addEventListener('visibilitychange', check)
		return () => {
			current = false
			window.clearInterval(timer)
			window.removeEventListener('focus', check)
			document.removeEventListener('visibilitychange', check)
		}
	}, [changed, refresh])
}
