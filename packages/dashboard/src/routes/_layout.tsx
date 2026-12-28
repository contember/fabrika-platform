import { Link, Outlet, useNavigate, useRoute } from '@buzola/router'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { NavDrawer } from '@fabrika/ui'
import { type RefObject, useCallback, useEffect, useId, useRef, useState } from 'react'
// The console ships from the installation's own checkout, whose packages carry the release's version
// (`release:validate` holds every package and the tag to it), so the console's version is the installation's.
import { version as fabrikaVersion } from '../../package.json'
import { type Command, CommandPalette, shortcutLabel, usePaletteShortcut } from '../components/CommandPalette'
import { GateScreen } from '../components/GateScreen'
import { BrandMark, Icon, type IconName } from '../components/Icon'
import { RouteError } from '../components/RouteError'
import { api, quietControl } from '../lib/api'
import { type ConsoleCaller, holdsAtApp, mayOpen, type NavPage, opensDataView } from '../lib/console-access'
import { ConsoleAccessContext } from '../lib/console-caller'
import { sharedGrantRequests } from '../lib/grant-requests-read'
import { findPeople, quietIamClient } from '../lib/iam'
import { OVERVIEW_ACCESS_REFRESH_MS } from '../lib/overview'
import { type ConsoleSession, consoleSession } from '../lib/session'
import { SETTINGS_PAGES } from '../lib/settings'
import { effectiveTheme, pinTheme, type Theme, THEME_CHANGE_EVENT } from '../lib/theme'
import { onDecision, waitingDecisions } from '../lib/waiting-decisions'
import { operationsClient } from '../operations/client'

interface NavItem {
	to: NavPage
	label: string
	/** Distinguishes repeated visible labels for assistive technology and browser automation. */
	accessibleLabel?: string
	/** The rail stays label-only; this explains the label on hover. */
	description: string
	icon: IconName
	match: string
	/** For a section's own landing page, whose path is a prefix of every page under it. */
	exact?: boolean
	/** Other paths under which this item stays lit. */
	also?: readonly string[]
}

interface NavSection {
	label: string
	items: NavItem[]
}

/**
 * The overview spans all planes, so it sits above them rather than inside any section. It is "Home", so the rail's
 * first item is not one of three "Overview"s; the planes' own overviews keep that word under their section's label.
 */
const LEAD: NavItem = {
	to: 'index',
	label: 'Home',
	description: 'Console overview: all planes at a glance',
	icon: 'home',
	match: '/',
	exact: true,
}

/** Work done day to day. What is set once and rarely changed is on the Settings page (`lib/settings.ts`). */
const NAV: NavSection[] = [
	{
		label: 'Delivery',
		items: [
			{ to: 'apps', label: 'Applications', description: 'Sources and targets', icon: 'app', match: '/apps' },
			{ to: 'fleet', label: 'Fleet', description: 'Every environment: owner, use, release and upkeep', icon: 'fleet', match: '/fleet' },
			{ to: 'runs', label: 'Deploy runs', description: 'Build and release log', icon: 'runs', match: '/runs' },
			{ to: 'approvals', label: 'Approvals', description: 'Changes waiting for a person to decide', icon: 'stamp', match: '/approvals' },
			{ to: 'mail', label: 'Mail', description: 'Relayed mail and its gate', icon: 'mail', match: '/mail' },
			{ to: 'data', label: 'Data', description: 'The environments whose data you may read', icon: 'database', match: '/data' },
		],
	},
	{
		label: 'Access',
		items: [
			{
				to: 'access',
				label: 'Overview',
				accessibleLabel: 'Access overview',
				description: 'The access plane at a glance',
				icon: 'shield',
				match: '/access',
				exact: true,
			},
			{ to: 'access/users', label: 'Users', description: 'People who can sign in', icon: 'users', match: '/access/users' },
			{ to: 'access/credentials', label: 'Credentials', description: 'API keys and share links', icon: 'key', match: '/access/credentials' },
			{ to: 'access/permissions', label: 'Permissions', description: 'Roles, actions and scopes', icon: 'schema', match: '/access/permissions' },
			{ to: 'access/audit', label: 'Audit', description: 'Changes and sign-in decisions', icon: 'history', match: '/access/audit' },
		],
	},
	{
		label: 'Operations',
		items: [
			{
				to: 'operations',
				label: 'Overview',
				accessibleLabel: 'Operations overview',
				description: 'The operations plane at a glance',
				icon: 'gauge',
				match: '/operations',
				exact: true,
			},
			{ to: 'operations/errors', label: 'Errors', description: 'Application failures and triage', icon: 'alert', match: '/operations/errors' },
			{ to: 'operations/releases', label: 'Releases', description: 'Release and regression context', icon: 'commit', match: '/operations/releases' },
			{ to: 'operations/health', label: 'Health', description: 'Runtime and pipeline signals', icon: 'heart', match: '/operations/health' },
		],
	},
	{
		label: 'Your applications',
		items: [
			{ to: 'people', label: 'People', description: 'Roles of the applications you administer', icon: 'id-card', match: '/people' },
		],
	},
]

