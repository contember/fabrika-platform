import type { ReactNode } from 'react'
import type { ProviderRemovalLines } from '../../lib/api'
import { Words } from '../Words'

/** What a delete of an environment or an application answers beyond `ok`: the provider's lines and an audit warning. */
export interface RemovalOutcome extends ProviderRemovalLines {
	readonly warning?: string
}

/** Whether the delete's answer has anything to tell the person who deleted. */
export function hasRemovalReport(outcome: RemovalOutcome): boolean {
	return (outcome.removed?.length ?? 0) > 0 || (outcome.kept?.length ?? 0) > 0 || outcome.warning !== undefined
}

/**
 * After a delete, what the provider deleted for it and what it left as the operator's, each line with how to remove it
 * (Cloudflare: a Postgres environment's Hyperdrive config, its database's schema and roles), in Control's own words.
 */
export function RemovalReport({ subject, outcome, children }: { subject: ReactNode; outcome: RemovalOutcome; children?: ReactNode }) {
	const removed = outcome.removed ?? []
	const kept = outcome.kept ?? []
	return (
		<div className="notice removal-report" role="status">
			<div>
				<p>Deleted {subject}.</p>
				{removed.length > 0 && (
					<>
						<p>Also deleted at the provider:</p>
						<ul>
							{removed.map((line) => (
								<li key={line}>
									<Words text={line} />
								</li>
							))}
						</ul>
					</>
				)}
				{kept.length > 0 && (
					<>
						<p>Left for you to remove:</p>
						<ul>
							{kept.map((line) => (
								<li key={line}>
									<Words text={line} />
								</li>
							))}
						</ul>
					</>
				)}
				{outcome.warning !== undefined && <p className="muted small">{outcome.warning}</p>}
				{children}
			</div>
		</div>
	)
}
