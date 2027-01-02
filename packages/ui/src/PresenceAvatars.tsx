import { classNames } from './class-names'

export interface PresentPerson {
	readonly id: string
	readonly name: string
	/** Does something right now, such as typing: their mark stands out. */
	readonly active?: boolean
}

export interface PresenceAvatarsProps {
	readonly people: readonly PresentPerson[]
	/** What the list is of, for a screen reader. */
	readonly label?: string
	/** How many people get a mark of their own; the rest are counted in one more. */
	readonly max?: number
	/** What the mark of the rest says. */
	readonly more?: (names: readonly string[]) => string
	/** What a screen reader and the tooltip add to the name of somebody `active`. */
	readonly activeLabel?: string
	readonly className?: string
}

/** The people who have the same open, by their initials. Nothing while there is nobody. */
export function PresenceAvatars({
	people,
	label = 'Also here',
	max = 4,
	more = (names) => names.join(', '),
	activeLabel = 'active',
	className,
}: PresenceAvatarsProps) {
	if (people.length === 0) return null
	const shown = people.length > max ? people.slice(0, max) : people
	const rest = people.slice(shown.length)
	return (
		<ul className={classNames('fui-presence', className)} aria-label={label}>
			{shown.map(({ id, name, active = false }) => (
				<Mark key={id} short={initials(name)} long={active ? `${name}, ${activeLabel}` : name} active={active} />
			))}
			{rest.length > 0 && <Mark short={`+${rest.length}`} long={more(rest.map(({ name }) => name))} active={false} />}
		</ul>
	)
}

function Mark({ short, long, active }: { readonly short: string; readonly long: string; readonly active: boolean }) {
	return (
		<li className={classNames('fui-presence__person', active && 'fui-presence__person--active')} title={long}>
			<span aria-hidden="true">{short}</span>
			<span className="fui-visually-hidden">{long}</span>
		</li>
	)
}

/** The first letters of the first and the last word, each a whole character also outside the basic plane. */
function initials(name: string): string {
	const words = name.split(/\s+/).filter((word) => word !== '')
	const picked = words.length > 1 ? [words[0], words.at(-1)] : words
	return picked.map((word) => [...(word ?? '')][0] ?? '').join('').toLocaleUpperCase() || '?'
}
