// The check run's payload (the spec `docs/specs/access-diff-as-a-github-check.md`, "The check run"): the conclusion and
// title per outcome, the summary led by who gains access, the narrowing lines in the details, and the bound.

import { readContractSource } from '@fabrika/check/contract'
import type { AccessChangeDto } from '@fabrika/control-contract'
import { CHECK_RUN_LIMITS } from '@fabrika/github-app'
import { describe, expect, test } from 'bun:test'
import { CHECK_RUN_OUTPUT_CHARS, type CheckRunEnvironment, renderAccessCheck, showsEveryLine } from '../approval/check-run'
import { classifyAccess } from '../approval/diff'
import type { AccessSnapshot } from '../approval/snapshot'
import { BASE, edited, WITHOUT_REMOVE } from './helpers/contracts'

function snapshot(contract = BASE): AccessSnapshot {
	return { version: 1, contract: readContractSource(new Map([['fabrika.contract.ts', contract]]), {}), migrations: [], checker: '0.0.0' }
}

const MEMBER_SPA = "app: c.spa('/', { dir: 'dist/app', access: { member: true } }),"
const PUBLIC_SITE = edited(MEMBER_SPA, `${MEMBER_SPA}\n\tsite: c.spa('/site', { dir: 'dist/site', access: { public: true } }),`)

const CANDIDATE = `sha256:${'c'.repeat(64)}`

const stage: CheckRunEnvironment = { env: 'stage', deployedByMerge: true, protected: false, publishedAt: Date.UTC(2026, 10, 2) / 1000 }

function classified(candidate: string, waits = false) {
	const { outcome, changes } = classifyAccess(snapshot(), snapshot(candidate))
	return { kind: 'classified' as const, outcome, changes, waits, candidateDigest: CANDIDATE }
}

