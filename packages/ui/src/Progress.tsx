import { type ReactNode, useId } from 'react'
import { classNames } from './class-names'

export interface ProgressProps {
	/** What progresses; it names the bar for assistive technology. */
	readonly label: ReactNode
	readonly value: number
	readonly max?: number
	/** The value as a reader says it, such as "3 of 8 done"; shown beside the label. */
	readonly valueText?: string
	readonly tone?: 'accent' | 'success' | 'warning' | 'danger'
	readonly className?: string
}

/** A labelled progress bar over the native `<progress>` element. */
export function Progress({ label, value, max = 100, valueText, tone = 'accent', className }: ProgressProps) {
	const labelId = `${useId()}-label`
	return (
		<div className={classNames('fui-progress', `fui-progress--${tone}`, className)}>
			<div className="fui-progress__head">
				<span className="fui-progress__label" id={labelId}>{label}</span>
				{valueText !== undefined && <span className="fui-progress__value" aria-hidden="true">{valueText}</span>}
			</div>
			<progress className="fui-progress__bar" aria-labelledby={labelId} aria-valuetext={valueText} value={value} max={max} />
		</div>
	)
}
