import type { ReactNode } from 'react'
import { tableFrame } from '../lib/table-frame'
import { Icon, type IconName } from './Icon'

interface TableProps {
	head: ReactNode
	children: ReactNode
	/** Rendered in place of the body when there are no rows, usually an `<EmptyState>`. */
	empty?: ReactNode
	isEmpty?: boolean
	colSpan?: number
	/** `stack-narrow`: below 860px each row stacks as an entry instead of the table scrolling sideways (`styles.css`). */
	layout?: 'stack-narrow'
}

/** A tiny semantic table wrapper with a built-in empty state. */
export function Table({ head, children, empty, isEmpty, colSpan = 1, layout }: TableProps) {
	return (
		<div className={layout === undefined ? 'table-wrap' : `table-wrap ${layout}`} ref={tableFrame}>
			<table>
				<thead>{head}</thead>
				<tbody>
					{isEmpty
						? (
							<tr>
								<td className="empty" colSpan={colSpan}>{empty ?? <EmptyState title="Nothing here yet" />}</td>
							</tr>
						)
						: children}
				</tbody>
			</table>
		</div>
	)
}

interface EmptyStateProps {
	icon?: IconName
	title: string
	body?: ReactNode
	/** The one thing to do about it: a link or button, not a list of options. */
	action?: ReactNode
}

export function EmptyState({ icon, title, body, action }: EmptyStateProps) {
	return (
		<div className="empty-state">
			{icon !== undefined && <Icon name={icon} size={22} />}
			<div className="empty-title">{title}</div>
			{body !== undefined && <div className="empty-body">{body}</div>}
			{action !== undefined && <div className="empty-actions">{action}</div>}
		</div>
	)
}
