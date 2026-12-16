// A namespace's page lists the resource names each environment reserves there, and releases them through Control.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { NamespaceClaimsSection, ReleaseClaimsDialog, releaseNamespaceClaims } from '../components/NamespaceClaims'
import { type ControlFetch, createControlClient } from '../lib/api'

const text = (html: string): string => html.replace(/<[^>]+>/g, '')

const owner = { appId: 'notes', env: 'dev', resourceKeys: ['service:notesapi', 'service:notesfiles'] }

const withRouter = (element: ReactElement): ReactElement => (
	<BuzolaProvider
		router={new Router({
			routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
			adapter: createMemoryNavigationAdapter(),
			pageRegistry: { 'apps/detail': '/apps/:id' },
		})}
	>
		{element}
	</BuzolaProvider>
)

const section = (claims: readonly (typeof owner)[]): string =>
	renderToStaticMarkup(withRouter(
		<NamespaceClaimsSection
			client={createControlClient(() => Promise.reject(new Error('no call')))}
			namespaceId="dev"
			claims={claims}
			onReleased={() => undefined}
		/>,
	))

describe('reserved resource names on a namespace', () => {
	test('each environment that holds claims is listed with its names and a Release action', () => {
		const words = text(section([owner]))
		expect(words).toContain('Reserved resource names')
		expect(words).toContain('notes/dev')
		expect(words).toContain('service:notesapi, service:notesfiles')
		expect(words).toContain('Release notes/dev')
	})

	test('a namespace no environment holds names in shows no section', () => {
		expect(section([])).toBe('')
	})

	test('the confirmation names the environment, its names, and that nothing is deleted at the provider', () => {
		const words = text(
			renderToStaticMarkup(<ReleaseClaimsDialog namespaceId="dev" owner={owner} onConfirm={async () => undefined} onClose={() => undefined} />),
		)
		expect(words).toContain('Release the names notes/dev reserves in dev: service:notesapi, service:notesfiles?')
		expect(words).toContain('refuses, naming it, while any still exists')
		expect(words).toContain('It deletes nothing at the provider')
	})

	test('releasing calls namespaces.releaseClaims for that environment and answers the released names', async () => {
		const calls: unknown[] = []
		const fetcher: ControlFetch = async (_input, init) => {
			if (typeof init?.body !== 'string') throw new Error('expected JSON RPC body')
			calls.push(JSON.parse(init.body))
			return Response.json({ result: { released: ['service:notesapi', 'service:notesfiles'] } })
		}
		expect(await releaseNamespaceClaims(createControlClient(fetcher), 'dev', owner)).toEqual({ released: ['service:notesapi', 'service:notesfiles'] })
		expect(calls).toEqual([{ method: 'namespaces.releaseClaims', input: { namespaceId: 'dev', appId: 'notes', env: 'dev' } }])
	})

	test('a refusal rejects with the message Control gives, which the dialog shows', async () => {
		const message = 'app env notes/dev still has service:notesapi in deployment namespace dev; delete it at the provider first, fabrika deletes none'
		const fetcher: ControlFetch = async () => Response.json({ error: { type: 'error', message } }, { status: 409 })
		await expect(releaseNamespaceClaims(createControlClient(fetcher), 'dev', owner)).rejects.toThrow(message)
	})
})
