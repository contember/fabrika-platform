/**
 * A `ref` for the box around a table (`.table-wrap`, `.ov-table-scroll`): marks it `data-fits` while the table is no wider
 * than the box. A box that scrolls sideways catches its table's sticky head and holds it in place, and CSS cannot tell
 * whether a table overflows. So the box scrolls until its table is known to fit, and only then lets the head stick to the
 * window (`styles.css`, Tables): no column is ever cut off.
 */
export function tableFrame(box: HTMLElement | null): (() => void) | undefined {
	const table = box?.querySelector('table')
	if (!box || !table) return undefined
	const measure = () => {
		box.toggleAttribute('data-fits', table.offsetWidth <= box.clientWidth)
	}
	measure()
	const resize = new ResizeObserver(measure)
	resize.observe(box)
	resize.observe(table)
	return () => resize.disconnect()
}
