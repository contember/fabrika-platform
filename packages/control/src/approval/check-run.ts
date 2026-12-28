// The GitHub check run that shows a pull request head's access change on one environment (the spec
// `docs/specs/access-diff-as-a-github-check.md`, "The check run"). Pure: it words the classification's own lines, grouped
// as the approval page groups them (ADR-0050 §7), and decides nothing. A widening is `neutral`: information on the pull
// request, never a refusal; the gate stays the deploy-time approval.

import { type AccessChangeDto, approvalView, callerGroupTitle, changeRank, rowChanges } from '@fabrika/control-contract'
import type { GitHubCheckRunConclusion } from '@fabrika/github-app'
import type { AccessOutcome } from './diff'

/** The environment one check run compares the head with. */
export interface CheckRunEnvironment {
	readonly env: string
	/** The merge deploys to it (its trigger ref matches the base); otherwise it is compared with what it runs now. */
	readonly deployedByMerge: boolean
	readonly protected: boolean
	/** When the compared snapshot was published, unix seconds; null when the environment has published none. */
	readonly publishedAt: number | null
}

export type CheckRunResult =
	/** `waits`: on a protected environment, a deploy of this change would wait for a person (`gate` of its lines). */
	| {
		readonly kind: 'classified'
		readonly outcome: AccessOutcome
		readonly changes: readonly AccessChangeDto[]
		readonly waits: boolean
		/** The digest of the head's snapshot. */
		readonly candidateDigest: string
	}
	/** The deploy would refuse the commit, for this reason: a fixed line that names no checkout text but file names. */
	| { readonly kind: 'refused'; readonly reason: string }
	/** The commit's files could not be read: a fixed code. */
	| { readonly kind: 'unreadable'; readonly code: string }

export interface CheckRunOutput {
	readonly name: string
	readonly conclusion: GitHubCheckRunConclusion
	readonly title: string
	readonly summary: string
	readonly text?: string
}

/**
 * Where a summary and the details stop: below GitHub's 65,535 characters, with room for the line that says how many
 * lines were left out.
 */
export const CHECK_RUN_OUTPUT_CHARS = 60_000

/** The room the summary's opening line (what the check compares with) may take; a plan that nearly fills it counts as cut. */
const OPENING_CHARS = 1_000

/**
 * Whether the check run shows every line of a classification on GitHub: its summary and its details each fit uncut. A
 * GitHub review counts as approving a plan only when it did (ADR-0083 §3).
 */
export function showsEveryLine(changes: readonly AccessChangeDto[]): boolean {
	const sections = changeSections(changes)
	const fits = (blocks: readonly string[], reserved: number) => blocks.join('\n\n').length + reserved < CHECK_RUN_OUTPUT_CHARS
	return fits([tally(changes), ...sections.summary], OPENING_CHARS) && fits(sections.details, 0)
}

/** The check run's name: one per environment, so branch protection can require one by name. */
export function checkRunName(env: string): string {
	return `fabrika access (${env})`
}

export function renderAccessCheck(environment: CheckRunEnvironment, result: CheckRunResult): CheckRunOutput {
	const name = checkRunName(environment.env)
	const env = environment.env
	const compared = comparedWith(environment)
	if (result.kind === 'refused') {
		return {
			name,
			conclusion: 'failure',
			title: 'The deploy would refuse this commit',
			summary: `${compared}\n\nA deploy of this commit to \`${env}\` would fail before it publishes anything: ${plain(result.reason)}`,
		}
	}
	if (result.kind === 'unreadable') {
		return {
			name,
			conclusion: 'neutral',
			title: 'Access not checked: the commit could not be read',
			summary: `Control could not read the commit's files (\`${result.code}\`). A later push to the pull request checks it again.`,
		}
	}
	const count = result.changes.length
	const lines = `${count} line${count === 1 ? '' : 's'}`
	const suffix = environment.deployedByMerge ? '' : ` (compared with what ${env} runs now)`
	if (result.outcome === 'none') {
		return { name, conclusion: 'success', title: `No access change on ${env}${suffix}`, summary: `${compared}\n\nThe access is the same.` }
	}
	const title = result.outcome === 'no-widening'
		? `Narrows access on ${env} (${lines})`
		: environment.protected && result.waits
		? `Widens access on ${env}: needs approval at deploy`
		: `Widens access on ${env}: applies at deploy (${lines})`
	const sections = changeSections(result.changes)
	const summary = bounded([compared, tally(result.changes), ...sections.summary], 'The summary')
	const text = sections.details.length === 0 ? undefined : bounded(sections.details, 'The details')
	return {
		name,
		conclusion: result.outcome === 'widening' ? 'neutral' : 'success',
		title: `${title}${suffix}`,
		summary,
		...(text === undefined ? {} : { text }),
	}
}

