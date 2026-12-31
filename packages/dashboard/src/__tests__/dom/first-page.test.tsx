// The first page's code is asked for at once, not when the root layout renders its outlet: the layout holds that back
// until the session has answered, and the router preloads only later navigations.

import { buildRouteTree, createMemoryNavigationAdapter, lazyRoute, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterEach, describe, expect, test } from 'bun:test'
import { act, type ReactNode, useEffect, useState } from 'react'
import { mount, type Mounted } from '../../../../ui/src/__tests__/dom'
import { preloadFirstPage } from '../../lib/first-page'

let mounted: Mounted | undefined

afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})

/** A console of two pages whose layout shows its page only once `session` has answered; `loads` names each request for a page's code. */
function consoleOf(session: Promise<void>, home: () => Promise<ReactNode> = () => Promise.resolve('home page')) {
	const loads: string[] = []
	const page = (name: string, load: () => Promise<ReactNode>) =>
		lazyRoute(async () => {
			loads.push(name)
			const text = await load()
			return { default: () => <p>{text}</p> }
		})
	const homeRoute = page('home', home)
	const fleetRoute = page('fleet', () => Promise.resolve('fleet page'))
	const Layout = () => {
		const [ready, setReady] = useState(false)
		useEffect(() => {
			void session.then(() => setReady(true))
		}, [])
		return ready ? <Outlet fallback={<p>loading</p>} errorFallback={() => <p>failed</p>} /> : <p>waiting for the session</p>
	}
	const routes = buildRouteTree([{
		path: '/',
		component: Layout,
		children: [
			{ path: '', component: homeRoute.component, preload: homeRoute.preload, isIndex: true },
			{ path: 'fleet', component: fleetRoute.component, preload: fleetRoute.preload },
		],
	}])
	return { loads, routes }
}

async function render(routes: ReturnType<typeof consoleOf>['routes']): Promise<HTMLElement> {
	const router = new Router({ routes, adapter: createMemoryNavigationAdapter(), pageRegistry: {} })
	mounted = await mount(<BuzolaProvider router={router} />)
	return mounted.container
}

describe("the first page's code", () => {
	test('is requested before the session answers, once, and is on screen when it does', async () => {
		const session = Promise.withResolvers<void>()
		const { loads, routes } = consoleOf(session.promise)
		preloadFirstPage(routes, new URL('https://console.example/'))
		expect(loads).toEqual(['home'])

		const page = await render(routes)
		expect(page.textContent).toBe('waiting for the session')
		await act(async () => session.resolve())
		expect(page.textContent).toBe('home page')
		expect(loads).toEqual(['home'])
	})

	test('is that of the page at the address, and an address without a page asks for nothing', () => {
		const { loads, routes } = consoleOf(Promise.resolve())
		preloadFirstPage(routes, new URL('https://console.example/unknown'))
		expect(loads).toEqual([])
		preloadFirstPage(routes, new URL('https://console.example/fleet?state=failed'))
		expect(loads).toEqual(['fleet'])
	})

	test('that fails to load early is asked for again by the page itself', async () => {
		const session = Promise.withResolvers<void>()
		let attempts = 0
		const { loads, routes } = consoleOf(session.promise, () => {
			attempts++
			return attempts === 1 ? Promise.reject(new TypeError('offline')) : Promise.resolve('home page')
		})
		preloadFirstPage(routes, new URL('https://console.example/'))
		const page = await render(routes)
		await act(async () => session.resolve())
		expect(page.textContent).toBe('home page')
		expect(loads).toEqual(['home', 'home'])
	})
})
