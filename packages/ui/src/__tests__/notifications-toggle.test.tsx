// The notifications control (ADR-0088 §10) over a stub of `@fabrika/app/client`'s push functions: it asks for nothing on
// load, shows "on" only for the caller's own subscription, turns notifications on and off on a click, and says why it
// cannot where a browser cannot notify.

import { afterEach, describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { NotificationsToggle, type PushClient, type PushState } from '../NotificationsToggle'
import { click, mount, type Mounted, query } from './dom'

let mounted: Mounted | undefined
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})

const words = { name: 'Notes', notice: 'Open to see what is new', more: '{count} more' }

/** A client that starts in `state` and records every call. */
function stub(state: PushState, key: string | null = 'B-key') {
	const calls: string[] = []
	let current = state
	const client: PushClient = {
		pushKeyOf: async (prefix) => {
			calls.push(`key ${prefix}`)
			return key
		},
		pushState: async () => current,
		enablePush: async (given, kept) => {
			calls.push(`enable ${given} ${kept.name}`)
			current = 'on'
			return current
		},
		disablePush: async () => {
			calls.push('disable')
			current = 'off'
			return current
		},
		refreshPush: async (given) => {
			calls.push(`refresh ${given}`)
		},
	}
	return { client, calls }
}

/** Mounts `node` and lets its effect's promises settle. */
async function shown(node: ReactNode): Promise<Mounted> {
	const view = await mount(node)
	for (let pass = 0; pass < 3; pass++) await view.render(node)
	return view
}

const button = (view: Mounted) => query(view.container, 'button', HTMLButtonElement)

describe('NotificationsToggle', () => {
	test('on load it refreshes the subscription and asks for no permission; a click turns notifications on, then off', async () => {
		const { client, calls } = stub('off')
		const node = <NotificationsToggle push={client} prefix="/" words={words} />
		mounted = await shown(node)
		expect(calls).toEqual(['key /', 'refresh B-key'])
		expect(button(mounted).textContent).toBe('Turn on notifications')
		await click(button(mounted))
		await mounted.render(node)
		expect(calls.at(-1)).toBe('enable B-key Notes')
		expect(button(mounted).textContent).toBe('Turn off notifications')
		await click(button(mounted))
		await mounted.render(node)
		expect(calls.at(-1)).toBe('disable')
		expect(button(mounted).textContent).toBe('Turn on notifications')
	})

	test("another person's subscription is not shown as on", async () => {
		mounted = await shown(<NotificationsToggle push={stub('other').client} prefix="/" words={words} />)
		expect(button(mounted).textContent).toBe('Turn on notifications')
	})

	test.each<[PushState, string]>([
		['unsupported', 'This browser cannot show notifications.'],
		['install-first', 'Add this application to the Home Screen to get notifications.'],
		['denied', 'Notifications are blocked in this browser’s settings.'],
	])('%s shows why, and no button', async (state, message) => {
		mounted = await shown(<NotificationsToggle push={stub(state).client} prefix="/" words={words} />)
		expect(mounted.container.textContent).toBe(message)
		expect(mounted.container.querySelector('button')).toBeNull()
	})

	test('an environment without a key offers nothing, and says nothing about the browser', async () => {
		const { client, calls } = stub('off', null)
		mounted = await shown(<NotificationsToggle push={client} prefix="/admin" words={words} />)
		expect(calls).toEqual(['key /admin'])
		expect(mounted.container.textContent).toBe('')
	})

	test('a click that does not end where it asked says so, as a status, in the texts the page gives', async () => {
		const { client } = stub('off')
		const failing: typeof client = { ...client, enablePush: async () => 'off' }
		const node = <NotificationsToggle push={failing} prefix="/" words={words} strings={{ failed: 'Nepovedlo se, zkuste to znovu.' }} />
		mounted = await shown(node)
		await click(button(mounted))
		await mounted.render(node)
		const status = query(mounted.container, '[role="status"]', HTMLParagraphElement)
		expect(status.textContent).toBe('Nepovedlo se, zkuste to znovu.')
		// The button is still there, so the focus is not taken from it; the status announces itself.
		expect(document.activeElement).not.toBe(status)
		expect(button(mounted).textContent).toBe('Turn on notifications')
	})
})
