import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { RouteError } from '../components/RouteError'
import { ApiError } from '../lib/api'

const render = (error: Error) =>
	renderToStaticMarkup(
		<BuzolaProvider router={new Router({ routes: buildRouteTree([]), adapter: createMemoryNavigationAdapter(), pageRegistry: {} })}>
			<RouteError error={error} />
		</BuzolaProvider>,
	)
const page = (httpStatus: number) => render(new ApiError({ type: 'internal', message: 'pg: relation secret_table does not exist', httpStatus }))

describe('the page a failed route shows', () => {
	test('a service that does not answer is told apart from one that failed, with the status and the time to find it by', () => {
		const down = page(503)
		expect(down).toContain('A service is not answering')
		expect(down).toContain('Status 503 · at ')
		const failed = page(500)
		expect(failed).toContain('This page failed to load')
		expect(failed).toContain('Status 500 · at ')
	})

	test('a failure in the page itself points at no service, no log and no time', () => {
		const html = render(new TypeError('x is undefined'))
		expect(html).toContain('failed in your browser')
		expect(html).not.toContain('service log')
		expect(html).not.toContain('Status')
		expect(html).not.toContain('x is undefined')
	})

	test("it never shows the server's own message", () => {
		expect(page(500)).not.toContain('secret_table')
		expect(page(503)).not.toContain('secret_table')
	})
})
