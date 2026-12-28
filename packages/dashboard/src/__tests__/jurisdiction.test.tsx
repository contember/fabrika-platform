import { buildRouteTree, BuzolaProvider, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JurisdictionExceptionsSection } from '../components/app-detail/JurisdictionExceptionsSection'
import type { DataJurisdictionResponse } from '../lib/api'
import { type JurisdictionReport, jurisdictionSummary } from '../lib/jurisdiction'
import { DataJurisdictionView } from '../routes/settings/jurisdiction'

const FILES: JurisdictionReport['resources'][number] = {
	environment: { app: 'notes', env: 'prod' },
	resource: 'r2_bucket:prod-notes-files',
	place: { state: 'read', jurisdiction: null },
	judgement: 'refused',
}
const HELD: JurisdictionReport['resources'][number] = {
	environment: null,
	resource: 'd1_database:prod-fabrika-control',
	place: { state: 'read', jurisdiction: 'eu' },
	judgement: 'held',
}
const UNKNOWN: JurisdictionReport['resources'][number] = {
	...HELD,
	resource: 'queue:prod-fabrika-deploy',
	place: { state: 'unreadable', reason: 'HTTP 502' },
	judgement: null,
}
const EXCEPTION: JurisdictionReport['exceptions'][number] = {
	resource: 'workers-logs',
	reason: 'needed to find faults',
	by: 'Ann',
	until: '2027-06-30',
	state: 'inForce',
}
const answer = (report: Partial<JurisdictionReport> | null): DataJurisdictionResponse => ({
	provider: 'cloudflare',
	readAt: '2026-12-26T12:00:00.000Z',
	report: report === null ? null : { jurisdiction: 'eu', exceptions: [], resources: [], ...report },
})

const render = (node: ReactNode): string => {
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { 'apps/detail': '/apps/:id' },
	})
	return renderToStaticMarkup(<BuzolaProvider router={router}>{node}</BuzolaProvider>)
}

describe('the data jurisdiction view', () => {
	test('the tile says the setting and the exception that asks for a person first, and claims nothing of the stores', () => {
		const tile = (jurisdiction: string | null, ...states: JurisdictionReport['exceptions'][number]['state'][]) =>
			jurisdictionSummary({ setting: { jurisdiction, exceptions: states.map((state) => ({ ...EXCEPTION, state })) } })
		expect(tile('eu', 'inForce', 'endsSoon', 'ended')).toEqual({ lamp: 'stop', text: 'EU · 1 exception ended' })
		expect(tile('eu', 'inForce', 'endsSoon')).toEqual({ lamp: 'wait', text: 'EU · 1 exception ending soon' })
		expect(tile('eu', 'inForce', 'inForce')).toEqual({ lamp: 'ok', text: 'EU · 2 exceptions' })
		const past = { ...EXCEPTION, state: 'ended' as const }
		const logs = { ...past, endOnlyWarns: true }
		expect(jurisdictionSummary({ setting: { jurisdiction: 'eu', exceptions: [logs] } })).toEqual({ lamp: 'wait', text: 'EU · 1 exception ended' })
		expect(jurisdictionSummary({ setting: { jurisdiction: 'eu', exceptions: [logs, past] } })).toEqual({
			lamp: 'stop',
			text: 'EU · 2 exceptions ended',
		})
		expect(render(<DataJurisdictionView answer={answer({ exceptions: [logs] })} />)).toContain('Ended on 2027-06-30, deploys only warn')
		expect(tile(null)).toEqual({ lamp: 'idle', text: 'None stated' })
		expect(jurisdictionSummary({ setting: null })).toEqual({ lamp: 'idle', text: 'Not reported by the provider' })
	})

	test('lists each store with its place, the outside one first, the exceptions and what is not covered', () => {
		const html = render(<DataJurisdictionView answer={answer({ exceptions: [EXCEPTION], resources: [HELD, UNKNOWN, FILES] })} />)
		expect(html.indexOf('prod-notes-files')).toBeLessThan(html.indexOf('prod-fabrika-deploy'))
		expect(html.indexOf('prod-fabrika-deploy')).toBeLessThan(html.indexOf('prod-fabrika-control'))
		for (
			const text of ['One store lies outside without an exception', 'HTTP 502', 'needed to find faults', 'Until 2027-06-30', 'What this does not cover']
		) {
			expect(html).toContain(text)
		}
	})

	test('says when nothing is stated and when the provider cannot tell', () => {
		expect(render(<DataJurisdictionView answer={answer({ jurisdiction: null, resources: [FILES] })} />)).toContain('states no data jurisdiction')
		expect(render(<DataJurisdictionView answer={answer(null)} />)).toContain('cannot tell where the data lies')
	})

	test('an application shows its exceptions, and no section without one', () => {
		expect(render(<JurisdictionExceptionsSection read={{ data: [{ env: 'prod', ...EXCEPTION }], problem: null }} />)).toContain('workers-logs')
		expect(render(<JurisdictionExceptionsSection read={{ data: [], problem: null }} />)).toBe('')
		expect(render(<JurisdictionExceptionsSection read={{ data: null, problem: 'unavailable' }} />)).toContain('could not be read')
	})
})
