import { afterEach, describe, expect, test } from 'bun:test'
import { act, useState } from 'react'
import { AppShell } from '../AppShell'
import { Button, ButtonLink } from '../Button'
import { FieldList } from '../FieldList'
import { Checkbox } from '../inputs'
import { EmptyState } from '../states'
import { ToastProvider, useToast } from '../Toast'
import { byText, click, key, mount, type Mounted, query, queryAll } from './dom'

let mounted: Mounted | undefined
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})

describe('Button', () => {
	test('defaults to type button and the secondary variant', async () => {
		mounted = await mount(<Button>Save</Button>)
		const button = query(mounted.container, 'button', HTMLButtonElement)
		expect(button.type).toBe('button')
		expect(button.className).toContain('fui-button--secondary')
		expect(button.hasAttribute('aria-busy')).toBe(false)
	})

	test('loading disables it, marks it busy, shows a spinner and keeps the label', async () => {
		let clicks = 0
		mounted = await mount(
			<Button variant="primary" loading onClick={() => clicks++}>
				Save
			</Button>,
		)
		const button = query(mounted.container, 'button', HTMLButtonElement)
		expect(button.disabled).toBe(true)
		expect(button.getAttribute('aria-busy')).toBe('true')
		expect(button.querySelector('.fui-spinner')).not.toBeNull()
		expect(button.textContent).toBe('Save')
		await click(button)
		expect(clicks).toBe(0)
	})

	test('ButtonLink is an anchor styled as a button', async () => {
		mounted = await mount(<ButtonLink href="/deals/new" variant="primary" size="sm">New deal</ButtonLink>)
		const link = query(mounted.container, 'a', HTMLAnchorElement)
		expect(link.getAttribute('href')).toBe('/deals/new')
		expect(link.className).toBe('fui-button fui-button--primary fui-button--sm')
	})
})

describe('Checkbox', () => {
	test('sets the DOM indeterminate property and reports the new checked state', async () => {
		const changes: boolean[] = []
		function Harness() {
			const [mixed, setMixed] = useState(true)
			return (
				<>
					<Checkbox label="All" checked={false} indeterminate={mixed} onChange={(checked) => changes.push(checked)} />
					<button type="button" onClick={() => setMixed(false)}>
						Settle
					</button>
				</>
			)
		}
		mounted = await mount(<Harness />)
		const input = query(mounted.container, 'input', HTMLInputElement)
		expect(input.indeterminate).toBe(true)
		await click(input)
		expect(changes).toEqual([true])
		await click(byText(mounted.container, 'button', 'Settle', HTMLButtonElement))
		expect(input.indeterminate).toBe(false)
	})
})

describe('ToastProvider', () => {
	test('useToast outside the provider throws a clear error', async () => {
		function Orphan() {
			useToast()
			return null
		}
		const original = console.error
		console.error = () => {}
		try {
			await expect(mount(<Orphan />)).rejects.toThrow('inside a <ToastProvider>')
		} finally {
			console.error = original
		}
	})

	test('show adds a toast to the polite live region, dismiss removes it, and the timeout removes it', async () => {
		function Trigger() {
			const toast = useToast()
			return (
				<>
					<button type="button" onClick={() => toast.show({ tone: 'success', message: 'Saved', timeoutMs: 0 })}>
						Sticky
					</button>
					<button type="button" onClick={() => toast.show({ message: 'Brief', timeoutMs: 20 })}>
						Brief
					</button>
				</>
			)
		}
		mounted = await mount(
			<ToastProvider>
				<Trigger />
			</ToastProvider>,
		)
		const region = query(mounted.container, '.fui-toast-region', HTMLElement)
		expect(region.getAttribute('role')).toBe('status')
		expect(region.getAttribute('aria-live')).toBe('polite')

		await click(byText(mounted.container, 'button', 'Sticky', HTMLButtonElement))
		await click(byText(mounted.container, 'button', 'Brief', HTMLButtonElement))
		expect(queryAll(region, '.fui-toast', HTMLElement).map((toast) => toast.textContent)).toEqual(['Saved×', 'Brief×'])
		expect(region.querySelector('.fui-toast--success')?.textContent).toBe('Saved×')

		await act(async () => {
			await Bun.sleep(40)
		})
		expect(queryAll(region, '.fui-toast', HTMLElement).map((toast) => toast.textContent)).toEqual(['Saved×'])

		await click(query(region, 'button[aria-label="Dismiss"]', HTMLButtonElement))
		expect(queryAll(region, '.fui-toast', HTMLElement)).toHaveLength(0)
	})
})

