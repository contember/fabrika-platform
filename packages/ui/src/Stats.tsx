import type { ReactNode } from 'react'
import { classNames } from './class-names'

export interface StatItem {
	readonly label: ReactNode
	readonly value: ReactNode
	/** A change beside the value, such as "+12% on last month"; `deltaTone` says whether it is good news. */
	readonly delta?: ReactNode
	readonly deltaTone?: 'success' | 'danger' | 'neutral'
	/** A line under the value: what it counts, or since when. */
	readonly hint?: ReactNode
}

export interface StatsProps {
	readonly items: readonly StatItem[]
	readonly className?: string
}

/** A row of key figures (KPI tiles): each a label, a large value, and an optional change and hint. */
export function Stats({ items, className }: StatsProps) {
	return (
		<dl className={classNames('fui-stats', className)}>
			{items.map((item, index) => (
				<div key={index} className="fui-stat">
					<dt className="fui-stat__label">{item.label}</dt>
					<dd className="fui-stat__value">{item.value}</dd>
					{item.delta != null && item.delta !== false && (
						<dd className={classNames('fui-stat__delta', `fui-stat__delta--${item.deltaTone ?? 'neutral'}`)}>{item.delta}</dd>
					)}
					{item.hint != null && item.hint !== false && <dd className="fui-stat__hint">{item.hint}</dd>}
				</div>
			))}
		</dl>
	)
}
