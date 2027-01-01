/** Text not read yet: a bar the height of one line, so what replaces it takes the same room. */
export function Blank({ width }: { width: number }) {
	return <span className="ov-blank" style={{ width: `${width}ch` }} aria-hidden="true">&nbsp;</span>
}
