// What an application themes through props and tokens instead of the kit's class names: the shell's top bar and its
// filled navigation, boxed tabs, a pill without its dot, a table's column widths and wrapping cells, and the tokens
// the stylesheet reads for the table head, the field label and the main region.

import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { AppShell } from '../AppShell'
import { type Column, DataTable } from '../DataTable'
import { StatusPill } from '../StatusPill'
import { Tabs } from '../Tabs'
import { mount, type Mounted, query, queryAll } from './dom'

let mounted: Mounted | undefined
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})

const nav = [{ label: 'Queue', href: '/queue', active: true, count: 12 }]

describe('AppShell', () => {
	// The narrow screen always shows the top bar: it holds the menu button. A wide one shows it only when asked.
	test('the top bar is narrow-only without a user or actions, or with topBar={false}; shown with a user', async () => {
		const narrowOnly = () => query(mounted?.container ?? document, 'header', HTMLElement).classList.contains('fui-shell__topbar--narrow-only')
		mounted = await mount(
			<AppShell brand="Intake" nav={nav}>
				<p>Body</p>
			</AppShell>,
		)
		expect(narrowOnly()).toBe(true)
		await mounted.render(
			<AppShell brand="Intake" nav={nav} user="Ada" topBar={false}>
				<p>Body</p>
			</AppShell>,
		)
		expect(narrowOnly()).toBe(true)
		await mounted.render(
			<AppShell brand="Intake" nav={nav} user="Ada">
				<p>Body</p>
			</AppShell>,
		)
		expect(narrowOnly()).toBe(false)
		expect(mounted.container.querySelector('header')?.textContent).toContain('Ada')
	})

	test("navStyle='filled' marks the shell for a filled current item and its inverted badge", async () => {
		mounted = await mount(
			<AppShell brand="Intake" nav={nav} navStyle="filled">
				<p>Body</p>
			</AppShell>,
		)
		expect(query(mounted.container, '.fui-shell', HTMLElement).classList.contains('fui-shell--nav-filled')).toBe(true)
	})
})

describe('Tabs, StatusPill and DataTable variants', () => {
	test("boxed tabs keep the tab list's roles and its counts", async () => {
		mounted = await mount(<Tabs label="Views" variant="boxed" items={[{ key: 'all', label: 'All', count: 3 }]} active="all" onChange={() => {}} />)
		const list = query(mounted.container, '[role="tablist"]', HTMLElement)
		expect(list.classList.contains('fui-tabs--boxed')).toBe(true)
		expect(queryAll(list, '[role="tab"]', HTMLButtonElement)[0]?.textContent).toBe('All3')
	})

	test('a pill without its dot', async () => {
		mounted = await mount(<StatusPill dot={false}>New</StatusPill>)
		expect(mounted.container.querySelector('.fui-pill__dot')).toBeNull()
		expect(mounted.container.textContent).toBe('New')
	})

	test('a column takes a width from the scale and a cell that wraps, on its head and on its cells', async () => {
		const columns: readonly Column<{ readonly id: string; readonly note: string }>[] = [
			{ key: 'note', header: 'Note', cell: (row) => row.note, width: 'lg', wrap: true },
			{ key: 'id', header: 'Id', cell: (row) => row.id },
		]
		mounted = await mount(<DataTable columns={columns} rows={[{ id: 'r1', note: 'A long note' }]} rowKey={(row) => row.id} />)
		const heads = queryAll(mounted.container, 'th', HTMLElement)
		const cells = queryAll(mounted.container, 'td', HTMLElement)
		for (const element of [heads[0], cells[0]]) {
			expect(element?.classList.contains('fui-table__cell--width-lg')).toBe(true)
			expect(element?.classList.contains('fui-table__cell--wrap')).toBe(true)
		}
		expect(cells[1]?.className).toBe('fui-table__cell')
	})
})

