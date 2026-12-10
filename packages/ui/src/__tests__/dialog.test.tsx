import { afterEach, describe, expect, test } from 'bun:test'
import { act, useState } from 'react'
import { ConfirmDialog, Dialog } from '../Dialog'
import { byText, click, key, mount, type Mounted } from './dom'

let mounted: Mounted | undefined
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})

function Harness({ onClose }: { onClose?: () => void }) {
	const [open, setOpen] = useState(false)
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				Open
			</button>
			<Dialog
				open={open}
				title="Rename deal"
				description="The new name shows everywhere."
				onClose={() => {
					onClose?.()
					setOpen(false)
				}}
				actions={<button type="button">Save</button>}
			>
				<input aria-label="Name" />
			</Dialog>
		</>
	)
}

const dialog = () => document.querySelector('[role="dialog"]')

async function openHarness(onClose?: () => void): Promise<HTMLButtonElement> {
	mounted = await mount(<Harness onClose={onClose} />)
	const opener = byText(mounted.container, 'button', 'Open', HTMLButtonElement)
	opener.focus()
	await click(opener)
	return opener
}

describe('Dialog', () => {
	test('a closed dialog renders nothing', async () => {
		mounted = await mount(<Dialog open={false} title="Hidden" onClose={() => {}} />)
		expect(mounted.container.innerHTML).toBe('')
	})

	test('it is a labelled, described modal dialog', async () => {
		await openHarness()
		const element = dialog()
		expect(element?.getAttribute('aria-modal')).toBe('true')
		expect(document.getElementById(element?.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('Rename deal')
		expect(document.getElementById(element?.getAttribute('aria-describedby') ?? '')?.textContent).toBe('The new name shows everywhere.')
	})

	test('focus moves to the first focusable element inside on open', async () => {
		await openHarness()
		expect(document.activeElement?.getAttribute('aria-label')).toBe('Close')
		expect(dialog()?.contains(document.activeElement)).toBe(true)
	})

	test('focus moves to the dialog itself when nothing inside is focusable', async () => {
		mounted = await mount(<Dialog open title="Note" onClose={() => {}} closeLabel="Dismiss" />)
		const close = document.querySelector('[aria-label="Dismiss"]')
		expect(document.activeElement).toBe(close)
	})

	test('Tab from the last element wraps to the first, and Shift+Tab back', async () => {
		await openHarness()
		const element = dialog()
		if (!element) throw new Error('dialog did not open')
		const save = byText(element, 'button', 'Save', HTMLButtonElement)
		const close = byText(element, 'button', '×', HTMLButtonElement)
		save.focus()
		await key(save, 'Tab')
		expect(document.activeElement).toBe(close)
		await key(close, 'Tab', { shiftKey: true })
		expect(document.activeElement).toBe(save)
	})

	test('Escape calls onClose and focus returns to the opener', async () => {
		let closes = 0
		const opener = await openHarness(() => closes++)
		await key(document.activeElement ?? document.body, 'Escape')
		expect(closes).toBe(1)
		expect(dialog()).toBeNull()
		expect(document.activeElement).toBe(opener)
	})

	test('a click on the overlay closes, a click inside does not', async () => {
		let closes = 0
		await openHarness(() => closes++)
		const element = dialog()
		if (!element?.parentElement) throw new Error('dialog did not open')
		await click(element)
		expect(closes).toBe(0)
		await click(element.parentElement)
		expect(closes).toBe(1)
	})
})

describe('Dialog scroll lock and side placement', () => {
	const locked = () => document.documentElement.classList.contains('fui-scroll-locked')

	test('an open dialog locks the page; a nested one closing keeps it locked until the last closes', async () => {
		mounted = await mount(
			<>
				<Dialog open title="Outer" onClose={() => {}} />
				<Dialog open title="Inner" onClose={() => {}} />
			</>,
		)
		expect(locked()).toBe(true)
		await mounted.render(<Dialog open title="Outer" onClose={() => {}} />)
		expect(locked()).toBe(true)
		await mounted.render(<Dialog open={false} title="Outer" onClose={() => {}} />)
		expect(locked()).toBe(false)
	})

	// A scrollbar that takes room (the window is wider than the root's client box) keeps it while the page is locked.
	test('the lock keeps the room of a scrollbar that takes width, and adds none for an overlay one', async () => {
		const root = document.documentElement
		const gutter = () => root.classList.contains('fui-scroll-locked--gutter')
		Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => window.innerWidth })
		try {
			mounted = await mount(<Dialog open title="Overlay scrollbar" onClose={() => {}} />)
			expect(gutter()).toBe(false)
			await mounted.render(<Dialog open={false} title="Overlay scrollbar" onClose={() => {}} />)
			Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => window.innerWidth - 15 })
			await mounted.render(<Dialog open title="Classic scrollbar" onClose={() => {}} />)
			expect(gutter()).toBe(true)
			await mounted.render(<Dialog open={false} title="Classic scrollbar" onClose={() => {}} />)
			expect(gutter()).toBe(false)
		} finally {
			Reflect.deleteProperty(root, 'clientWidth')
		}
	})

	async function swipe(element: Element, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
		await act(async () => {
			element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: from.x, clientY: from.y }))
			element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: to.x, clientY: to.y }))
		})
	}

	test('a left panel closes on a swipe to the left, not on a short, vertical or rightward one', async () => {
		let closes = 0
		mounted = await mount(<Dialog open placement="left" title="Menu" onClose={() => closes++} />)
		const element = dialog()
		if (!element) throw new Error('dialog did not open')
		expect(element.classList.contains('fui-dialog--left')).toBe(true)
		expect(element.parentElement?.classList.contains('fui-dialog-overlay--left')).toBe(true)
		await swipe(element, { x: 200, y: 300 }, { x: 170, y: 300 })
		await swipe(element, { x: 200, y: 300 }, { x: 140, y: 420 })
		await swipe(element, { x: 100, y: 300 }, { x: 260, y: 300 })
		expect(closes).toBe(0)
		await swipe(element, { x: 200, y: 300 }, { x: 60, y: 320 })
		expect(closes).toBe(1)
	})

	test('a centred dialog ignores a swipe', async () => {
		let closes = 0
		mounted = await mount(<Dialog open title="Rename" onClose={() => closes++} />)
		const element = dialog()
		if (!element) throw new Error('dialog did not open')
		await swipe(element, { x: 300, y: 300 }, { x: 20, y: 300 })
		expect(closes).toBe(0)
	})
})

describe('ConfirmDialog', () => {
	test('pending disables cancel and ignores Escape; confirm calls onConfirm', async () => {
		const calls: string[] = []
		const props = {
			open: true,
			title: 'Delete deal?',
			message: 'This cannot be undone.',
			confirmLabel: 'Delete',
			tone: 'danger' as const,
			onConfirm: () => calls.push('confirm'),
			onCancel: () => calls.push('cancel'),
		}
		mounted = await mount(<ConfirmDialog {...props} pending />)
		await key(document.activeElement ?? document.body, 'Escape')
		expect(calls).toEqual([])
		expect(byText(document.body, 'button', 'Cancel', HTMLButtonElement).disabled).toBe(true)
		expect(byText(document.body, 'button', 'Delete', HTMLButtonElement).getAttribute('aria-busy')).toBe('true')

		await mounted.render(<ConfirmDialog {...props} />)
		await click(byText(document.body, 'button', 'Delete', HTMLButtonElement))
		await click(byText(document.body, 'button', 'Cancel', HTMLButtonElement))
		expect(calls).toEqual(['confirm', 'cancel'])
	})
})
