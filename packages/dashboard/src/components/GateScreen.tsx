import type { ReactNode } from 'react'
import { Icon, type IconName } from './Icon'

/**
 * The state the screen reports, in the console's lamp colours: `neutral` for a wall or a missing page, which nothing
 * fixes by waiting, `run` for an outage that a retry may get past, `stop` for a failure.
 */
export type GateTone = 'neutral' | 'run' | 'stop'

interface GateScreenProps {
	/** The state's glyph, over the title. A permission wall has none: its words say all there is. */
	icon?: IconName
	tone?: GateTone
	title: string
	/** Which part of the console answers, at the left under the words: an outage reads as bounded to its plane. */
	context?: string
	/** The status for whoever reports it, at the right under the words. */
	status?: string
	/** The sentence and the one way on. */
	children: ReactNode
}

/**
 * Why a page is not shown: a route error, a permission wall, a missing page, a plane that does not answer. A narrow
 * column in the middle of the workspace: the state's glyph, in the state's colour as a lamp has it, the words, the one
 * way on, and the context and the status in a line under them.
 */
export function GateScreen({ icon, tone = 'neutral', title, context, status, children }: GateScreenProps) {
	return (
		<div className="gate">
			<section className="gate-screen" data-tone={tone}>
				{icon !== undefined && (
					<div className="gate-glyph" aria-hidden="true">
						<Icon name={icon} size={24} />
					</div>
				)}
				<h1>{title}</h1>
				{children}
			</section>
			{(context !== undefined || status !== undefined) && (
				<p className="gate-foot">
					{context !== undefined && <span>{context}</span>}
					{status !== undefined && <span className="gate-status">{status}</span>}
				</p>
			)}
		</div>
	)
}
