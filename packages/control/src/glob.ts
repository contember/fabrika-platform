// A path glob both runtimes evaluate alike: workerd has no `Bun.Glob`, and a Zerops console and a Cloudflare one must
// answer an agent's search the same way. The syntax is `Bun.Glob`'s, and `__tests__/glob.test.ts` checks this against
// it on `/`-separated patterns; only contrived forms (`***`, `**` beside a brace) may differ. It runs as an NFA, so time
// stays linear in the path for any pattern, where a regular expression built from a glob can backtrack.

/** Brace alternatives a glob may expand to; `{a,b}` repeated multiplies them, and every one is matched. */
export const GLOB_MAX_ALTERNATIVES = 256

type Step =
	| { readonly kind: 'char'; readonly char: string }
	| { readonly kind: 'any' }
	| { readonly kind: 'star' }
	/** `**` as a whole segment at the end: anything, `/` included. */
	| { readonly kind: 'rest' }
	/** `**` as a whole segment before a `/`: zero or more whole directories. */
	| { readonly kind: 'directories' }
	| { readonly kind: 'class'; readonly negated: boolean; readonly ranges: readonly (readonly [string, string])[] }

/** A compiled glob, or null when its braces expand to more than `GLOB_MAX_ALTERNATIVES` alternatives. */
export function compileGlob(pattern: string): ((path: string) => boolean) | null {
	let negations = 0
	while (pattern[negations] === '!') negations++
	const alternatives = expandBraces(pattern.slice(negations))
	if (alternatives === null) return null
	const programs = alternatives.map(compileSteps)
	const negated = negations % 2 === 1
	return (path) => programs.some((steps) => run(steps, path)) !== negated
}

/** The end of the bracket expression opening at `start`, or -1 when it is unterminated (then `[` is a literal). */
function classEnd(pattern: string, start: number): number {
	let index = start + 1
	if (pattern[index] === '!' || pattern[index] === '^') index++
	if (pattern[index] === ']') index++
	for (; index < pattern.length; index++) {
		if (pattern[index] === '\\') index++
		else if (pattern[index] === ']') return index
	}
	return -1
}

/** The end of the brace group opening at `start` and the offsets of its top-level commas, or null when unterminated. */
function braceGroup(pattern: string, start: number): { readonly end: number; readonly commas: readonly number[] } | null {
	const commas: number[] = []
	let depth = 0
	for (let index = start + 1; index < pattern.length; index++) {
		const char = pattern[index]
		if (char === '\\') index++
		else if (char === '[') {
			const end = classEnd(pattern, index)
			if (end !== -1) index = end
		} else if (char === '{') depth++
		else if (char === '}') {
			if (depth === 0) return { end: index, commas }
			depth--
		} else if (char === ',' && depth === 0) commas.push(index)
	}
	return null
}

/** Every pattern the first-level braces of `pattern` stand for, nested ones expanded too; null past the bound. */
function expandBraces(pattern: string): string[] | null {
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index]
		if (char === '\\') {
			index++
			continue
		}
		if (char === '[') {
			const end = classEnd(pattern, index)
			if (end !== -1) index = end
			continue
		}
		if (char !== '{') continue
		const group = braceGroup(pattern, index)
		if (group === null) continue
		const head = pattern.slice(0, index)
		const tail = pattern.slice(group.end + 1)
		const bounds = [index, ...group.commas, group.end]
		const expanded: string[] = []
		for (let option = 0; option + 1 < bounds.length; option++) {
			const from = bounds[option]
			const to = bounds[option + 1]
			if (from === undefined || to === undefined) continue
			const rest = expandBraces(`${pattern.slice(from + 1, to)}${tail}`)
			if (rest === null) return null
			for (const alternative of rest) expanded.push(`${head}${alternative}`)
			if (expanded.length > GLOB_MAX_ALTERNATIVES) return null
		}
		return expanded
	}
	return [pattern]
}

function compileSteps(pattern: string): Step[] {
	const steps: Step[] = []
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index]
		if (char === '\\' && index + 1 < pattern.length) {
			index++
			steps.push({ kind: 'char', char: pattern[index] ?? '' })
		} else if (char === '?') {
			steps.push({ kind: 'any' })
		} else if (char === '*') {
			let end = index
			while (pattern[end + 1] === '*') end++
			const segmentStart = index === 0 || pattern[index - 1] === '/'
			const next = pattern[end + 1]
			if (end > index && segmentStart && next === undefined) steps.push({ kind: 'rest' })
			else if (end > index && segmentStart && next === '/') {
				steps.push({ kind: 'directories' })
				end++
			} else steps.push({ kind: 'star' })
			index = end
		} else if (char === '[' && classEnd(pattern, index) !== -1) {
			const end = classEnd(pattern, index)
			steps.push(bracketClass(pattern.slice(index + 1, end)))
			index = end
		} else {
			steps.push({ kind: 'char', char: char ?? '' })
		}
	}
	return steps
}

function bracketClass(body: string): Step {
	const negated = body.startsWith('!') || body.startsWith('^')
	const members: string[] = []
	for (let index = negated ? 1 : 0; index < body.length; index++) {
		if (body[index] === '\\') index++
		members.push(body[index] ?? '')
	}
	const ranges: [string, string][] = []
	for (let index = 0; index < members.length; index++) {
		const low = members[index] ?? ''
		const high = members[index + 2]
		if (members[index + 1] === '-' && high !== undefined) {
			ranges.push([low, high])
			index += 2
		} else ranges.push([low, low])
	}
	return { kind: 'class', negated, ranges }
}

/**
 * The NFA over `steps`: state `i` waits at step `i`, `steps.length` accepts. A `directories` step owns a second state,
 * `steps.length + 1 + i`, for being inside the directories it skips, so leaving them needs a `/`.
 */
function run(steps: readonly Step[], path: string): boolean {
	const accept = steps.length
	const inside = (index: number) => accept + 1 + index
	const close = (states: Set<number>): Set<number> => {
		const pending = [...states]
		for (let state = pending.pop(); state !== undefined; state = pending.pop()) {
			const step = steps[state]
			if (step === undefined) continue
			const follow = step.kind === 'star' || step.kind === 'rest'
				? [state + 1]
				: step.kind === 'directories'
				? [state + 1, inside(state)]
				: []
			for (const next of follow) {
				if (!states.has(next)) {
					states.add(next)
					pending.push(next)
				}
			}
		}
		return states
	}
	let current = close(new Set([0]))
	for (const char of path) {
		const next = new Set<number>()
		for (const state of current) {
			if (state > accept) {
				// Inside a `directories` step: any character stays, and a `/` may end the skipped directories.
				next.add(state)
				if (char === '/') next.add(state - accept)
				continue
			}
			const step = steps[state]
			if (step === undefined) continue
			if (step.kind === 'char' ? step.char === char : step.kind === 'any' ? char !== '/' : step.kind === 'class' ? inClass(step, char) : false) {
				next.add(state + 1)
			} else if ((step.kind === 'star' && char !== '/') || step.kind === 'rest') {
				next.add(state)
			}
		}
		if (next.size === 0) return false
		current = close(next)
	}
	return current.has(accept)
}

function inClass(step: Extract<Step, { kind: 'class' }>, char: string): boolean {
	return step.ranges.some(([low, high]) => low <= char && char <= high) !== step.negated
}
