import { type MouseEvent, type ReactNode, useEffect, useId, useState } from 'react'
import { classNames } from './class-names'
import { Dialog } from './Dialog'
import { CountBadge } from './states'

export interface NavItem {
	readonly label: string
	readonly href: string
	readonly active?: boolean
	readonly count?: number
}

export interface AppShellProps {
	readonly brand: ReactNode
	readonly nav: readonly NavItem[]
	/** The signed-in caller, shown at the end of the top bar. */
	readonly user?: ReactNode
	readonly actions?: ReactNode
	/**
	 * The top bar on a wide screen: shown when there is a `user` or `actions`, unless `false`. A narrow screen always
	 * shows it, because it holds the button that opens the navigation.
	 */
	readonly topBar?: boolean
	/** The current navigation item: a soft accent (the default), or `filled` with the accent and an inverted count. */
	readonly navStyle?: 'soft' | 'filled'
	readonly children: ReactNode
	readonly navLabel?: string
	/** The accessible name of the button that opens the navigation on a narrow screen. */
	readonly menuLabel?: string
	/** The accessible name of the button that closes it. */
	readonly closeMenuLabel?: string
	readonly className?: string
}

// The breakpoint in components.css below which the drawer replaces the sidebar.
const NARROW_SCREEN = '(max-width: 768px)'

function NavList({ nav, label }: { readonly nav: readonly NavItem[]; readonly label: string }) {
	return (
		<nav className="fui-shell__nav" aria-label={label}>
			<ul className="fui-shell__nav-list">
				{nav.map((item) => (
					<li key={item.href}>
						<a
							href={item.href}
							className={classNames('fui-shell__nav-link', item.active && 'fui-shell__nav-link--active')}
							aria-current={item.active ? 'page' : undefined}
						>
							<span className="fui-shell__nav-label">{item.label}</span>
							{item.count !== undefined && <CountBadge count={item.count} />}
						</a>
					</li>
				))}
			</ul>
		</nav>
	)
}

export function AppShell({
	brand,
	nav,
	user,
	actions,
	topBar,
	navStyle = 'soft',
	children,
	navLabel = 'Main',
	menuLabel = 'Menu',
	closeMenuLabel = 'Close menu',
	className,
}: AppShellProps) {
	const [menuOpen, setMenuOpen] = useState(false)
	const drawerId = useId()
	const closeMenu = () => setMenuOpen(false)
	// Following any link in the drawer (an item, or a brand that links to the start page) closes it; opening one in a new tab does not.
	const closeOnFollowedLink = (event: MouseEvent<HTMLElement>) => {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
		const link = event.target instanceof Element ? event.target.closest('a[href]') : null
		if (link === null || link.hasAttribute('download')) return
		const target = link.getAttribute('target')
		if (target === null || target === '' || target === '_self') closeMenu()
	}
	const showTopBar = topBar !== false && (user !== undefined || actions !== undefined)

	// A screen that widens past the breakpoint shows the sidebar: the drawer would only hold the page locked behind it.
	useEffect(() => {
		if (!menuOpen) return
		const narrow = window.matchMedia(NARROW_SCREEN)
		const onChange = () => {
			if (!narrow.matches) setMenuOpen(false)
		}
		narrow.addEventListener('change', onChange)
		return () => narrow.removeEventListener('change', onChange)
	}, [menuOpen])

	return (
		<div className={classNames('fui-app', 'fui-shell', navStyle === 'filled' && 'fui-shell--nav-filled', className)}>
			<div className="fui-shell__sidebar">
				<div className="fui-shell__brand">{brand}</div>
				<NavList nav={nav} label={navLabel} />
			</div>
			<div className="fui-shell__body">
				<header className={classNames('fui-shell__topbar', !showTopBar && 'fui-shell__topbar--narrow-only')}>
					<div className="fui-shell__menu">
						<button
							type="button"
							className="fui-shell__menu-button"
							aria-label={menuLabel}
							aria-expanded={menuOpen}
							aria-controls={drawerId}
							onClick={() => setMenuOpen(true)}
						>
							<svg className="fui-shell__menu-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
								<path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
							</svg>
						</button>
						<div className="fui-shell__topbar-brand">{brand}</div>
					</div>
					<div className="fui-shell__actions">{actions}</div>
					{user !== undefined && <div className="fui-shell__user">{user}</div>}
				</header>
				<main className="fui-shell__main">{children}</main>
			</div>
			<Dialog
				open={menuOpen}
				placement="left"
				id={drawerId}
				title={<span onClick={closeOnFollowedLink}>{brand}</span>}
				onClose={closeMenu}
				closeLabel={closeMenuLabel}
				className="fui-shell__drawer"
			>
				<div onClick={closeOnFollowedLink}>
					<NavList nav={nav} label={navLabel} />
				</div>
			</Dialog>
		</div>
	)
}
