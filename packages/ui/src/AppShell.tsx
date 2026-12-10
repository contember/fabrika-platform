import { type ReactNode, useEffect, useId, useState } from 'react'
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

// The width above which the sidebar shows; it mirrors the breakpoint in components.css.
const WIDE_SCREEN = '(min-width: 769px)'

function NavList({ nav, label, onNavigate }: { readonly nav: readonly NavItem[]; readonly label: string; readonly onNavigate?: () => void }) {
	return (
		<nav className="fui-shell__nav" aria-label={label}>
			<ul className="fui-shell__nav-list">
				{nav.map((item) => (
					<li key={item.href}>
						<a
							href={item.href}
							className={classNames('fui-shell__nav-link', item.active && 'fui-shell__nav-link--active')}
							aria-current={item.active ? 'page' : undefined}
							onClick={onNavigate}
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
	const showTopBar = topBar !== false && (user !== undefined || actions !== undefined)

	// A screen that widens past the breakpoint shows the sidebar: the drawer would only hold the page locked behind it.
	useEffect(() => {
		if (!menuOpen) return
		const wide = window.matchMedia(WIDE_SCREEN)
		const onChange = () => {
			if (wide.matches) setMenuOpen(false)
		}
		wide.addEventListener('change', onChange)
		return () => wide.removeEventListener('change', onChange)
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
				title={brand}
				onClose={closeMenu}
				closeLabel={closeMenuLabel}
				className="fui-shell__drawer"
			>
				<NavList nav={nav} label={navLabel} onNavigate={closeMenu} />
			</Dialog>
		</div>
	)
}
