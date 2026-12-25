import { createContext, type FunctionComponent, useContext, useState } from 'react'
import { Icon } from './Icon'
import { describeRouteError } from './RouteError'

const Reloading = createContext(false)

/**
 * Whether the page reads its data again just now. A poll waits for it: a reload that failed leaves the same data, so an
 * effect on the data alone would not run again.
 */
export function useReloading(): boolean {
	return useContext(Reloading)
}

/** What the router gives a page with a loader. */
interface ReloadProps {
	readonly invalidate: () => void
	readonly isLoading: boolean
	readonly reloadError: unknown
}

/**
 * The render of every page with a loader (`failed-reload.test.tsx` holds each to it). When a reload fails, the router keeps
 * the page and its unsaved input and only passes `reloadError`: this says so, for every page in one place.
 */
export function reloadable<P extends ReloadProps>(Page: FunctionComponent<P>): FunctionComponent<P> {
	return function Reloadable(props: P) {
		const { invalidate, isLoading, reloadError } = props
		// The router clears the error as a reload starts; the notice stays until one succeeds, so a failing poll does not blink.
		const [failure, setFailure] = useState<unknown>(undefined)
		if (!isLoading && failure !== reloadError) setFailure(reloadError)
		return (
			<Reloading.Provider value={isLoading}>
				<Page {...props} />
				{failure !== undefined && (
					<div className="notice reload-notice" role="status">
						<Icon name="alert" size={16} />
						<span>
							<strong>This page could not be refreshed.</strong> It shows what was read before. {describeRouteError(failure).title}.
						</span>
						<button type="button" className="btn small" disabled={isLoading} onClick={invalidate}>Try again</button>
					</div>
				)}
			</Reloading.Provider>
		)
	}
}
