import { useEffect, useState } from 'react'
import { ApiError } from '../lib/api'
import { isChunkLoadError, retryChunkLoadOnce } from '../lib/chunk-retry'
import { GateScreen, type GateTone } from './GateScreen'
import { Icon, type IconName } from './Icon'

interface RouteErrorProps {
	error: Error
}

/** Title + body for a route error, mapped by type, never echoing a raw server message. */
function describe(error: Error): { title: string; body: string; icon: IconName; tone: GateTone } {
	if (error instanceof ApiError) {
		if (error.httpStatus === 403) {
			return {
				title: "You don't have permission to view this",
				body: 'Your account is missing the permission this page requires. Ask a fabrika admin if you think this is wrong.',
				icon: 'lock',
				tone: 'neutral',
			}
		}
		if (error.httpStatus === 404) {
			return {
				title: 'Not found',
				body: "The thing you're looking for doesn't exist, or was removed.",
				icon: 'search',
				tone: 'neutral',
			}
		}
		if (error.httpStatus === 502 || error.httpStatus === 503 || error.httpStatus === 504) {
			return {
				title: 'A service is not answering',
				body:
					'The console reached the installation, but the service behind this page did not answer: it may be starting, restarting or down. Try again in a minute. If it stays down, its health and its log say why.',
				icon: 'globe',
				tone: 'run',
			}
		}
		if (error.httpStatus === 0) {
			return {
				title: 'Network error',
				body: "Couldn't reach the control plane. Check your connection and try again.",
				icon: 'globe',
				tone: 'run',
			}
		}
		// Only an answer with a status names a time worth looking up: the status line below shows both.
		if (error.httpStatus !== undefined) {
			return {
				title: 'This page failed to load',
				body:
					'The service behind it answered with an error. Try again; if it keeps failing, the service log holds the cause at the time shown below, which is what an administrator of this installation looks for.',
				icon: 'alert',
				tone: 'stop',
			}
		}
	}
	if (isChunkLoadError(error)) {
		return {
			title: 'Network error',
			body: "Couldn't load this page. Check your connection and try again.",
			icon: 'globe',
			tone: 'run',
		}
	}
	// Anything else failed in the browser, in the console's own page: no service answered, so no log holds it.
	return {
		title: 'This page failed to load',
		body:
			'The page itself failed in your browser; no service reported an error. Reload to try again. If it keeps failing, it is a fault in the console.',
		icon: 'alert',
		tone: 'stop',
	}
}

/**
 * Styled fallback for loader/render failures, wired as the layout `<Outlet errorFallback>`. Maps the
 * error by type/status. It never renders the raw `error.message`, which can carry an internal server
 * string. For an `ApiError` the status and the time it failed are shown, the two things that find the
 * failure in a service's log. The error carries no name of the service that failed, so the page names
 * none. (401 / Access bounces are handled inside the RPC client via a guarded SSO navigation, so they
 * normally never reach here.)
 */
export function RouteError({ error }: RouteErrorProps) {
	const { title, body, icon, tone } = describe(error)
	const code = error instanceof ApiError && error.httpStatus !== 0 ? error.httpStatus ?? null : null
	const [failedAt] = useState(() => new Date().toLocaleTimeString())
	const status = code === null ? null : `Status ${code} · at ${failedAt}`
	const chunk = isChunkLoadError(error)
	useEffect(() => {
		if (chunk) retryChunkLoadOnce(() => window.sessionStorage, location.pathname, Date.now(), () => location.reload())
	}, [chunk])

	return (
		<GateScreen icon={icon} tone={tone} title={title} {...(status === null ? {} : { status })}>
			<p>{body}</p>
			<button type="button" onClick={() => location.reload()}>
				<Icon name="refresh" size={14} />
				Retry
			</button>
		</GateScreen>
	)
}
