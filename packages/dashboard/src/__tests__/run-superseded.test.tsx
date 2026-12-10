// A run that a newer success failed before it deployed names that run on its detail page (ADR-0050 §6).

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SupersededNotice } from '../routes/runs/detail'

const NEWER = '01a15abd-0000-7000-8000-000000000000'

describe('a superseded run on the run detail', () => {
	test('names and links the run that superseded it', () => {
		const html = renderToStaticMarkup(
			<BuzolaProvider
				router={new Router({
					routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
					adapter: createMemoryNavigationAdapter(),
					pageRegistry: { 'runs/detail': '/runs/:id' },
				})}
			>
				<SupersededNotice supersededBy={NEWER} />
			</BuzolaProvider>,
		)
		expect(html).toContain('Superseded by')
		expect(html).toContain(`href="/runs/${NEWER}"`)
		expect(html).toContain('run <code>01a15abd</code>')
		expect(html).toContain('so this one did not deploy')
	})
})
