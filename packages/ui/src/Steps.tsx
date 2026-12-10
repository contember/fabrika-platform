import type { ReactNode } from 'react'
import { classNames } from './class-names'

export interface StepItem {
	readonly label: ReactNode
	readonly state: 'done' | 'current' | 'upcoming'
	/** A link to the step: a document of a trail, or a step a person may go back to. */
	readonly href?: string
	/** A line under the label, such as a date or a number. */
	readonly meta?: ReactNode
}

export interface StepsProps {
	/** The list's accessible name, such as "Deal stage" or "Related documents". */
	readonly label: string
	readonly items: readonly StepItem[]
	/** `stepper`: numbered steps joined by a line; `trail`: a chain of documents, each after a separator. */
	readonly variant?: 'stepper' | 'trail'
	/** Read after a finished step's label by assistive technology; a trail's earlier documents are not steps done. */
	readonly doneLabel?: string
	readonly className?: string
}

/** A process's steps or a chain of related documents, in order; the current one is `aria-current="step"`. */
export function Steps({ label, items, variant = 'stepper', doneLabel = 'done', className }: StepsProps) {
	return (
		<ol className={classNames('fui-steps', `fui-steps--${variant}`, className)} aria-label={label}>
			{items.map((item, index) => {
				const current = item.state === 'current' ? 'step' : undefined
				// A link carries `aria-current` itself; a plain label is a span without a role, so its list item carries it.
				return (
					<li
						key={index}
						className={classNames('fui-steps__item', `fui-steps__item--${item.state}`)}
						aria-current={item.href === undefined ? current : undefined}
					>
						{variant === 'stepper' && (
							<span className="fui-steps__marker" aria-hidden="true">
								{item.state === 'done' ? '✓' : index + 1}
							</span>
						)}
						<span className="fui-steps__body">
							{item.href === undefined
								? <span className="fui-steps__label">{item.label}</span>
								: <a className="fui-steps__label" href={item.href} aria-current={current}>{item.label}</a>}
							{variant === 'stepper' && item.state === 'done' && <span className="fui-visually-hidden">({doneLabel})</span>}
							{item.meta != null && item.meta !== false && <span className="fui-steps__meta">{item.meta}</span>}
						</span>
					</li>
				)
			})}
		</ol>
	)
}
