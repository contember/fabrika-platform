// A table's grow column wraps or clips its value; every other column keeps its value on one line. The stylesheet pairs a
// grow heading with the body cells under it by position, so it must cover every position a console table puts one at.

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { Clip } from '../components/Clip'

const SRC = join(import.meta.dir, '..')
const styles = readFileSync(join(SRC, 'styles.css'), 'utf8')

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name)
		if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path)
		return entry.name.endsWith('.tsx') ? [path] : []
	})
}

/** Each grow heading in the console's sources, with its 1-based position among the headings of its row. */
function growHeadings(): { file: string; position: number }[] {
	return sources(SRC).flatMap((file) => {
		const rows = readFileSync(file, 'utf8').match(/<tr>[\s\S]*?<\/tr>/g) ?? []
		return rows.flatMap((row) => {
			const headings = row.match(/<th\b[^>]*>/g) ?? []
			return headings.flatMap((heading, index) => /className="[^"]*\bgrow\b/.test(heading) ? [{ file, position: index + 1 }] : [])
		})
	})
}

describe('table columns', () => {
	test('the stylesheet lets the body cells under every grow heading wrap', () => {
		const found = growHeadings()
		expect(found.length).toBeGreaterThan(20)
		for (const { file, position } of found) {
			const selector = `.table-wrap > table:has(> thead > tr > th.grow:nth-child(${position})) > tbody > tr > td:nth-child(${position})`
			expect({ file, position, covered: styles.includes(selector) }).toEqual({ file, position, covered: true })
		}
	})

	test('a table with a layout of its own keeps its own white-space', () => {
		// Every rule about grow columns is the shared table's: the Overview's applications table marks a grow column too,
		// and its identifiers stay on one line inside its own scroller.
		const growRules = styles.match(/^(?=[^\s`])[^\n{}`]*th\.grow[^\n}`]*$/gm) ?? []
		expect(growRules.length).toBe(13)
		for (const rule of growRules) {
			expect({ rule, shared: rule === 'th.grow {' || rule.startsWith('.table-wrap > table:has(') }).toEqual({ rule, shared: true })
		}
		expect(styles).toMatch(/\.ov-app-table \{[^}]*white-space: nowrap;/)
		// Every other table with a grow column is a shared one, so the rules reach it.
		const ownLayout = new Set([join(SRC, 'components/overview/Applications.tsx')])
		for (const file of new Set(growHeadings().map(({ file }) => file))) {
			if (ownLayout.has(file)) continue
			const source = readFileSync(file, 'utf8')
			const shared = source.includes('<Table') || source.includes('className="table-wrap"') || source.includes('export function GrantTableHead')
			expect({ file, shared }).toEqual({ file, shared: true })
		}
		const overview = readFileSync(join(SRC, 'components/overview/Applications.tsx'), 'utf8')
		expect(overview).toContain('className="ov-table-scroll sheet"')
		expect(overview).not.toContain('table-wrap')
	})

	test('a clipped value keeps its whole text in the tooltip', () => {
		const value = 'gitlab.example.com/platform-team/finance/billing-reconciliation-worker'
		expect(renderToStaticMarkup(<Clip value={value} />)).toBe(`<span class="clip" title="${value}"><span>${value}</span></span>`)
		expect(renderToStaticMarkup(<Clip code className="small" value="feature/a-long-branch" />)).toBe(
			'<span class="clip small" title="feature/a-long-branch"><code>feature/a-long-branch</code></span>',
		)
	})
})
