import { type MouseEvent, type ReactNode, useEffect } from 'react'
import { Dialog } from './Dialog'

export interface NavDrawerProps {
	readonly open: boolean
	readonly onClose: () => void
	/** Heads the drawer, such as the application's brand; a link in it closes the drawer like an item does. */
	readonly title: ReactNode
	/** The navigation: following any link in it closes the drawer. */
	readonly children: ReactNode
	/** The drawer's id, for the button that names it in `aria-controls`. */
	readonly id?: string
	readonly closeLabel?: string
	readonly className?: string
	/** The narrow screen the drawer serves, as a media query: once the screen no longer matches, it closes. */
	readonly narrowScreen?: string
}

/**
 * The navigation of a narrow screen: the kit's dialog along the left edge, closed by its button, Escape, a tap outside, a
 * swipe to the left, a followed link, or a screen that widens past `narrowScreen`. `AppShell` opens it from its top bar.
 */
export function NavDrawer({
	open,
	onClose,
	title,
	children,
	id,
	closeLabel = 'Close menu',
	className,
	narrowScreen = '(max-width: 768px)',
}: NavDrawerProps) {
	// Opening a link in a new tab keeps the drawer; following one in this page closes it.
	const closeOnFollowedLink = (event: MouseEvent<HTMLElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
		const link = event.target instanceof Element ? event.target.closest('a[href]') : null
		if (link === null || link.hasAttribute('download')) return
		const target = link.getAttribute('target')
		if (target === null || target === '' || target === '_self') onClose()
	}

	// A screen that widens past the breakpoint shows the wide navigation: the drawer would only hold the page locked behind it.
	useEffect(() => {
		if (!open) return
		const narrow = window.matchMedia(narrowScreen)
		const onChange = () => {
			if (!narrow.matches) onClose()
		}
		narrow.addEventListener('change', onChange)
		return () => narrow.removeEventListener('change', onChange)
	}, [open, narrowScreen, onClose])

	return (
		<Dialog
			open={open}
			placement="left"
			id={id}
			title={<span onClick={closeOnFollowedLink}>{title}</span>}
			onClose={onClose}
			closeLabel={closeLabel}
			className={className}
		>
			<div onClick={closeOnFollowedLink}>{children}</div>
		</Dialog>
	)
}
