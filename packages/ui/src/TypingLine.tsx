import { classNames } from './class-names'

export interface TypingLineProps {
	/** The names of the people who type now. */
	readonly names: readonly string[]
	/** What the line says of them, at least one. */
	readonly text?: (names: readonly string[]) => string
	readonly className?: string
}

/** Who is typing. The line keeps its height while nobody is, so what is above it does not jump. */
export function TypingLine({ names, text = english, className }: TypingLineProps) {
	return (
		<p className={classNames('fui-typing', className)} role="status">
			{names.length > 0 && text(names)}
		</p>
	)
}

function english(names: readonly string[]): string {
	const [first = '', second = ''] = names
	if (names.length === 1) return `${first} is typing…`
	if (names.length === 2) return `${first} and ${second} are typing…`
	return `${first} and ${names.length - 1} others are typing…`
}
