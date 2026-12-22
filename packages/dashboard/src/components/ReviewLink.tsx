import { Link } from '@buzola/router'

/**
 * The verb at the end of an Approvals row: `Review`, the row's main verb in accent, while the next decision is the
 * viewer's; a plain `Open` once it waits for somebody else or nothing is left to decide.
 */
export function ReviewLink(
	{ to, id, yours }: { to: 'approvals/detail' | 'approvals/plans/detail' | 'approvals/requests/detail'; id: string; yours: boolean },
) {
	return (
		<Link to={to} params={{ id }} className={yours ? 'btn accent small' : 'btn small'}>
			{yours ? 'Review' : 'Open'}
		</Link>
	)
}