describe('the access check run', () => {
	test('no change is a success that names the baseline it read', () => {
		const output = renderAccessCheck(stage, classified(BASE))

		expect(output).toMatchObject({ name: 'fabrika access (stage)', conclusion: 'success', title: 'No access change on stage' })
		expect(output.summary).toContain('Compared with the access `stage` published on 2026-11-02.')
		expect(output.text).toBeUndefined()
	})

	test('a narrowing is a success that counts its lines; the narrowing lines are in the details', () => {
		const result = classified(WITHOUT_REMOVE)
		const output = renderAccessCheck(stage, result)

		expect(result.outcome).toBe('no-widening')
		expect(output.conclusion).toBe('success')
		expect(output.title).toBe(`Narrows access on stage (${result.changes.length} line${result.changes.length === 1 ? '' : 's'})`)
		for (const change of result.changes) expect(`${output.summary}\n${output.text ?? ''}`).toContain(change.line)
	})

	test('a widening is neutral, leads the summary with who gains access, and says when it needs approval at deploy', () => {
		const result = classified(PUBLIC_SITE, true)
		const applies = renderAccessCheck(stage, result)
		const waits = renderAccessCheck({ ...stage, env: 'live', deployedByMerge: false, protected: true }, result)

		expect(applies.conclusion).toBe('neutral')
		expect(applies.title).toStartWith('Widens access on stage: applies at deploy (')
		expect(applies.summary).toContain('### Who gains access')
		expect(applies.summary).toContain('#### Anyone, without signing in')
		expect(applies.summary.indexOf('### Who gains access')).toBeLessThan(applies.summary.indexOf('/site'))
		expect(waits.conclusion).toBe('neutral')
		expect(waits.title).toBe('Widens access on live: needs approval at deploy (compared with what live runs now)')
		expect(waits.summary).toContain('This merge does not deploy `live`')
	})

	test('a closer-review line is marked', () => {
		const closer: AccessChangeDto = { effect: 'neutral', line: 'Migration `0002_x.sql` declares database code', review: 'closer', reason: 'off-road' }
		const output = renderAccessCheck(stage, { kind: 'classified', outcome: 'no-widening', changes: [closer], waits: false, candidateDigest: CANDIDATE })

		expect(output.summary).toContain(`- **Closer review:** ${closer.line}`)
	})

	test('a refusal is a failure with its fixed reason; an unread head is neutral and names its code', () => {
		expect(renderAccessCheck(stage, { kind: 'refused', reason: 'the commit has no fabrika.contract.ts' })).toMatchObject({
			conclusion: 'failure',
			title: 'The deploy would refuse this commit',
		})
		const unread = renderAccessCheck(stage, { kind: 'unreadable', code: 'ref_not_found' })
		expect(unread).toMatchObject({ conclusion: 'neutral', title: 'Access not checked: the commit could not be read' })
		expect(unread.summary).toContain('`ref_not_found`')
	})

	test('a summary past the bound stops at a whole line and says how many lines it left out, below GitHub limit', () => {
		const changes: AccessChangeDto[] = Array.from({ length: 2_000 }, (_, index) => ({
			effect: 'widens',
			line: `Table \`t${index}\` is readable by ${'everyone '.repeat(8)}`,
		}))
		const output = renderAccessCheck(stage, { kind: 'classified', outcome: 'widening', changes, waits: false, candidateDigest: CANDIDATE })

		expect(output.summary.length).toBeLessThanOrEqual(CHECK_RUN_LIMITS.summary)
		expect(output.summary.length).toBeLessThan(CHECK_RUN_OUTPUT_CHARS + 200)
		const shown = output.summary.split('\n').filter((line) => line.startsWith('- ')).length
		expect(output.summary).toContain(`The summary stops here: ${2_000 - shown} more lines.`)
		expect(showsEveryLine(changes)).toBe(false)
		expect(showsEveryLine(changes.slice(0, 10))).toBe(true)
	})

	test('a name an application chose cannot hide the lines after it: one Markdown line each, no HTML', () => {
		const changes: AccessChangeDto[] = [
			{ effect: 'widens', line: 'New migration `0002.sql\n<details><summary>x</summary>\n\n- `' },
			{ effect: 'widens', line: 'New migration `0003_hidden.sql`' },
		]
		const output = renderAccessCheck(stage, { kind: 'classified', outcome: 'widening', changes, waits: false, candidateDigest: CANDIDATE })

		expect(output.summary).not.toContain('<details>')
		expect(output.summary).toContain('- New migration `0002.sql &lt;details>&lt;summary>x&lt;/summary> - `')
		expect(output.summary).toContain('- New migration `0003_hidden.sql`')
	})

	test('a text the application quotes is shown as it is written, never as the Markdown it could be', () => {
		const described = (description: string) => {
			const line = `Endpoint \`api.get\` becomes callable by agents as the tool \`get\`. It is described to a model as ${description}`
			const changes: AccessChangeDto[] = [{ effect: 'widens', line }]
			const { summary } = renderAccessCheck(stage, { kind: 'classified', outcome: 'widening', changes, waits: false, candidateDigest: CANDIDATE })
			return summary.split('It is described to a model as ')[1]
		}
		expect(described('"Read [one](https://example.org/tasks) by __id__ &amp; <b>."')).toBe(
			'``"Read [one](https://example.org/tasks) by __id__ &amp; <b>."``',
		)
		expect(described('"Say \\"*all*\\"" instead of "Read *one*"')).toBe('``"Say \\"*all*\\""`` instead of ``"Read *one*"``')
		expect(described('"Between \\` and \\`\\` it _ends_" and `a"b` with `c"d`')).toBe('``"Between \\` and \\`\\` it _ends_"`` and `a"b` with `c"d`')
	})

	test('a stray backtick of a name cannot let a quoted text out of its code', () => {
		const line = 'File `a`b.sql` says "<details>x" and ` "<!--" and `"<b>"'
		const output = renderAccessCheck(stage, {
			kind: 'classified',
			outcome: 'widening',
			changes: [{ effect: 'widens', line }],
			waits: false,
			candidateDigest: CANDIDATE,
		})
		expect(Bun.markdown.html(output.summary)).not.toMatch(/<(?:details|b>|!--)/)
	})
})
