// The Retry button of each error screen loads the document again: the router in use must let the reload through to the browser.

import { buildRouteTree } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { act, type ComponentType } from 'react'
import { byText, click, mount, type Mounted } from '../../../../ui/src/__tests__/dom'
import { RouteError } from '../../components/RouteError'
import AccessLayout from '../../routes/access/_layout'
import OperationsLayout from '../../routes/operations/_layout'

const PAGE = 'http://app.test/page?status=open#latest'

/** The browser's `navigate` event for a reload of `PAGE`, noting whether the router takes it over. */
class ReloadEvent extends Event {
	readonly destination = { url: PAGE, key: 'entry', getState: () => undefined }
	readonly canIntercept = true
	readonly navigationType = 'reload'
	readonly userInitiated = false
	intercepted = false

	constructor() {
		super('navigate', { cancelable: true })
	}

	intercept(): void {
		this.intercepted = true
	}
}

class NavigationStub extends EventTarget {
	readonly currentEntry = { url: PAGE, key: 'entry', getState: () => undefined }
}

let mounted: Mounted | undefined
let documentLoads = 0
let restore: () => void = () => undefined

beforeEach(() => {
	documentLoads = 0
	const navigation = new NavigationStub()
	Object.defineProperty(window, 'navigation', { value: navigation, configurable: true })
	const reload = spyOn(location, 'reload').mockImplementation(() => {
		const event = new ReloadEvent()
		navigation.dispatchEvent(event)
		if (!event.intercepted && !event.defaultPrevented) documentLoads += 1
	})
	const request = spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))
	const consoleError = spyOn(console, 'error').mockImplementation(() => undefined)
	restore = () => {
		reload.mockRestore()
		request.mockRestore()
		consoleError.mockRestore()
		Reflect.deleteProperty(window, 'navigation')
	}
})

afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
	restore()
})

function FailingPage(): never {
	throw new Error('The service did not answer')
}

const screens: [string, ComponentType, string][] = [
	['RouteError', () => <Outlet errorFallback={(error) => <RouteError error={error} />} />, 'Retry'],
	['the Operations layout', OperationsLayout, 'Retry connection'],
	['the Access layout', AccessLayout, 'Retry connection'],
]

test.each(screens)('the button of %s loads the document again', async (_name, layout, label) => {
	const routes = buildRouteTree([{ path: '/', component: layout, children: [{ path: 'page', component: FailingPage }] }])
	mounted = await mount(<BuzolaProvider routes={routes} pageRegistry={{}} />)
	await act(async () => undefined)
	await click(byText(mounted.container, 'button', label, HTMLElement))
	expect(documentLoads).toBe(1)
})
