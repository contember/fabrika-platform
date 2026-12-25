import { useEffect, useState } from 'react'
import { Icon } from './Icon'
import { useReloading } from './Reloadable'

/** When a page's data was read, and the button that reads it again. */
export function Snapshot({ loadedAt, label, onRefresh }: { loadedAt: number; label: string; onRefresh: () => void }) {
	const [refreshing, setRefreshing] = useState(false)
	const reloading = useReloading()
	useEffect(() => {
		if (!reloading) setRefreshing(false)
	}, [reloading, loadedAt])
	return (
		<>
			<span className="ov-updated" role="status">
				{refreshing ? 'Refreshing…' : `Snapshot · ${new Date(loadedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`}
			</span>
			<button
				type="button"
				className="btn ghost icon-btn"
				aria-label={label}
				disabled={refreshing}
				onClick={() => {
					setRefreshing(true)
					onRefresh()
				}}
			>
				<Icon name="refresh" />
			</button>
		</>
	)
}