describe('the stylesheet', () => {
	const theme = readFileSync(new URL('../theme.css', import.meta.url), 'utf8')
	const components = readFileSync(new URL('../components.css', import.meta.url), 'utf8')

	test.each([
		['--fui-table-head-transform', 'text-transform: var(--fui-table-head-transform)'],
		['--fui-table-head-tracking', 'letter-spacing: var(--fui-table-head-tracking)'],
		['--fui-label-color', 'color: var(--fui-label-color)'],
		['--fui-label-weight', 'font-weight: var(--fui-label-weight)'],
		['--fui-main-padding', 'padding: var(--fui-main-padding)'],
		['--fui-column-width-lg', 'width: var(--fui-column-width-lg)'],
	])('%s is a token the components read', (token, rule) => {
		expect(theme).toContain(`${token}:`)
		expect(components).toContain(rule)
	})

	// An application's override of a kit class must not need `.fui-app` in front: the bare-element resets weigh no more
	// than the element, and no component rule leans on the prefix.
	test('the element resets sit in :where(.fui-app), and no component rule is prefixed with .fui-app', () => {
		expect(components).toMatch(/:where\(\.fui-app\) figure \{\s*margin: 0;/)
		expect(components).toMatch(/:where\(\.fui-app\) a \{\s*color: var\(--fui-accent\);/)
		expect(components).toMatch(/:where\(\.fui-app\) a:hover \{/)
		const selectors = (components.match(/^\t*\.fui-app\b.*$/gm) ?? []).map((line) => line.trim().replace(/\s*[,{]$/, ''))
		const allowed = ['.fui-app', '.fui-app *', '.fui-app *::before', '.fui-app *::after', '.fui-app :focus-visible']
		expect(selectors.filter((selector) => !allowed.includes(selector))).toEqual([])
	})

	// happy-dom runs no layout, so the narrow shell is checked on the stylesheet: the sidebar leaves the grid (its row
	// once took half a short page), the top bar holds the menu, and the drawer slides only without reduced motion.
	test('a narrow screen hides the sidebar for the drawer; reduced motion stops the drawer sliding', () => {
		const block = (media: string): string => {
			const start = components.indexOf(`@media ${media} {`)
			const end = components.indexOf('\n}\n', start)
			return start === -1 ? '' : components.slice(start, end)
		}
		const narrow = block('(max-width: 768px)')
		expect(narrow).toMatch(/\.fui-shell__sidebar \{\s*display: none;/)
		expect(narrow).toMatch(/\.fui-shell__menu,\s*\.fui-shell__topbar--narrow-only \{\s*display: flex;/)
		expect(narrow).not.toContain('.fui-shell__nav-list')
		// The menu, the brand, actions and the user share one bar: it wraps instead of widening the page.
		expect(narrow).toMatch(/\.fui-shell__topbar \{[^}]*flex-wrap: wrap;/)
		expect(components).toMatch(/(?:^|\n)\.fui-shell__menu,\s*\.fui-shell__topbar--narrow-only \{\s*display: none;/)
		expect(components).toContain('animation: fui-drawer-in var(--fui-drawer-duration)')
		expect(block('(prefers-reduced-motion: reduce)')).toMatch(/\.fui-dialog--left,\s*\.fui-dialog-overlay--left \{\s*animation: none;/)
		expect(theme).toContain('--fui-drawer-width:')
		expect(theme).toContain('--fui-drawer-duration:')
	})

	// `overflow-wrap: anywhere` lowers a cell's min-content width to one letter: without a floor, an auto-layout table
	// squeezed a wrapped column to a letter per line beside columns that keep their text on one line.
	test('a wrapped column keeps a floor: md, lg when it grows, else its own width; an unwrapped column gets none', () => {
		const rule = (selector: string): string => components.match(new RegExp(`(?:^|\\n)${selector} \\{([^}]*)\\}`))?.[1] ?? ''
		expect(rule('\\.fui-table__cell--wrap')).toContain('min-width: var(--fui-column-width-md)')
		expect(rule('\\.fui-table__cell--wrap\\.fui-table__cell--grow')).toContain('min-width: var(--fui-column-width-lg)')
		for (const size of ['xs', 'sm', 'md', 'lg', 'xl']) {
			expect(rule(`\\.fui-table__cell--wrap\\.fui-table__cell--width-${size}`)).toContain(`min-width: var(--fui-column-width-${size})`)
			const width = rule(`\\.fui-table__cell--width-${size}`)
			expect(width).toContain(`width: var(--fui-column-width-${size})`)
			expect(width).not.toContain('min-width')
		}
	})
})