/** The rail's last item; it stays lit on every page its tiles open. */
const SETTINGS: NavItem = {
	to: 'settings',
	label: 'Settings',
	description: 'How this installation is set up',
	icon: 'sliders',
	match: '/settings',
	also: SETTINGS_PAGES.map((page) => page.match),
}

/** Every page with a rule of its own, for a page reached by its address. Its own match first, before Settings'. */
const PAGES: readonly NavItem[] = [
	LEAD,
	...NAV.flatMap((section) => section.items),
	...SETTINGS_PAGES.map((page): NavItem => ({ to: page.to, label: page.title, description: page.description, icon: page.icon, match: page.match })),
	{ ...SETTINGS, also: [], exact: true },
]

function under(match: string, pathname: string): boolean {
	return pathname === match || pathname.startsWith(`${match}/`)
}

function isActive(item: NavItem, pathname: string): boolean {
	if (item.exact === true) return pathname === item.match
	return under(item.match, pathname) || (item.also ?? []).some((match) => under(match, pathname))
}

/**
 * The rail as this caller may use it: a section with no usable page is left out, and Settings when no tile opens. Data is
 * only in the rail of a caller who cannot open the overview: whoever can reaches data through it and the applications.
 */
export function visibleNav(caller: ConsoleCaller): { lead: NavItem | null; sections: NavSection[]; settings: NavItem | null } {
	const lead = mayOpen(caller, LEAD.to) ? LEAD : null
	const sections = NAV
		.map((section) => ({ ...section, items: section.items.filter((item) => mayOpen(caller, item.to) && (item.to !== 'data' || lead === null)) }))
		.filter((section) => section.items.length > 0)
	return { lead, sections, settings: mayOpen(caller, SETTINGS.to) ? SETTINGS : null }
}

export default function RootLayout() {
	const { pathname } = useRoute()
	const session = useConsoleSession()
	useFoldedHead(pathname)
	const [paletteOpen, setPaletteOpen] = useState(false)
	// Only once the session is read: a press before that would open the palette seconds later, over whatever is then shown.
	usePaletteShortcut(session !== null, setPaletteOpen)
	const [menuOpen, setMenuOpen] = useState(false)
	const closeMenu = useCallback(() => setMenuOpen(false), [])
	const drawerId = useId()
	const waiting = useWaitingCount(session, pathname)
	const railScroll = useRef<HTMLDivElement>(null)
	useScrollMore(railScroll)
	const railSettings = session === null ? null : visibleNav(session).settings

	return (
		<div className="app-shell">
			{/* The first stop for a keyboard: past the rail's links, straight to the page. */}
			<a
				href={`#${MAIN_ID}`}
				className="skip-link"
				onClick={(event) => {
					// The router owns the address, so the link moves focus itself rather than setting a hash.
					event.preventDefault()
					document.getElementById(MAIN_ID)?.focus()
				}}
			>
				Skip to content
			</a>
			<aside className="sidebar">
				<div className="brand">
					{/* A narrow screen has no room for the rail: this button opens it as the kit's drawer. */}
					<button
						type="button"
						className="menu-button"
						aria-label="Menu"
						aria-expanded={menuOpen}
						aria-controls={drawerId}
						disabled={session === null}
						onClick={() => setMenuOpen(true)}
					>
						<Icon name="menu" />
					</button>
					<Brand />
				</div>
				<button type="button" className="palette-trigger" onClick={() => setPaletteOpen(true)} aria-keyshortcuts="Meta+K Control+K">
					<Icon name="search" />
					<span className="palette-trigger-label">Go to…</span>
					<kbd>{shortcutLabel()}</kbd>
				</button>
				<div className="sidebar-scroll" ref={railScroll}>
					{session !== null && <Navigation caller={session} pathname={pathname} waiting={waiting} withSettings={false} />}
				</div>
				{/* Settings and the person stay at the rail's foot, outside its scroll, so a short window never hides them. */}
				<div className="sidebar-account">
					{railSettings !== null && (
						<nav aria-label="Installation settings" className="sidebar-settings">
							<NavLink item={railSettings} pathname={pathname} />
						</nav>
					)}
					<AccountMenu session={session} />
				</div>
			</aside>
			<main className="content" id={MAIN_ID} tabIndex={-1}>
				<div className="workspace">
					{session === null
						? <div className="loading">Loading console…</div>
						: (
							<ConsoleAccessContext.Provider value={session.access}>
								<Workspace session={session} pathname={pathname} />
							</ConsoleAccessContext.Provider>
						)}
				</div>
			</main>
			<NavDrawer
				open={menuOpen && session !== null}
				id={drawerId}
				title={<Brand />}
				onClose={closeMenu}
				className="console-drawer"
				narrowScreen={NARROW_SCREEN}
			>
				{session !== null && <Navigation caller={session} pathname={pathname} waiting={waiting} withSettings />}
			</NavDrawer>
			{paletteOpen && session !== null && <Palette session={session} onClose={() => setPaletteOpen(false)} />}
		</div>
	)
}

