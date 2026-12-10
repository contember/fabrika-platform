import { type MouseEvent, type ReactNode, useEffect, useId, useState } from 'react'
import { classNames } from './class-names'
import { Dialog } from './Dialog'
import { CountBadge } from './states'

export interface NavItem {
	readonly label: string
	readonly href: string
	readonly active?: boolean
	readonly count?: number
	/** A decorative icon before the label, such as an inline `<svg>`; the label stays the link's accessible name. */
	readonly icon?: ReactNode
	/** Keeps an item apart from a group, which `items` marks. */
	readonly items?: never
}

/** A labelled group of navigation items: the label heads the group, and names its list for assistive technology. */
export interface NavGroup {
	readonly label: string
	readonly items: readonly NavItem[]
}

export type NavEntry = NavItem | NavGroup

function isNavGroup(entry: NavEntry): entry is NavGroup {
	return 'items' in entry
}

export interface AppShellProps {
	/** Rendered in the sidebar, the narrow top bar and the drawer, one visible at a time: keep it free of ids and state. */
	readonly brand: ReactNode
	/** Items, and groups of items, in order. */
	readonly nav: readonly NavEntry[]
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

function NavLink({ item }: { readonly item: NavItem }) {
	return (
		<li>
			<a
				href={item.href}
				className={classNames('fui-shell__nav-link', item.active && 'fui-shell__nav-link--active')}
				aria-current={item.active ? 'page' : undefined}
			>
				{item.icon != null && item.icon !== false && (
					<span className="fui-shell__nav-icon" aria-hidden="true">
						{item.icon}
					</span>
				)}
				<span className="fui-shell__nav-label">{item.label}</span>
				{item.count !== undefined && <CountBadge count={item.count} />}
			</a>
		</li>
	)
}

function NavList({ nav, label }: { readonly nav: readonly NavEntry[]; readonly label: string }) {
	// The sidebar and the drawer each render the list: the group labels' ids come from each instance.
	const id = useId()
	return (
		<nav className="fui-shell__nav" aria-label={label}>
			<ul className="fui-shell__nav-list">
				{nav.map((entry, index) =>
					isNavGroup(entry)
						? (
							<li key={`group-${index}`} className="fui-shell__nav-group">
								<span className="fui-shell__nav-group-label" id={`${id}-group-${index}`}>
									{entry.label}
								</span>
								<ul className="fui-shell__nav-list" aria-labelledby={`${id}-group-${index}`}>
									{entry.items.map((item) => <NavLink key={item.href} item={item} />)}
								</ul>
							</li>
						)
						: <NavLink key={entry.href} item={entry} />
				)}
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
