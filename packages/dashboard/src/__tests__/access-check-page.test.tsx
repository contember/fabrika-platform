// The page a pull request's access check links to: the stored classification in the approval page's words, a refusal,
// or a check posted before Control kept its result.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConsoleAccessDto, PullRequestAccessDto, PullRequestAccessResultDto } from '../lib/api'
import type { ConsoleCaller } from '../lib/console-access'
import { workspaceGate } from '../routes/_layout'
import accessCheckPage, { AccessCheckView } from '../routes/access-checks/detail'
import accessPage from '../routes/apps/access'
import runPage from '../routes/runs/detail'
import runsPage from '../routes/runs/index'

const pageRegistry = {
	'apps/access': accessPage.route,
	'runs/detail': runPage.route,
	runs: runsPage.route,
	'access-checks/detail': accessCheckPage.route,
}

const HEAD = 'b'.repeat(40)
const BASELINE_RUN = '01a22d78-1d99-704b-b543-c5a70f065cac'

const widening: PullRequestAccessResultDto = {
	kind: 'classified',
	outcome: 'widening',
	changes: [
		{
			effect: 'widens',
			rule: 'endpoint.added',
			line: 'New endpoint `site` (GET /site/*) for anyone, without signing in',
			review: 'closer',
			reason: 'anyone-calls',
			subject: { kind: 'endpoint', name: 'site', method: 'GET', path: '/site/*' },
			audience: { reach: 'anyone', requirement: null },
		},
		{ effect: 'widens', rule: 'mount.added', line: 'New spa mount `site`', subject: { kind: 'mount', name: 'site' } },
	],
	candidateDigest: `sha256:${'c'.repeat(64)}`,
	baselineRunId: BASELINE_RUN,
	protected: true,
	waits: true,
	deployedByMerge: false,
}

function check(result: PullRequestAccessResultDto | null): PullRequestAccessDto {
	return { appId: 'notes', env: 'live', headSha: HEAD, pullNumber: 7, checkedAt: 1_795_000_000, baselineDigest: `sha256:${'a'.repeat(64)}`, result }
}

const render = (dto: PullRequestAccessDto, managesApp = true): string =>
	renderToStaticMarkup(
		<BuzolaProvider
			router={new Router({
				routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
				adapter: createMemoryNavigationAdapter(),
				pageRegistry,
			})}
		>
			<AccessCheckView check={dto} managesApp={managesApp} />
		</BuzolaProvider>,
	)

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')

describe('the access check page', () => {
	test('a widening shows who gains access, whether its deploy waits, and the run it was compared with', () => {
		const html = render(check(widening))
		const words = text(html)

		expect(words).toContain('Access check of pull request #7')
		expect(words).toContain('Widens access: needs approval at deploy')
		expect(words).toContain('Who gains access')
		expect(words).toContain('a line needs approval on live, so its deploy will wait for a person')
		expect(words).toContain("The merge does not deploy live; this compares the pull request's head with what live runs now.")
		expect(html).toContain(`/runs/${BASELINE_RUN}`)
		expect(html).toContain('/apps/notes/access/live')
		// The check keeps no surface of the head, so no row claims what stands in front of an endpoint.
		expect(words).not.toContain('In front of it')
		expect(words).not.toContain('removed')
	})

	test('leads a caller who does not manage the application back to the deploy runs', () => {
		const html = render(check(widening), false)
		expect(text(html)).toContain('Deploy runs')
		expect(html).not.toContain('/apps/notes/access/live')
	})

	test('a head that changes nothing says so', () => {
		const words = text(render(check({ ...widening, outcome: 'none', changes: [], waits: false, deployedByMerge: true })))
		expect(words).toContain('This commit changes no access on live.')
		expect(words).toContain('No access change')
		expect(words).not.toContain('Who gains access')
	})

	test('a refused head shows the reason the deploy would give', () => {
		const words = text(render(check({ kind: 'refused', reason: 'ContractMissing: the commit has no fabrika.contract.ts' })))
		expect(words).toContain('The deploy would refuse this commit')
		expect(words).toContain('ContractMissing: the commit has no fabrika.contract.ts')
	})

	test('a check posted before Control kept its result asks for a re-run', () => {
		expect(text(render(check(null)))).toContain('Re-run it on the pull request to see its lines here.')
	})
})

describe('the console gate of the access check page', () => {
	const caller = (scopes: ConsoleAccessDto['scopes']): ConsoleCaller => ({
		access: { principal: null, global: [], scopes },
		iam: false,
		administersPeople: false,
	})
	const path = `/access-checks/notes/live/${HEAD}`

	test('opens to a deploy reader of one application, who may not open its application page', () => {
		const reader = caller([{ type: 'app', value: 'notes', actions: ['deploy.read'] }])
		expect(workspaceGate(reader, path)).toEqual({ kind: 'page' })
		expect(workspaceGate(reader, '/apps/notes/access/live')).toEqual({ kind: 'not-available' })
	})
})