// The breakpoint in styles.css below which the rail folds into the page's top bar and its navigation into the drawer.
const NARROW_SCREEN = '(max-width: 860px)'

/** The workspace's id, which the skip link moves focus to. */
const MAIN_ID = 'console-main'

/** How often the rail's count reads the lists again while the console is visible, and the least time between two reads. */
const WAITING_REFRESH_MS = 60_000
const WAITING_MIN_GAP_MS = 15_000

/**
 * How many decisions wait for this viewer (`lib/waiting-decisions.ts`), for the count beside Approvals. Control's lists
 * are read when the console loads, on a navigation at most every 15 seconds, once a minute while the window is visible,
 * and at once after a decision made in this tab (`announceDecision`). IAM's grant requests, whose every read IAM audits,
 * come from the read the overview shares (`lib/grant-requests-read.ts`), asked again no more often than the overview
 * reads Access, or after a grant's decision. A read that fails keeps the last count; with none, the rail shows no count
 * rather than a zero it does not know.
 */
function useWaitingCount(session: ConsoleSession | null, pathname: string): number | null {
	const [count, setCount] = useState<number | null>(null)
	const lastRead = useRef(0)
	const allowed = session !== null && mayOpen(session, 'approvals')
	const viewer = session?.principal?.id ?? null

	const read = useCallback(async () => {
		lastRead.current = Date.now()
		const [approvals, requests, plans, grants] = await Promise.all([
			quietControl.approvals.list().then((list) => list.items, () => null),
			quietControl.approvals.requests.list().then((list) => list.items, () => null),
			quietControl.approvals.plans.list().then((list) => list.items, () => null),
			sharedGrantRequests(viewer, fetch, OVERVIEW_ACCESS_REFRESH_MS, () => quietIamClient(fetch).grantRequests.list({}).then((list) => list.items))
				.then((items) => items, () => null),
		])
		if (approvals === null || requests === null || plans === null) return
		setCount(waitingDecisions({ approvals, requests, plans, grants }, viewer, Date.now() / 1000).total)
	}, [viewer])

	useEffect(() => {
		if (!allowed) return
		if (Date.now() - lastRead.current >= WAITING_MIN_GAP_MS) void read()
	}, [allowed, read, pathname])

	useEffect(() => {
		if (!allowed) return
		return onDecision(() => void read())
	}, [allowed, read])

	useEffect(() => {
		if (!allowed) return
		const timer = window.setInterval(() => {
			if (document.visibilityState === 'visible') void read()
		}, WAITING_REFRESH_MS)
		return () => window.clearInterval(timer)
	}, [allowed, read])

	return allowed ? count : null
}

/**
 * Marks a scrolling box whose content runs on below its foot (`data-more`), so the rail fades there rather than cutting
 * an item in half with nothing to say that more follows.
 */
function useScrollMore(box: RefObject<HTMLElement | null>) {
	useEffect(() => {
		const element = box.current
		if (element === null) return
		const update = () => {
			const more = element.scrollTop + element.clientHeight < element.scrollHeight - 1
			element.toggleAttribute('data-more', more)
		}
		update()
		element.addEventListener('scroll', update, { passive: true })
		const resize = new ResizeObserver(update)
		resize.observe(element)
		// The navigation arrives once the session is read, and a section may come or go with the caller.
		const content = new MutationObserver(update)
		content.observe(element, { childList: true, subtree: true })
		return () => {
			element.removeEventListener('scroll', update)
			resize.disconnect()
			content.disconnect()
		}
	}, [box])
}

function Brand() {
	return (
		<span className="brand-badge">
			<span className="brand-mark" aria-hidden="true">
				<BrandMark size={21} />
			</span>
			<span className="brand-name">fabrika</span>
		</span>
	)
}

/** How long the palette reuses the object lists it read: opening it again a moment later reads nothing. */
const PALETTE_OBJECTS_TTL_MS = 60_000
let paletteObjects: { at: number; commands: Command[] } | null = null

