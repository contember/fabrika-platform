// The approval's three effects in the console, and the environment's cross-origin list beside the line it concerns.

import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { effectCounts, reviewReason, statedTopics } from '../lib/access-changes'
import type { AccessChangeDto } from '../lib/api'
import { ChangeList } from '../routes/approvals/detail'

const OPENED: AccessChangeDto = {
	effect: 'widens',
	line: 'Endpoint `api.get` becomes callable from a page on an origin the environment lists',
	environmentOrigins: true,
}
const ROLE: AccessChangeDto = { effect: 'widens', line: 'Role `editor` gains `notes.delete`' }

const render = (crossOrigins?: readonly string[]) =>
	renderToStaticMarkup(createElement(ChangeList, {
		title: 'Widens access',
		icon: 'alert',
		changes: [OPENED, ROLE],
		...(crossOrigins === undefined ? {} : { crossOrigins }),
	}))

describe('access changes in the console', () => {
	test('the approvals list counts each effect a change has, and leaves out the rest', () => {
		expect(effectCounts([{ effect: 'narrows', line: 'Role `editor` loses `notes.delete`' }])).toBe('less access in 1 place')
	})

	test("a new tool's line says the tool's note itself, and the line of a changed tool does not", () => {
		const line = { line: 'Endpoint `api.get` …', rule: 'endpoint.tool' }
		expect(statedTopics({ ...line, effect: 'widens' })).toEqual(['tool'])
		expect(statedTopics({ ...line, effect: 'neutral' })).toEqual([])
		expect(statedTopics({ effect: 'widens', line: 'New endpoint `api.get`', states: ['cross-origin'] })).toEqual(['cross-origin'])
		expect(statedTopics(ROLE)).toEqual([])
	})

	test("a tool's line says what to read, not that the tool is off the paved road", () => {
		const line = { line: 'Endpoint `api.get` …', effect: 'neutral', review: 'closer', reason: 'off-road' } as const
		expect(reviewReason({ ...line, rule: 'endpoint.tool' })).toStartWith('A model outside the installation reads these words')
		expect(reviewReason({ ...line, rule: 'service.egress' })).toStartWith('A step off the paved road')
	})

	test('the summary leaves out the unchanged lines beside a line that changes access, and names them when they are all there is', () => {
		const unchanged = { effect: 'neutral' as const, line: 'Mount `interest` is removed: …' }
		expect(effectCounts([OPENED, ROLE, unchanged])).toBe('more access in 2 places')
		expect(effectCounts([unchanged])).toBe('access unchanged in 1 place')
	})

	test("the environment's cross-origin list stands beside the line that opens an endpoint to it, and only there", () => {
		const markup = render(['https://shop.example.test'])
		expect(markup.match(/https:\/\/shop\.example\.test/g)).toHaveLength(1)
		expect(markup).toContain('the environment lists <span><code>https://shop.example.test</code></span>')
		expect(markup).not.toMatch(/gains `notes\.delete`[^<]*<span class="muted small"/)
	})

	test('an environment that lists no origin says so; an approval that carries no list shows none', () => {
		expect(render([])).toContain('the environment lists none yet')
		expect(render()).not.toContain('class="muted small"')
	})
})
