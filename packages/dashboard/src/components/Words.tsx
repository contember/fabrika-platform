/**
 * Words of the access diff or the surface with each `name` set as code, the way they quote identifiers. An odd count of
 * backticks leaves the last one open: the text then shows as it is. An escaped backtick, one of a text the words quote,
 * opens no code and is shown with its backslash, as an escaped quotation mark is.
 */
export function Words({ text }: { text: string }) {
	const parts = text.split(/(?<!\\)`/)
	if (parts.length % 2 === 0) return <>{text}</>
	return <>{parts.map((part, index) => (index % 2 === 1 ? <code key={`${index}:${part}`}>{part}</code> : part))}</>
}