/** The object lists the palette offers, read where the caller may open the page; a read that fails leaves its kind out. */
async function readPaletteObjects(may: (page: NavPage) => boolean, navigate: ReturnType<typeof useNavigate>): Promise<Command[]> {
	const reads: Array<Promise<Command[]>> = [
		may('apps')
			? api.apps.list().then((apps) =>
				apps.items.map((app): Command => ({
					id: `app:${app.id}`,
					group: 'Applications',
					icon: 'app',
					title: app.id,
					detail: app.repoUrl.replace(/^https?:\/\/(www\.)?/, ''),
					keywords: [app.repoUrl],
					run: () => navigate('apps/detail', { params: { id: app.id } }),
				}))
			)
			: Promise.resolve([]),
		may('namespaces')
			? api.namespaces.list().then((namespaces) =>
				namespaces.items.map((namespace): Command => ({
					id: `namespace:${namespace.id}`,
					group: 'Namespaces',
					icon: 'bay',
					title: namespace.id,
					detail: `${namespace.provider} · ${namespace.env}`,
					keywords: [namespace.provider, namespace.env],
					run: () => navigate('namespaces/detail', { params: { id: namespace.id } }),
				}))
			)
			: Promise.resolve([]),
		may('operations')
			? operationsClient.sources().then((sources) =>
				sources.items.map((source): Command => ({
					id: `source:${source.id}`,
					group: 'Error sources',
					icon: 'alert',
					title: source.displayName,
					detail: `${source.appId} · ${source.environment}`,
					keywords: [source.appId, source.environment],
					run: () => navigate('operations/sources/detail', { params: { sourceId: source.id } }),
				}))
			)
			: Promise.resolve([]),
	]
	return (await Promise.all(reads.map((read) => read.catch((): Command[] => [])))).flat()
}

/**
 * The spotlight's commands for this caller: the pages the rail shows them, what they can start, and the installation's
 * applications, namespaces and error sources, read when it opens and kept for a minute. People are searched in IAM as
 * the query is typed, because a directory is longer than the first page a list call returns.
 */
function Palette({ session, onClose }: { session: ConsoleSession; onClose: () => void }) {
	const navigate = useNavigate()
	const cached = paletteObjects !== null && Date.now() - paletteObjects.at < PALETTE_OBJECTS_TTL_MS ? paletteObjects.commands : null
	const [objects, setObjects] = useState<Command[]>(cached ?? [])
	const [loading, setLoading] = useState(cached === null)
	const may = useCallback((page: NavPage) => mayOpen(session, page), [session])

	useEffect(() => {
		if (!loading) return
		let cancelled = false
		void readPaletteObjects(may, navigate).then((commands) => {
			paletteObjects = { at: Date.now(), commands }
			if (cancelled) return
			setObjects(commands)
			setLoading(false)
		})
		return () => {
			cancelled = true
		}
	}, [loading, may, navigate])

	const searchPeople = useCallback(async (query: string): Promise<Command[]> => {
		if (!may('access/users')) return []
		const people = await findPeople(query, 8)
		return (people ?? []).map((person): Command => ({
			id: `user:${person.id}`,
			group: 'People',
			icon: 'users',
			title: person.label,
			...(person.email === null || person.email === person.label ? {} : { detail: person.email }),
			run: () => navigate('access/users/detail', { params: { id: person.id } }),
		}))
	}, [may, navigate])

	const { lead, sections, settings } = visibleNav(session)
	const settingsPages = SETTINGS_PAGES.filter((page) => may(page.to))
		.map((page) => ({ to: page.to, title: page.title, icon: page.icon, description: page.description, section: 'Settings' }))
	const pages: Command[] = [
		...(lead === null ? [] : [{ item: lead, section: '' }]),
		...sections.flatMap((section) => section.items.map((item) => ({ item, section: section.label }))),
		...(settings === null ? [] : [{ item: settings, section: '' }]),
	].map(({ item, section }) => ({ to: item.to, title: item.accessibleLabel ?? item.label, icon: item.icon, description: item.description, section }))
		.concat(settingsPages)
		.map((page) => ({
			id: `page:${page.to}`,
			group: 'Pages',
			icon: page.icon,
			title: page.title,
			// The console's own overview and Settings belong to no section, so they name none.
			...(page.section === '' ? {} : { detail: page.section }),
			keywords: [page.section, page.description],
			run: () => navigate(page.to),
		}))

	const theme = effectiveTheme() === 'dark' ? 'light' : 'dark'
	const signOutUrl = session.signOutUrl
	const action = (command: Omit<Command, 'group'>): Command => ({ ...command, group: 'Actions' })
	const actions: Command[] = [
		...(may('apps')
			? [action({ id: 'new-app', icon: 'plus', title: 'New application', keywords: ['create', 'register'], run: () => navigate('apps/new') })]
			: []),
		...(may('namespaces')
			? [
				action({
					id: 'new-namespace',
					icon: 'plus',
					title: 'Provision a namespace',
					keywords: ['new', 'create'],
					run: () => navigate('namespaces/create'),
				}),
			]
			: []),
		...(may('access/users')
			? [action({ id: 'invite-user', icon: 'plus', title: 'Invite user', keywords: ['new', 'person'], run: () => navigate('access/users/new') })]
			: []),
		...(may('access/credentials')
			? [
				action({
					id: 'new-key',
					icon: 'key',
					title: 'New API key',
					keywords: ['create', 'credential', 'token'],
					run: () => navigate('access/credentials/keys/new'),
				}),
				action({
					id: 'new-link',
					icon: 'link',
					title: 'New share link',
					keywords: ['create', 'credential', 'token'],
					run: () => navigate('access/credentials/links/new'),
				}),
			]
			: []),
		action({
			id: 'builder',
			icon: 'terminal',
			title: 'Your builder connections',
			keywords: ['agent', 'terminal'],
			run: () => navigate('builder/authorize'),
		}),
		action({
			id: 'theme',
			icon: theme === 'dark' ? 'moon' : 'sun',
			title: theme === 'dark' ? 'Dark theme' : 'Light theme',
			keywords: ['theme', 'appearance', 'mode'],
			run: () => pinTheme(theme),
		}),
		...(signOutUrl === null
			? []
			: [
				action({
					id: 'sign-out',
					icon: 'arrow-right',
					title: 'Sign out',
					keywords: ['log out', 'logout'],
					run: () => window.location.assign(signOutUrl),
				}),
			]),
	]

	return <CommandPalette commands={[...pages, ...actions, ...objects]} loading={loading} search={searchPeople} onClose={onClose} />
}

