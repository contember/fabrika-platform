interface ClipProps {
	/** The whole value: shown as far as it fits, and in full in the tooltip. */
	value: string
	/** Set in mono, as an identifier (a repository, a ref, a path) is. */
	code?: boolean
	className?: string
}

/**
 * A long value on one line, cut short with an ellipsis where its column ends. It belongs in a table's `grow` column,
 * which gives it the room there is; anywhere else it shows the whole value.
 */
export function Clip({ value, code = false, className }: ClipProps) {
	return (
		<span className={className === undefined ? 'clip' : `clip ${className}`} title={value}>
			{code ? <code>{value}</code> : <span>{value}</span>}
		</span>
	)
}
