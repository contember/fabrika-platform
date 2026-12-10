import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Progress } from '../Progress'
import { Stats } from '../Stats'
import { Steps } from '../Steps'
import { mount, type Mounted, query, queryAll } from './dom'

let mounted: Mounted | undefined
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})

describe('Stats', () => {
	test('each figure is a term and its value; a change carries its tone, and an absent change or hint leaves no slot', async () => {
		mounted = await mount(
			<Stats
				items={[
					{ label: 'Open deals', value: 7, delta: '+2 this week', deltaTone: 'success', hint: 'across all stages' },
					{ label: 'Win rate', value: '40%', delta: null, hint: false },
				]}
			/>,
		)
		const tiles = queryAll(mounted.container, 'dl.fui-stats > div.fui-stat', HTMLElement)
		expect(tiles).toHaveLength(2)
		const [first, second] = tiles
		expect(query(first ?? document, 'dt', HTMLElement).textContent).toBe('Open deals')
		const values = queryAll(first ?? document, 'dd', HTMLElement)
		expect(values.map((dd) => dd.textContent)).toEqual(['7', '+2 this week', 'across all stages'])
		expect(values[1]?.classList.contains('fui-stat__delta--success')).toBe(true)
		expect(queryAll(second ?? document, 'dd', HTMLElement).map((dd) => dd.textContent)).toEqual(['40%'])
	})

	test('a change without a tone is neutral', async () => {
		mounted = await mount(<Stats items={[{ label: 'Value', value: '€1', delta: 'flat' }]} />)
		expect(query(mounted.container, '.fui-stat__delta', HTMLElement).classList.contains('fui-stat__delta--neutral')).toBe(true)
	})
})

describe('Progress', () => {
	test('the native bar is named by its label and read by its value text; the shown text is not read twice', async () => {
		mounted = await mount(<Progress label="Done" value={3} max={8} valueText="3 of 8" tone="success" />)
		const bar = query(mounted.container, 'progress', HTMLProgressElement)
		const label = query(mounted.container, '.fui-progress__label', HTMLElement)
		expect(label.id).not.toBe('')
		expect(bar.getAttribute('aria-labelledby')).toBe(label.id)
		expect(bar.getAttribute('aria-valuetext')).toBe('3 of 8')
		expect(bar.value).toBe(3)
		expect(bar.max).toBe(8)
		expect(query(mounted.container, '.fui-progress__value', HTMLElement).getAttribute('aria-hidden')).toBe('true')
		expect(query(mounted.container, '.fui-progress', HTMLElement).classList.contains('fui-progress--success')).toBe(true)
	})

	test('defaults to a percentage in the accent tone, with no value text', async () => {
		mounted = await mount(<Progress label="Upload" value={40} />)
		const bar = query(mounted.container, 'progress', HTMLProgressElement)
		expect(bar.max).toBe(100)
		expect(bar.hasAttribute('aria-valuetext')).toBe(false)
		expect(mounted.container.querySelector('.fui-progress__value')).toBeNull()
		expect(query(mounted.container, '.fui-progress', HTMLElement).classList.contains('fui-progress--accent')).toBe(true)
	})
})