describe('AppShell', () => {
	test('landmarks, the active item marked as the current page, and counts', async () => {
		mounted = await mount(
			<AppShell
				brand="CRM"
				nav={[{ label: 'Deals', href: '/deals', active: true, count: 3 }, { label: 'Contacts', href: '/contacts' }]}
				user="Jana"
			>
				<p>Body</p>
			</AppShell>,
		)
		const root = mounted.container
		expect(root.querySelector('nav')?.getAttribute('aria-label')).toBe('Main')
		expect(root.querySelector('header')?.textContent).toContain('Jana')
		expect(root.querySelector('main')?.textContent).toBe('Body')
		const links = queryAll(root, 'nav a', HTMLAnchorElement)
		expect(links.map((link) => link.getAttribute('aria-current'))).toEqual(['page', null])
		expect(links[0]?.querySelector('.fui-count-badge')?.textContent).toBe('3')
	})

	test('a group labels its list; an icon is decorative and the label stays the name', async () => {
		const icon = <svg data-testid="icon" />
		mounted = await mount(
			<AppShell
				brand="CRM"
				nav={[
					{ label: 'Pipeline', href: '/', icon },
					{ label: 'Sales', items: [{ label: 'Deals', href: '/deals', active: true, icon }, { label: 'Companies', href: '/companies' }] },
				]}
			>
				<p>Body</p>
			</AppShell>,
		)
		const sidebar = query(mounted.container, '.fui-shell__sidebar nav', HTMLElement)
		const group = query(sidebar, '.fui-shell__nav-group', HTMLLIElement)
		const list = query(group, 'ul', HTMLUListElement)
		expect(document.getElementById(list.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('Sales')
		expect(queryAll(list, 'a', HTMLAnchorElement).map((link) => link.textContent)).toEqual(['Deals', 'Companies'])
		const links = queryAll(sidebar, 'a', HTMLAnchorElement)
		expect(links.map((link) => link.getAttribute('aria-current'))).toEqual([null, 'page', null])
		for (const link of [links[0], links[1]]) {
			const wrapper = query(link ?? document, '.fui-shell__nav-icon', HTMLElement)
			expect(wrapper.getAttribute('aria-hidden')).toBe('true')
			expect(wrapper.querySelector('[data-testid="icon"]')).not.toBeNull()
		}
		expect(links[2]?.querySelector('.fui-shell__nav-icon')).toBeNull()
	})

	test('the drawer repeats the groups with ids of its own', async () => {
		mounted = await mount(
			<AppShell brand="CRM" nav={[{ label: 'Sales', items: [{ label: 'Deals', href: '#deals' }] }]}>
				<p>Body</p>
			</AppShell>,
		)
		await click(query(document.body, '.fui-shell__menu-button', HTMLButtonElement))
		const labels = queryAll(document.body, '.fui-shell__nav-group-label', HTMLElement)
		expect(labels.map((label) => label.textContent)).toEqual(['Sales', 'Sales'])
		expect(new Set(labels.map((label) => label.id)).size).toBe(2)
		const drawerList = query(document.body, '[role="dialog"] .fui-shell__nav-group ul', HTMLUListElement)
		expect(drawerList.getAttribute('aria-labelledby')).toBe(labels[1]?.id ?? '')
	})
})

describe('EmptyState', () => {
	test('an icon sits above the title, hidden from assistive technology', async () => {
		mounted = await mount(<EmptyState icon={<svg data-testid="icon" />} title="No deals" text="Create the first one." />)
		const icon = query(mounted.container, '.fui-state__icon', HTMLElement)
		expect(icon.getAttribute('aria-hidden')).toBe('true')
		expect(icon.nextElementSibling?.textContent).toBe('No deals')
		await mounted.render(<EmptyState title="No deals" />)
		expect(mounted.container.querySelector('.fui-state__icon')).toBeNull()
		await mounted.render(<EmptyState icon={null} title="No deals" />)
		expect(mounted.container.querySelector('.fui-state__icon')).toBeNull()
		await mounted.render(<EmptyState icon={false} title="No deals" />)
		expect(mounted.container.querySelector('.fui-state__icon')).toBeNull()
	})
})

describe('AppShell navigation drawer', () => {
	const nav = [{ label: 'Deals', href: '#deals', active: true, count: 3 }, { label: 'Contacts', href: '#contacts' }]
	const drawer = () => document.querySelector('[role="dialog"]')
	const menuButton = () => query(document.body, '.fui-shell__menu-button', HTMLButtonElement)
	const locked = () => document.documentElement.classList.contains('fui-scroll-locked')

	async function openDrawer(): Promise<HTMLButtonElement> {
		mounted = await mount(
			<AppShell brand="CRM" nav={nav}>
				<p>Body</p>
			</AppShell>,
		)
		const button = menuButton()
		button.focus()
		await click(button)
		return button
	}

	test('the menu button controls a closed drawer until pressed', async () => {
		mounted = await mount(
			<AppShell brand="CRM" nav={nav} menuLabel="Navigation">
				<p>Body</p>
			</AppShell>,
		)
		const button = menuButton()
		expect(button.getAttribute('aria-label')).toBe('Navigation')
		expect(button.getAttribute('aria-expanded')).toBe('false')
		expect(button.getAttribute('aria-controls')).not.toBe('')
		expect(drawer()).toBeNull()
		expect(locked()).toBe(false)
	})

	test('opening it shows a labelled modal with the full navigation, focus inside and the page locked', async () => {
		const button = await openDrawer()
		const panel = drawer()
		if (!(panel instanceof HTMLElement)) throw new Error('the drawer did not open')
		expect(button.getAttribute('aria-expanded')).toBe('true')
		expect(panel.id).toBe(button.getAttribute('aria-controls') ?? '')
		expect(panel.getAttribute('aria-modal')).toBe('true')
		expect(document.getElementById(panel.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('CRM')
		expect(panel.querySelector('nav')?.getAttribute('aria-label')).toBe('Main')
		const links = queryAll(panel, 'a', HTMLAnchorElement)
		expect(links.map((link) => [link.textContent, link.getAttribute('aria-current')])).toEqual([['Deals3', 'page'], ['Contacts', null]])
		expect(document.activeElement?.getAttribute('aria-label')).toBe('Close menu')
		expect(locked()).toBe(true)
	})

	test('Tab stays inside the drawer', async () => {
		await openDrawer()
		const panel = drawer()
		if (!(panel instanceof HTMLElement)) throw new Error('the drawer did not open')
		const last = byText(panel, 'a', 'Contacts', HTMLAnchorElement)
		last.focus()
		await key(last, 'Tab')
		expect(document.activeElement?.getAttribute('aria-label')).toBe('Close menu')
	})

	test('Escape, the backdrop and choosing an item each close it, give focus back to the button and unlock the page', async () => {
		const button = await openDrawer()
		await key(document.activeElement ?? document.body, 'Escape')
		expect(drawer()).toBeNull()
		expect(document.activeElement).toBe(button)
		expect(button.getAttribute('aria-expanded')).toBe('false')
		expect(locked()).toBe(false)

		await click(button)
		const overlay = drawer()?.parentElement
		if (!overlay) throw new Error('the drawer did not open')
		await click(overlay)
		expect(drawer()).toBeNull()
		expect(document.activeElement).toBe(button)

		await click(button)
		const panel = drawer()
		if (!(panel instanceof HTMLElement)) throw new Error('the drawer did not open')
		await click(byText(panel, 'a', 'Contacts', HTMLAnchorElement))
		expect(drawer()).toBeNull()
		expect(document.activeElement).toBe(button)
		expect(locked()).toBe(false)
	})

	test('a brand that links to the start page closes it too; a link opened in a new tab, by a modifier or its target, keeps it open', async () => {
		mounted = await mount(
			<AppShell brand={<a href="#start">CRM</a>} nav={nav}>
				<p>Body</p>
			</AppShell>,
		)
		await click(menuButton())
		const panel = drawer()
		if (!(panel instanceof HTMLElement)) throw new Error('the drawer did not open')
		await click(byText(panel, 'a', 'Contacts', HTMLAnchorElement), { ctrlKey: true })
		expect(drawer()).not.toBeNull()
		const contacts = byText(panel, 'a', 'Contacts', HTMLAnchorElement)
		contacts.target = '_blank'
		await click(contacts)
		expect(drawer()).not.toBeNull()
		await click(byText(panel, 'a', 'CRM', HTMLAnchorElement))
		expect(drawer()).toBeNull()
	})

	test('it closes when the screen widens past the breakpoint', async () => {
		// happy-dom fires no media query change on a resize, so the query is a stand-in the test flips.
		class NarrowQuery extends EventTarget {
			matches = true
			readonly media = '(max-width: 768px)'
			onchange = null
			addListener() {}
			removeListener() {}
		}
		const query = new NarrowQuery()
		const asked: string[] = []
		const matchMedia = window.matchMedia
		window.matchMedia = (media) => {
			asked.push(media)
			return query
		}
		try {
			await openDrawer()
			expect(drawer()).not.toBeNull()
			// The breakpoint in components.css.
			expect(asked).toEqual(['(max-width: 768px)'])
			query.matches = false
			await act(async () => {
				query.dispatchEvent(new Event('change'))
			})
			expect(drawer()).toBeNull()
			expect(locked()).toBe(false)
		} finally {
			window.matchMedia = matchMedia
		}
	})
})

describe('FieldList', () => {
	test('a blank value shows a muted dash, zero does not', async () => {
		mounted = await mount(
			<FieldList
				items={[{ label: 'Owner', value: null }, { label: 'Note', value: '' }, { label: 'Missing', value: undefined }, { label: 'Count', value: 0 }]}
			/>,
		)
		expect(queryAll(mounted.container, 'dd', HTMLElement).map((dd) => dd.textContent)).toEqual(['—', '—', '—', '0'])
	})
})
