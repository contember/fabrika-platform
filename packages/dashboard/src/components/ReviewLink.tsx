import { Link } from '@buzola/router'

/**
 * The verb at the end of an Approvals row: `Review`, the row's main verb in accent, while the next decision is the
 * viewer's; a plain `Open` once it waits for somebody else or nothing is left to decide. The row's subject is its link
 * for the keyboard and for a screen reader, so this one is a target for the pointer only: one focus stop per row, and
 * no "Review" in a list of links that names nothing.
 */
export function ReviewLink(
	{ to, id, yours }: { to: 'approvals/detail' | 'approvals/plans/detail' | 'approvals/requests/detail'; id: string; yours: boolean },
) {
	return (
		<Link to={to} params={{ id }} className={yours ? 'btn accent small' : 'btn small'} tabIndex={-1} aria-hidden="true">
			{yours ? 'Review' : 'Open'}
		</Link>
	)
}