describe('Steps', () => {
	const items = [
		{ label: 'Lead', state: 'done' as const, href: '/lead' },
		{ label: 'Qualified', state: 'current' as const, meta: '12 Jan' },
		{ label: 'Won', state: 'upcoming' as const },
	]

	test('a stepper is a named ordered list; the current step is marked, a done one says so, markers are hidden', async () => {
		mounted = await mount(<Steps label="Deal stage" items={items} doneLabel="hotovo" />)
		const list = query(mounted.container, 'ol.fui-steps--stepper', HTMLOListElement)
		expect(list.getAttribute('aria-label')).toBe('Deal stage')
		const steps = queryAll(list, 'li', HTMLLIElement)
		expect(steps).toHaveLength(3)
		const markers = queryAll(list, '.fui-steps__marker', HTMLElement)
		expect(markers.map((marker) => marker.textContent)).toEqual(['✓', '2', '3'])
		expect(markers.every((marker) => marker.getAttribute('aria-hidden') === 'true')).toBe(true)
		expect(query(steps[0] ?? document, 'a.fui-steps__label', HTMLAnchorElement).getAttribute('href')).toBe('/lead')
		expect(query(steps[0] ?? document, '.fui-visually-hidden', HTMLElement).textContent).toBe('(hotovo)')
		expect(steps[1]?.getAttribute('aria-current')).toBe('step')
		expect(query(steps[1] ?? document, '.fui-steps__meta', HTMLElement).textContent).toBe('12 Jan')
		expect(list.querySelectorAll('[aria-current]')).toHaveLength(1)
		expect(steps[2]?.querySelector('a, .fui-visually-hidden, .fui-steps__meta')).toBeNull()
	})

	test('a trail has no markers and calls no document done; the current one is still marked', async () => {
		mounted = await mount(<Steps label="Related documents" variant="trail" items={items} />)
		expect(query(mounted.container, 'ol', HTMLOListElement).classList.contains('fui-steps--trail')).toBe(true)
		expect(mounted.container.querySelector('.fui-steps__marker')).toBeNull()
		expect(mounted.container.querySelector('.fui-visually-hidden')).toBeNull()
		expect(query(mounted.container, '[aria-current="step"]', HTMLElement).textContent).toBe('Qualified12 Jan')
	})

	test('a current step with a link marks the link itself, not its list item', async () => {
		mounted = await mount(
			<Steps label="Order" items={[{ label: 'Quote', state: 'done', href: '/q' }, { label: 'Order', state: 'current', href: '/o' }]} />,
		)
		const current = query(mounted.container, '[aria-current="step"]', HTMLElement)
		expect(current.tagName).toBe('A')
		expect(current.getAttribute('href')).toBe('/o')
		expect(mounted.container.querySelectorAll('[aria-current]')).toHaveLength(1)
	})
})

// happy-dom runs no layout, so the stylesheet is checked: the sizes come from tokens, the bar paints in its tone through
// both engines' pseudo-elements, and a narrow screen lets the stepper wrap without its connectors.
describe('data display stylesheet', () => {
	const components = readFileSync(new URL('../components.css', import.meta.url), 'utf8')
	const theme = readFileSync(new URL('../theme.css', import.meta.url), 'utf8')

	test('sizes are tokens defined by the theme', () => {
		for (const token of ['--fui-stat-min-width', '--fui-stat-value-size', '--fui-progress-height', '--fui-step-marker-size']) {
			expect(theme).toContain(`${token}:`)
			expect(components).toContain(`var(${token})`)
		}
	})

	test('the bar fills with its tone in WebKit and Gecko', () => {
		expect(components).toMatch(/\.fui-progress__bar::-webkit-progress-value \{[^}]*background: currentColor;/)
		expect(components).toMatch(/\.fui-progress__bar::-moz-progress-bar \{[^}]*background: currentColor;/)
		for (const tone of ['success', 'warning', 'danger']) {
			expect(components).toMatch(new RegExp(`\\.fui-progress--${tone} \\.fui-progress__bar \\{\\s*color: var\\(--fui-`))
		}
	})

	test('a step never shrinks below its content, so a narrow container wraps the steps instead of squeezing labels', () => {
		expect(components).toMatch(/\.fui-steps--stepper \.fui-steps__item \{\s*flex: 1 1 auto;/)
		expect(components).not.toMatch(/\.fui-steps__item \{[^}]*min-width: 0;/)
		expect(components).toMatch(
			/\.fui-steps--stepper \.fui-steps__item:not\(:last-child\)::after \{[^}]*margin-top: calc\(var\(--fui-step-marker-size\) \/ 2\);/,
		)
	})

	test('a step link keeps the link colour over every state; a trail separator is silent', () => {
		const linkRule = components.indexOf('.fui-steps__item a.fui-steps__label {')
		expect(linkRule).toBeGreaterThan(components.indexOf('.fui-steps__item--done .fui-steps__label'))
		expect(components.slice(linkRule, components.indexOf('}', linkRule))).toContain('color: var(--fui-accent);')
		expect(components).toMatch(/\.fui-steps--trail \.fui-steps__item \+ \.fui-steps__item::before \{\s*content: '›' \/ '';/)
	})

	test('a narrow screen stops stretching the stepper and drops its connectors', () => {
		const narrow = [...components.matchAll(/@media \(max-width: 768px\) \{([\s\S]*?)\n\}\n/g)].map((match) => match[1]).join('\n')
		expect(narrow).toMatch(/\.fui-steps--stepper \.fui-steps__item \{\s*flex: none;/)
		expect(narrow).toMatch(/\.fui-steps--stepper \.fui-steps__item:not\(:last-child\)::after \{\s*display: none;/)
	})
})
