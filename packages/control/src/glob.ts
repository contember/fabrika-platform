// A path glob both runtimes evaluate alike: workerd has no `Bun.Glob`, and a Zerops console and a Cloudflare one must
// answer an agent's search the same way. The syntax is `Bun.Glob`'s, and `__tests__/glob.test.ts` checks this against
// it on `/`-separated patterns; only contrived forms (`***`, `**` beside a brace) may differ. The pattern compiles to one
// NFA, braces included, and paths run through a DFA built lazily from it and shared by every path. A pattern whose DFA
// needs more than `GLOB_MAX_TRANSITIONS` transitions stops matching and says so, so no pattern can hold the CPU.

/** DFA transitions one glob may compute across all its paths; an ordinary pattern needs a few hundred. */
export const GLOB_MAX_TRANSITIONS = 8_192

export interface Glob {
	/** Whether `path` matches; false for every later path once the glob is `exhausted`. */
	readonly matches: (path: string) => boolean
	/** Whether a path went unanswered because the glob ran out of transitions. */
	readonly exhausted: () => boolean
}

interface NfaState {
	readonly edges: { readonly test: (char: string) => boolean; readonly to: number }[]
	readonly epsilon: number[]
}

interface DfaState {
	readonly ids: readonly number[]
	readonly accepting: boolean
	readonly next: Map<string, DfaState>
}

const notSlash = (char: string): boolean => char !== '/'
const anyChar = (): boolean => true
const isSlash = (char: string): boolean => char === '/'

export function compileGlob(pattern: string): Glob {
	let negations = 0
	while (pattern[negations] === '!') negations++
	const negated = negations % 2 === 1
	// Code points, as the path is read, so a character outside the BMP is one character in both.
	const chars = [...pattern.slice(negations)]
	const nfa: NfaState[] = []
	const add = (): number => nfa.push({ edges: [], epsilon: [] }) - 1
	const accept = add()
	const start = compileSequence(chars, 0, chars.length, accept, nfa, add)

	const closure = (seeds: readonly number[]): number[] => {
		const reached = new Set(seeds)
		const pending = [...seeds]
		for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
			for (const next of nfa[id]?.epsilon ?? []) {
				if (!reached.has(next)) {
					reached.add(next)
					pending.push(next)
				}
			}
		}
		return [...reached].sort((a, b) => a - b)
	}
	const states = new Map<string, DfaState>()
	const intern = (ids: number[]): DfaState => {
		const key = ids.join(',')
		const existing = states.get(key)
		if (existing !== undefined) return existing
		const state = { ids, accepting: ids.includes(accept), next: new Map<string, DfaState>() }
		states.set(key, state)
		return state
	}
	const initial = intern(closure([start]))
	let transitions = 0
	let exhausted = false

	const matches = (path: string): boolean => {
		if (exhausted) return false
		let state = initial
		for (const char of path) {
			let next = state.next.get(char)
			if (next === undefined) {
				if (transitions >= GLOB_MAX_TRANSITIONS) {
					exhausted = true
					return false
				}
				transitions++
				const seeds: number[] = []
				for (const id of state.ids) {
					for (const edge of nfa[id]?.edges ?? []) if (edge.test(char)) seeds.push(edge.to)
				}
				next = intern(closure(seeds))
				state.next.set(char, next)
			}
			state = next
			if (state.ids.length === 0) break
		}
		return state.accepting !== negated
	}
	return { matches, exhausted: () => exhausted }
}