function comparedWith(environment: CheckRunEnvironment): string {
	const env = `\`${environment.env}\``
	const what = environment.publishedAt === null
		? `Compared with nothing: ${env} has published no access yet.`
		: `Compared with the access ${env} published on ${new Date(environment.publishedAt * 1000).toISOString().slice(0, 10)}.`
	return environment.deployedByMerge
		? what
		: `${what} This merge does not deploy ${env}; it is protected, so the check shows what its next deploy of this change would meet.`
}

function tally(changes: readonly AccessChangeDto[]): string {
	const of = (effect: AccessChangeDto['effect']) => changes.filter((change) => change.effect === effect).length
	const closer = changes.filter((change) => change.review === 'closer').length
	const parts = [`${of('widens')} widen`, `${of('narrows')} narrow`, `${of('neutral')} leave access unchanged`]
	return `**${parts.join(', ')}**${closer === 0 ? '' : `; ${closer} need${closer === 1 ? 's' : ''} closer review`}.`
}

/**
 * The summary leads with who gains access: the widening lines by caller group, as the approval page groups them, then
 * the widening lines about data and runtime, then every other line a reviewer must read the code behind. The details
 * hold the rest: the lines that narrow access or leave it unchanged.
 */
function changeSections(changes: readonly AccessChangeDto[]): { readonly summary: string[]; readonly details: string[] } {
	const view = approvalView(changes)
	const widens = (change: AccessChangeDto) => change.effect === 'widens'
	const ranked = (list: readonly AccessChangeDto[]) => [...list].sort((a, b) => changeRank(a) - changeRank(b))
	const block = (heading: string, lines: readonly AccessChangeDto[]) => [plain(heading), ...lines.map(bullet)].join('\n')
	const summary: string[] = []
	const callers = view.callers.flatMap((group) => {
		if (group.kind !== 'caller') return []
		const lines = ranked(group.rows.flatMap(rowChanges).filter(widens))
		return lines.length === 0 ? [] : [block(`#### ${callerGroupTitle(group.reach, group.mount, group.people)}`, lines)]
	})
	if (callers.length > 0) summary.push('### Who gains access', ...callers)
	const data = ranked([...view.data.flatMap((group) => group.rows.flatMap(rowChanges)), ...view.unsorted].filter(widens))
	if (data.length > 0) summary.push(block('### Data and runtime', data))
	const closer = ranked(changes.filter((change) => !widens(change) && change.review === 'closer'))
	if (closer.length > 0) summary.push(block('### Read the code behind these', closer))
	const rest = ranked(changes.filter((change) => !widens(change) && change.review !== 'closer'))
	return { summary, details: rest.length === 0 ? [] : [block('### Narrows access or leaves it unchanged', rest)] }
}

function bullet(change: AccessChangeDto): string {
	return `- ${change.review === 'closer' ? '**Closer review:** ' : ''}${quotations(change.line)}`
}

/** A `name`, or outside of one a text of the application in quotation marks, as the diff writes the description of a tool. */
const NAME_OR_QUOTATION = /(?<!\\)`[^`]+`|(?<![`\\])"(?:[^"\\]|\\.)*"(?!`)/g

/**
 * The line with each quotation as code. The reviewer approves the very text a model will read, and Markdown would show a
 * link without its address, an emphasis without its marks and an entity as another character. A line with a backtick that
 * belongs to neither stays text: that backtick could close the code of a quotation and let its HTML out.
 */
function quotations(line: string): string {
	if (line.replace(NAME_OR_QUOTATION, '').includes('`')) return plain(line)
	const fence = '`'.repeat(Math.max(0, ...[...line.matchAll(/`+/g)].map(([run]) => run.length)) + 1)
	let shown = ''
	let end = 0
	for (const match of line.matchAll(NAME_OR_QUOTATION)) {
		const [found] = match
		shown += plain(line.slice(end, match.index)) + (found.startsWith('"') ? `${fence}${oneLine(found)}${fence}` : plain(found))
		end = match.index + found.length
	}
	return shown + plain(line.slice(end))
}

/**
 * A line as one Markdown line that hides nothing after it: an application names its files and endpoints, and a line
 * break or an HTML tag (`<details>`, `<!--`) among them would swallow the lines a reviewer must see.
 */
function plain(text: string): string {
	return oneLine(text).replaceAll('<', '&lt;')
}

function oneLine(text: string): string {
	return text.replace(/[\r\n\u2028\u2029]+/g, ' ')
}

/** The blocks joined, cut at a whole line once they would pass `CHECK_RUN_OUTPUT_CHARS`, saying how many lines are left. */
function bounded(blocks: readonly string[], what: string): string {
	const lines = blocks.join('\n\n').split('\n')
	const kept: string[] = []
	let chars = 0
	for (const [index, line] of lines.entries()) {
		if (chars + line.length + 1 > CHECK_RUN_OUTPUT_CHARS) {
			const left = lines.slice(index).filter((rest) => rest.startsWith('- ')).length
			kept.push('', `${what} stops here: ${left} more line${left === 1 ? '' : 's'}. The console's approval page lists every line at deploy.`)
			break
		}
		kept.push(line)
		chars += line.length + 1
	}
	return kept.join('\n')
}