/**
 * Plays a fold as motion: the title glides and scales to its new place and the button follows, and the lines that come
 * back on unfolding fade in. The layout itself switches at once (FLIP), so the measured heights stay exact and the work
 * under the head never moves; only transforms and opacity animate.
 */
function glide(workspace: Element, change: () => void) {
	const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
	const moving = [...workspace.querySelectorAll<HTMLElement>(':scope > .page-head :is(h1, .page-head-row > :not(:first-child))')]
	// A fold in the middle of the last one starts from where things are drawn now, not from that one's start.
	for (const element of moving) for (const animation of element.getAnimations()) animation.cancel()
	const before = moving.map((element) => ({ box: element.getBoundingClientRect(), font: parseFloat(getComputedStyle(element).fontSize) }))
	change()
	if (reduced) return
	const timing = { duration: 220, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
	moving.forEach((element, index) => {
		const from = before[index]
		const to = element.getBoundingClientRect()
		if (from === undefined || to.width === 0) return
		// The title scales by its type size: its box is as wide as its column, which the fold also changes.
		const scale = element.tagName === 'H1' ? from.font / parseFloat(getComputedStyle(element).fontSize) : 1
		element.animate(
			[
				{ transformOrigin: 'left top', transform: `translate(${from.box.left - to.left}px, ${from.box.top - to.top}px) scale(${scale})` },
				{ transformOrigin: 'left top', transform: 'none' },
			],
			timing,
		)
	})
	for (const line of workspace.querySelectorAll(':scope > .page-head :is(.back-link, .hint, .subtitle)')) {
		if (line.getClientRects().length > 0) line.animate([{ opacity: 0 }, { opacity: 1 }], timing)
	}
}

/**
 * Folds the page's sticky head to one line once the page scrolls. The fold must not change the page's height, or a page
 * barely longer than the window would fold, lose its scroll, unfold and fold again: so the folded head keeps the height
 * it gave up as margin below it (`--fold-gap`), measured whenever the head changes, and the work under it never moves. Done on
 * the DOM rather than in state, because the measurement has to happen between the two layouts, before a paint.
 */
function useFoldedHead(pathname: string) {
	useEffect(() => {
		const shell = document.querySelector<HTMLElement>('.app-shell')
		const workspace = document.querySelector('.workspace')
		if (shell === null || workspace === null) return
		let folded = false
		let gap = 0
		// The head can change in place, with no new child of the workspace: the same page showing another app, or a head
		// whose content arrives after the loader. Its own text and children are watched too (not its attributes, which
		// `apply` writes), so its height is measured again.
		let watched: HTMLElement | null = null
		const headChanges = new MutationObserver(() => apply())

		const fold = (next: boolean) => {
			folded = next
			shell.setAttribute('data-folded', String(next))
		}
		// What the head covers at the top of a scrolled page: a table's head sticks right under it, and what is scrolled to
		// stops below both. On the root element, whose scroll padding it is.
		const reserve = (height: number) => document.documentElement.style.setProperty('--page-head-h', `${height}px`)
		// The fold waits until the work has scrolled up by the height the head gives up, so the work meets the folded
		// head's edge exactly as it folds, with no empty band under it.
		const apply = () => {
			// Only the head that opens the page folds: the styles that keep its height (`--fold-gap`) are written for it,
			// and a page that sets a link above its head would lose that height and jump.
			const head = workspace.querySelector<HTMLElement>(':scope > .page-head:first-child')
			if (head !== watched) {
				headChanges.disconnect()
				if (head !== null) headChanges.observe(head, { childList: true, subtree: true, characterData: true })
				watched = head
			}
			if (head === null) {
				// Nothing folds here, so no scroll position may fold it.
				gap = Number.POSITIVE_INFINITY
				reserve(workspace.querySelector<HTMLElement>(':scope > .page-head')?.offsetHeight ?? 0)
				return fold(false)
			}
			shell.setAttribute('data-folded', 'false')
			const open = head.offsetHeight
			shell.setAttribute('data-folded', 'true')
			reserve(head.offsetHeight)
			gap = open - head.offsetHeight
			head.style.setProperty('--fold-gap', `${gap}px`)
			fold(window.scrollY > 0 && window.scrollY >= gap)
		}
		// Folds at the gap and unfolds a little above it, so a scroll resting on the edge does not flicker.
		const onScroll = () => {
			const next = folded ? window.scrollY > Math.max(0, gap - 8) : window.scrollY > 0 && window.scrollY >= gap
			if (next !== folded) glide(workspace, () => fold(next))
		}

		apply()
		// A page renders its head once its loader answers, so a new head is measured afresh.
		const mutations = new MutationObserver(apply)
		mutations.observe(workspace, { childList: true })
		window.addEventListener('scroll', onScroll, { passive: true })
		window.addEventListener('resize', apply)
		return () => {
			mutations.disconnect()
			headChanges.disconnect()
			window.removeEventListener('scroll', onScroll)
			window.removeEventListener('resize', apply)
		}
	}, [pathname])
}

function NavLink({ item, pathname, count = null }: { item: NavItem; pathname: string; count?: number | null }) {
	const active = isActive(item, pathname)
	// Lit for a page it leads to (Settings on Mail) without being that page.
	const leadsHere = active && (item.also ?? []).some((match) => under(match, pathname))
	return (
		<Link
			to={item.to}
			className={`nav-item${active ? ' active' : ''}`}
			aria-label={item.accessibleLabel}
			aria-current={leadsHere ? 'true' : active ? 'page' : undefined}
			title={item.description}
		>
			<Icon name={item.icon} />
			<span className="nav-item-label">{item.label}</span>
			{count !== null && count > 0 && (
				<span className="nav-count">
					<span className="sr-only">,</span>
					{count}
					<span className="sr-only">{count === 1 ? ' waits' : ' wait'} for your decision</span>
				</span>
			)}
		</Link>
	)
}

/** Read once per console load; until it answers, the rail shows nothing rather than a guess. */
function useConsoleSession(): ConsoleSession | null {
	const [session, setSession] = useState<ConsoleSession | null>(null)

	useEffect(() => {
		let cancelled = false
		void consoleSession().then((read) => {
			if (!cancelled) setSession(read)
		})
		return () => {
			cancelled = true
		}
	}, [])

	return session
}

/**
 * The rail's sections. `waiting` is the count beside Approvals; `withSettings` puts Settings last, as the drawer does,
 * where the rail pins it at its foot instead.
 */
function Navigation(
	{ caller, pathname, waiting, withSettings }: { caller: ConsoleCaller; pathname: string; waiting: number | null; withSettings: boolean },
) {
	const { lead, sections, settings } = visibleNav(caller)
	return (
		<nav aria-label="Console navigation">
			{lead !== null && (
				<div className="nav-section">
					<NavLink item={lead} pathname={pathname} />
				</div>
			)}
			{sections.map((section) => (
				<div className="nav-section" key={section.label}>
					<div className="nav-section-label">{section.label}</div>
					{section.items.map((item) => <NavLink key={item.to} item={item} pathname={pathname} count={item.to === 'approvals' ? waiting : null} />)}
				</div>
			))}
			{withSettings && settings !== null && (
				<div className="nav-section">
					<NavLink item={settings} pathname={pathname} />
				</div>
			)}
		</nav>
	)
}

/** The data view lies under Applications' path, but its rule is its own: no global `app.manage`, and no rail page. */
const DATA_VIEW_PATH = /^\/apps\/[^/]+\/(?:data\/[^/]+|environments\/[^/]+\/data)$/

/** An application's own tabs open to a manager of that one application, who cannot list the others. */
const APP_PAGE_PATH = /^\/apps\/(?!new$)([^/]+)(?:\/|$)/

function managesAppAt(caller: ConsoleCaller, pathname: string): boolean {
	const segment = APP_PAGE_PATH.exec(pathname)?.[1]
	const app = segment === undefined ? null : decodedSegment(segment)
	return app !== null && (caller.access === null || holdsAtApp(caller.access, CONTROL_ACTIONS.APP_MANAGE, app))
}

/** A malformed escape in a typed address names no application. */
function decodedSegment(segment: string): string | null {
	try {
		return decodeURIComponent(segment)
	} catch {
		return null
	}
}

export type WorkspaceGate =
	| { readonly kind: 'page' }
	| { readonly kind: 'redirect'; readonly to: NavPage }
	| { readonly kind: 'no-access' }
	| { readonly kind: 'not-available' }

/**
 * What the workspace shows at `pathname`. Hiding is presentation only: each procedure behind a page still decides. The
 * overview needs the whole Delivery plane, so a caller without it starts on the first page they may use, on Data only
 * when no other page opens to them.
 */
export function workspaceGate(caller: ConsoleCaller, pathname: string): WorkspaceGate {
	const { lead, sections, settings } = visibleNav(caller)
	const pages = sections.flatMap((section) => section.items)
	const first = lead ?? pages.find((item) => item.to !== 'data') ?? settings ?? pages[0] ?? null
	const dataView = DATA_VIEW_PATH.test(pathname)
	if (dataView && opensDataView(caller.access)) return { kind: 'page' }
	if (!dataView && managesAppAt(caller, pathname)) return { kind: 'page' }
	if (first === null) return { kind: 'no-access' }
	if (pathname === '/' && lead === null) return { kind: 'redirect', to: first.to }
	const here = PAGES.find((item) => isActive(item, pathname)) ?? null
	if (dataView || (here !== null && !mayOpen(caller, here.to))) return { kind: 'not-available' }
	return { kind: 'page' }
}

/** The page, or why it is not shown (`workspaceGate`). */
function Workspace({ session, pathname }: { session: ConsoleSession; pathname: string }) {
	const navigate = useNavigate()
	const gate = workspaceGate(session, pathname)
	const redirect = gate.kind === 'redirect' ? gate.to : null

	useEffect(() => {
		if (redirect !== null) navigate(redirect)
	}, [redirect, navigate])

	if (gate.kind === 'no-access') return <NoAccess session={session} />
	if (gate.kind === 'redirect') return <div className="loading">Loading console…</div>
	if (gate.kind === 'not-available') return <NotAvailable />
	return (
		<Outlet
			fallback={<div className="loading">Loading console…</div>}
			errorFallback={(error) => <RouteError error={error} />}
		/>
	)
}

export function NoAccess({ session }: { session: ConsoleSession }) {
	return (
		<GateScreen title="You have no access to this console yet" context="Console">
			<p>
				{session.principal === null ? 'You are signed in' : (
					<>
						You are signed in as <strong title={session.principal.id}>{session.principal.label}</strong>
					</>
				)}, but no role in this console is granted to you. Ask an administrator to grant you a role.
			</p>
			{session.signOutUrl !== null && <a href={session.signOutUrl} className="btn">Sign in as someone else</a>}
		</GateScreen>
	)
}

function NotAvailable() {
	return (
		<GateScreen title="This page is not available to you" context="Console">
			<p>None of your roles in this console includes it. Ask an administrator if you need it.</p>
		</GateScreen>
	)
}

/**
 * Everything that belongs to the person rather than to the page: who is signed in, their builder connections, their
 * passkeys, the theme and sign-out. Behind the avatar at the rail's foot, so the workspace holds only the page. The
 * panel is always rendered and hidden while closed, so it costs the page nothing to find its links.
 */
function AccountMenu({ session }: { session: ConsoleSession | null }) {
	const [open, setOpen] = useState(false)
	const root = useRef<HTMLDivElement>(null)

	useEffect(() => {
		if (!open) return
		function onPointer(event: PointerEvent) {
			if (event.target instanceof Node && root.current !== null && !root.current.contains(event.target)) setOpen(false)
		}
		function onKey(event: KeyboardEvent) {
			if (event.key === 'Escape') setOpen(false)
		}
		document.addEventListener('pointerdown', onPointer)
		document.addEventListener('keydown', onKey)
		return () => {
			document.removeEventListener('pointerdown', onPointer)
			document.removeEventListener('keydown', onKey)
		}
	}, [open])

	const principal = session?.principal ?? null
	return (
		<div className="account" ref={root}>
			<button
				type="button"
				className="account-trigger"
				aria-expanded={open}
				aria-controls="account-panel"
				onClick={() => setOpen((value) => !value)}
			>
				{principal === null ? <Icon name="users" /> : <span className="avatar" aria-hidden="true">{initials(principal.label)}</span>}
				<span className="account-name">{principal?.label ?? 'Account'}</span>
				<span className="sr-only">: account and settings</span>
				<Icon name="chevron-down" size={13} />
			</button>
			<div id="account-panel" className="account-panel" hidden={!open}>
				{session !== null && <SignedIn session={session} />}
				<Link to="builder/authorize" className="account-item" onClick={() => setOpen(false)}>
					<Icon name="terminal" />
					Your builder connections
				</Link>
				<PasskeysItem session={session} onOpen={() => setOpen(false)} />
				<Link to="account/github" className="account-item" onClick={() => setOpen(false)}>
					<Icon name="link" />
					GitHub account
				</Link>
				{session !== null && <SecondFactor session={session} />}
				<ThemeToggle />
				{session !== null && <SignOut session={session} />}
				{/* Which release this installation runs: what a bug report or an upgrade needs first. */}
				<p className="account-version">fabrika {fabrikaVersion}</p>
			</div>
		</div>
	)
}

/** The person's passkeys, on IAM's account page; without IAM's origin, the console's own page, which says so. */
export function PasskeysItem({ session, onOpen }: { session: ConsoleSession | null; onOpen: () => void }) {
	const url = session?.passkeysUrl ?? null
	if (url === null) {
		return (
			<Link to="account/passkeys" className="account-item" onClick={onOpen}>
				<Icon name="lock" />
				Passkeys
			</Link>
		)
	}
	return (
		<a href={url} className="account-item">
			<Icon name="lock" />
			Passkeys
		</a>
	)
}

/** An administrator's way to IAM's page that enrols an authenticator app, or shows the one enrolled. */
export function SecondFactor({ session }: { session: ConsoleSession }) {
	if (session.secondFactorUrl === null) return null
	return (
		<a href={session.secondFactorUrl} className="account-item">
			<Icon name="key" />
			Two-step sign-in
		</a>
	)
}

/** The account panel's last item: IAM's sign-out confirmation, when the installation publishes IAM's origin. */
export function SignOut({ session }: { session: ConsoleSession }) {
	if (session.signOutUrl === null) return null
	return (
		<a href={session.signOutUrl} className="account-item account-signout">
			<Icon name="arrow-right" />
			Sign out
		</a>
	)
}

/** Who is signed in, at the head of the account panel; sign-out itself is the panel's last item. */
export function SignedIn({ session }: { session: ConsoleSession }) {
	if (session.principal === null) return null
	return (
		<span className="signed-in" title={`Signed in as ${session.principal.label} (${session.principal.id})`}>
			<span className="avatar" aria-hidden="true">{initials(session.principal.label)}</span>
			<span className="signed-in-name">{session.principal.label}</span>
		</span>
	)
}

/** Two letters for the avatar: the first of two words, or the first two of one (`admin@local.test` reads `AD`). */
export function initials(label: string): string {
	const words = label.split('@')[0]?.split(/[\s._-]+/).filter((word) => word !== '') ?? []
	const first = words[0] ?? '?'
	const second = words[1]
	return (second === undefined ? first.slice(0, 2) : `${first[0] ?? ''}${second[0] ?? ''}`).toUpperCase()
}

/** Pins light or dark for this browser; with nothing pinned the console follows the OS. */
function ThemeToggle() {
	const [theme, setTheme] = useState<Theme>('light')

	// Read after mount: `effectiveTheme()` touches localStorage and matchMedia. The palette can switch it too.
	useEffect(() => {
		const read = () => setTheme(effectiveTheme())
		read()
		window.addEventListener(THEME_CHANGE_EVENT, read)
		return () => window.removeEventListener(THEME_CHANGE_EVENT, read)
	}, [])

	function flip() {
		const next: Theme = theme === 'dark' ? 'light' : 'dark'
		pinTheme(next)
		setTheme(next)
	}

	return (
		<button type="button" className="account-item" onClick={flip} aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}>
			<Icon name={theme === 'dark' ? 'sun' : 'moon'} />
			{theme === 'dark' ? 'Light theme' : 'Dark theme'}
		</button>
	)
}