/** The NFA for `chars[from, to)` followed by state `next`; returns its entry state. */
function compileSequence(chars: readonly string[], from: number, to: number, next: number, nfa: NfaState[], add: () => number): number {
	const builders: ((continuation: number) => number)[] = []
	const edge = (test: (char: string) => boolean) => (continuation: number): number => {
		const state = add()
		nfa[state]?.edges.push({ test, to: continuation })
		return state
	}
	for (let index = from; index < to; index++) {
		const char = chars[index] ?? ''
		if (char === '\\' && index + 1 < to) {
			index++
			const literal = chars[index]
			builders.push(edge((candidate) => candidate === literal))
		} else if (char === '?') {
			builders.push(edge(notSlash))
		} else if (char === '*') {
			let end = index
			while (chars[end + 1] === '*' && end + 1 < to) end++
			const globstar = end === index + 1 && (index === 0 || chars[index - 1] === '/') && (end + 1 === chars.length || chars[end + 1] === '/')
			if (globstar && end + 1 === chars.length) {
				builders.push(loop(anyChar, nfa, add))
			} else if (globstar) {
				builders.push((continuation) => {
					// Zero or more whole directories: anything, then a `/` that ends them.
					const inside = add()
					nfa[inside]?.edges.push({ test: anyChar, to: inside }, { test: isSlash, to: continuation })
					const entry = add()
					nfa[entry]?.epsilon.push(continuation, inside)
					return entry
				})
				end++
			} else {
				builders.push(loop(notSlash, nfa, add))
			}
			index = end
		} else if (char === '[' && classEnd(chars, index, to) !== -1) {
			const end = classEnd(chars, index, to)
			builders.push(edge(bracketClass(chars.slice(index + 1, end))))
			index = end
		} else if (char === '{' && braceGroup(chars, index, to) !== null) {
			const group = braceGroup(chars, index, to)
			if (group === null) continue
			const bounds = [index, ...group.commas, group.end]
			builders.push((continuation) => {
				const entry = add()
				for (let option = 0; option + 1 < bounds.length; option++) {
					const start = (bounds[option] ?? 0) + 1
					const end = bounds[option + 1] ?? start
					nfa[entry]?.epsilon.push(compileSequence(chars, start, end, continuation, nfa, add))
				}
				return entry
			})
			index = group.end
		} else {
			builders.push(edge((candidate) => candidate === char))
		}
	}
	let entry = next
	for (let index = builders.length - 1; index >= 0; index--) entry = builders[index]?.(entry) ?? entry
	return entry
}

/** A state that consumes any number of characters passing `test`, then goes on. */
function loop(test: (char: string) => boolean, nfa: NfaState[], add: () => number) {
	return (continuation: number): number => {
		const state = add()
		nfa[state]?.edges.push({ test, to: state })
		nfa[state]?.epsilon.push(continuation)
		return state
	}
}

/** The end of the bracket expression opening at `start`, or -1 when it is unterminated (then `[` is a literal). */
function classEnd(chars: readonly string[], start: number, to: number): number {
	let index = start + 1
	if (chars[index] === '!' || chars[index] === '^') index++
	if (chars[index] === ']') index++
	for (; index < to; index++) {
		if (chars[index] === '\\') index++
		else if (chars[index] === ']') return index
	}
	return -1
}

/** The end of the brace group opening at `start` and its top-level commas, or null when unterminated. */
function braceGroup(chars: readonly string[], start: number, to: number): { readonly end: number; readonly commas: readonly number[] } | null {
	const commas: number[] = []
	let depth = 0
	for (let index = start + 1; index < to; index++) {
		const char = chars[index]
		if (char === '\\') index++
		else if (char === '[') {
			const end = classEnd(chars, index, to)
			if (end !== -1) index = end
		} else if (char === '{') depth++
		else if (char === '}') {
			if (depth === 0) return { end: index, commas }
			depth--
		} else if (char === ',' && depth === 0) commas.push(index)
	}
	return null
}

/** A bracket expression's body: members, `a-z` ranges, a leading `!` or `^` negating; `\` makes the next a member. */
function bracketClass(body: readonly string[]): (char: string) => boolean {
	const negated = body[0] === '!' || body[0] === '^'
	const members: { readonly char: string; readonly escaped: boolean }[] = []
	for (let index = negated ? 1 : 0; index < body.length; index++) {
		const escaped = body[index] === '\\' && index + 1 < body.length
		if (escaped) index++
		members.push({ char: body[index] ?? '', escaped })
	}
	const ranges: (readonly [string, string])[] = []
	for (let index = 0; index < members.length; index++) {
		const low = members[index]?.char ?? ''
		const dash = members[index + 1]
		const high = members[index + 2]
		if (dash !== undefined && dash.char === '-' && !dash.escaped && high !== undefined) {
			ranges.push([low, high.char])
			index += 2
		} else ranges.push([low, low])
	}
	return (char) => ranges.some(([low, high]) => low <= char && char <= high) !== negated
}
