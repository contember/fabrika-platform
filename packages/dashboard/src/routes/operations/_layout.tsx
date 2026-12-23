import { Outlet } from '@buzola/router'
import { GateScreen } from '../../components/GateScreen'
import { useChunkRetry } from '../../lib/chunk-retry'

export default function OperationsLayout() {
	return (
		<Outlet
			fallback={<div className="loading">Connecting to Operations…</div>}
			errorFallback={(error) => <OperationsUnavailable error={error} />}
		/>
	)
}

// The plane's own outage screen, not RouteError: an Operations outage must read as bounded to this plane.
// A code chunk that failed to load says nothing of Operations, so it is no outage: the console retries it once.
function OperationsUnavailable({ error }: { error: Error }) {
	const reload = useChunkRetry(error)
	if (reload !== null) {
		return (
			<GateScreen icon="globe" tone="run" title="Network error" context="Operations plane">
				<p>Couldn't load this page. Check your connection and try again.</p>
				<button type="button" onClick={reload}>Retry</button>
			</GateScreen>
		)
	}
	return (
		<GateScreen icon="globe" tone="run" title="Operations is unavailable" context="Operations plane">
			<p className="error-text">{error.message}</p>
			<button type="button" onClick={() => location.reload()}>Retry connection</button>
		</GateScreen>
	)
}
