// A page whose code chunk fails to load is retried once, in Operations as elsewhere; an outage of Operations is not.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { act, type ComponentType, lazy } from 'react'
import { byText, click, mount, type Mounted, query } from '../../../../ui/src/__tests__/dom'
import { RouteError } from '../../components/RouteError'
import OperationsLayout from '../../routes/operations/_layout'

const CHUNK_FAILURE = 'Failed to fetch dynamically imported module: https://console.example/assets/health-abc.js'

let mounted: Mounted | undefined
let reload = spyOn(location, 'reload')

beforeEach(() => {
	window.sessionStorage.clear()
	reload = spyOn(location, 'reload').mockImplementation(() => undefined)
})

afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
	reload.mockRestore()
})

/** `layout` over a page whose module fails to load with `message`. */
async function failingPage(message: string, layout: ComponentType = OperationsLayout): Promise<HTMLElement> {
	const router = new Router({
		routes: buildRouteTree([{
			path: '/',
			component: layout,
			children: [{ path: '', component: lazy(() => Promise.reject(new TypeError(message))), isIndex: true }],
		}]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: {},
	})
	const consoleError = spyOn(console, 'error').mockImplementation(() => undefined)
	mounted = await mount(
		<BuzolaProvider router={router}>
			<Outlet />
		</BuzolaProvider>,
	)
	await act(async () => undefined)
	consoleError.mockRestore()
	return mounted.container
}

describe('a page of the Operations plane that fails', () => {
	test('on its code chunk reloads the page once, names no outage and never shows the browser message', async () => {
		const page = await failingPage(CHUNK_FAILURE)
		expect(reload).toHaveBeenCalledTimes(1)
		expect(query(page, 'h1', HTMLElement).textContent).toBe('Network error')
		expect(page.textContent).toContain('Operations plane')
		expect(page.textContent).not.toContain('dynamically imported')

		// The reload failed the same way: the screen stays, with its own Retry.
		await mounted?.unmount()
		const again = await failingPage(CHUNK_FAILURE)
		expect(reload).toHaveBeenCalledTimes(1)
		await click(byText(again, 'button', 'Retry', HTMLElement))
		expect(reload).toHaveBeenCalledTimes(2)
	})

	test('on Operations itself keeps the outage screen and does not reload', async () => {
		const page = await failingPage('Operations did not answer')
		expect(reload).not.toHaveBeenCalled()
		expect(query(page, 'h1', HTMLElement).textContent).toBe('Operations is unavailable')
		byText(page, 'button', 'Retry connection', HTMLElement)
	})
})

test('a page of another plane that fails on its code chunk is retried the same way, and so is its Retry button', async () => {
	const page = await failingPage(CHUNK_FAILURE, () => <Outlet errorFallback={(error) => <RouteError error={error} />} />)
	expect(reload).toHaveBeenCalledTimes(1)
	await click(byText(page, 'button', 'Retry', HTMLElement))
	expect(reload).toHaveBeenCalledTimes(2)
})
