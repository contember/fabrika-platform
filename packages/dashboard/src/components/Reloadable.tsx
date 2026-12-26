import { createContext, type FunctionComponent, useContext, useState } from 'react'
import { ApiError } from '../lib/api'
import { Icon } from './Icon'

/** Where the page's read of its data stands: `refused` once a reload answered that it is gone or not the caller's. */
type Reload = 'settled' | 'running' | 'refused'

const ReloadContext = createContext<Reload>('settled')

/**
 * The reload of the page around. A poll runs only while it is `settled`, and depends on it: a reload that failed leaves
 * the same data, so an effect on the data alone would not run again.
 */
export function useReload(): Reload {
	return useContext(ReloadContext)
}

/** Why the reload failed, never the server's own message. */
function reasonOf(error: unknown): string {
	if (!(error instanceof ApiError)) return 'The page failed in your browser.'
	switch (error.httpStatus) {
		case 403:
			return 'You no longer have access to it.'
		case 404:
			return 'It no longer exists.'
		case 0:
			return 'The console could not reach the installation.'
		case 502:
		case 503:
		case 504:
			return 'The service behind it is not answering.'
		default:
			return 'The service behind it answered with an error.'
	}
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
		// The router clears the error as a reload starts; the notice stays until a load succeeds, so a failing poll does not blink.
		const [failure, setFailure] = useState<unknown>(undefined)
		if (!isLoading && failure !== reloadError) setFailure(reloadError)
		const failed = failure !== undefined
		const refused = failure instanceof ApiError && (failure.httpStatus === 403 || failure.httpStatus === 404)
		return (
			<ReloadContext.Provider value={isLoading ? 'running' : refused ? 'refused' : 'settled'}>
				<Page {...props} />
				{/* The status element is there from the start: a screen reader announces what changes in it, not one that appears. */}
				<div className={failed ? 'notice reload-notice' : undefined}>
					{failed && <Icon name="alert" size={16} />}
					<span role="status">
						{failed && (
							<>
								<strong>This page could not be refreshed.</strong> {reasonOf(failure)} You see what was read before.
							</>
						)}
					</span>
					{failed && <button type="button" className="btn small" onClick={invalidate}>Try again</button>}
				</div>
			</ReloadContext.Provider>
		)
	}
}
