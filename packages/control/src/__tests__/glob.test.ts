import { describe, expect, test } from 'bun:test'
import { compileGlob } from '../glob'

/** What `Bun.Glob`, the matcher the Bun console used before, answers; the oracle this one must agree with. */
const bunMatch = (pattern: string, path: string): boolean => new Bun.Glob(pattern).match(path)

const match = (pattern: string, path: string): boolean => compileGlob(pattern).matches(path)

const EDGES: readonly (readonly [string, string])[] = [
	['*', '.env'],
	['*', 'a/b'],
	['**', '.env'],
	['**', 'a/.b/c'],
	['src/**/*.ts', 'src/a.ts'],
	['src/**/*.ts', 'src/x/y/a.ts'],
	['src/**/*.ts', 'src/x/y/a.tsx'],
	['src/**', 'src'],
	['src/**', 'src/a/b'],
	['**/a', 'a'],
	['**/a', 'x/y/a'],
	['**/a', 'xa'],
	['a**b', 'axxb'],
	['a**b', 'ax/xb'],
	['a/**b', 'a/x/xb'],
	['**.ts', 'a/b.ts'],
	['?', 'a'],
	['?', '/'],
	['[ab]', 'a'],
	['[!ab]', 'c'],
	['[^ab]', 'a'],
	['[a-c]', 'b'],
	['[a-]', '-'],
	['[a\\-c]', '-'],
	['[a\\-c]', 'b'],
	['😀', '😀'],
	['*😀', 'a😀'],
	['[😀]', '😀'],
	['?', '😀'],
	['!**/*.test.ts', 'src/a.test.ts'],
	['!**/*.test.ts', 'src/a.ts'],
	['[]a]', ']'],
	['[!]a]', 'b'],
	['[\\]]', ']'],
	['[/]', '/'],
	['[]', ''],
	['[', '['],
	['{a,b}', 'b'],
	['{a,b/c}', 'b/c'],
	['{a,{b,c}}', 'c'],
	['*.{ts,tsx}', 'x.tsx'],
	['a{,b}', 'a'],
	['{}', ''],
	['{a}', 'a'],
	['{a,b', '{a,b'],
	['\\{a,b}', '{a,b}'],
	['!*.ts', 'a.js'],
	['!*.ts', 'a.ts'],
	['!!a', 'a'],
	['\\*', '*'],
	['\\*', 'a'],
	['a', 'A'],
	['/a', 'a'],
	['a/', 'a'],
	['a//b', 'a/b'],
	['src/**/**/a', 'src/a'],
	['**/', 'a/'],
	// A `**` inside braces is a whole segment when the group's own neighbours are `/` or the pattern's ends.
	['{**/*.ts,**/*.tsx}', 'a/b/c.tsx'],
	['{**/*.ts,**/*.tsx}', 'c.ts'],
	['{src/**,lib/**}', 'src/a/b'],
	['a/{**,b}/c', 'a/x/y/c'],
	['a/{**,b}/c', 'a/c'],
	['src/{**/*.ts,*.md}', 'src/x/y/z.ts'],
	['x/{c,**}', 'x/y/z'],
	['{a,{**,b}}/c', 'x/y/c'],
	['{,a}**/b', 'x/b'],
	['{,a}**/b', 'b'],
	['{a/,}**/b', 'a/x/y/b'],
	['a/**{,/b}', 'a/x/y'],
	['a/**{/b,}', 'a/x/b'],
]

/** A seeded xorshift32, so a disagreement names a case that reproduces. */
function prng(seed: number): () => number {
	let state = seed >>> 0 || 1
	return () => {
		state ^= state << 13
		state ^= state >>> 17
		state ^= state << 5
		state >>>= 0
		return state / 4294967296
	}
}

describe('compileGlob', () => {
	test("agrees with Bun.Glob on the syntax's edge cases", () => {
		for (const [pattern, path] of EDGES) {
			expect({ pattern, path, match: match(pattern, path) }).toEqual({ pattern, path, match: bunMatch(pattern, path) })
		}
	})

	test('agrees with Bun.Glob on generated patterns and paths', () => {
		const random = prng(20261201)
		const pick = <T>(items: readonly T[]): T => {
			const item = items[Math.floor(random() * items.length)]
			if (item === undefined) throw new Error('empty choice')
			return item
		}
		const count = (low: number, high: number) => low + Math.floor(random() * (high - low + 1))
		const parts = ['a', 'b', '.', '.a', '*', '?', '[ab]', '[!a]', '[a-b]', '{a,b}', '{a,b/a}', '{,a}', '\\*']
		const braced = ['{**/a,b}', '{a/**,b}', '{**,b}', '{**/*.a,**/b}', '{a,b/**}']
		// Patterns as a person writes them: `/`-separated segments, each `**`, a braced group, or a run of the other forms.
		const segment = () => random() < 0.15 ? pick(braced) : random() < 0.2 ? '**' : Array.from({ length: count(1, 3) }, () => pick(parts)).join('')
		// A tree entry's path has no empty segment, so neither does a generated one.
		const name = () => Array.from({ length: count(1, 3) }, () => pick(['a', 'b', '.', '*'])).join('')
		for (let round = 0; round < 20_000; round++) {
			const pattern = `${random() < 0.1 ? '!' : ''}${Array.from({ length: count(1, 4) }, segment).join('/')}`
			const path = Array.from({ length: count(1, 4) }, name).join('/')
			expect({ pattern, path, match: match(pattern, path) }).toEqual({ pattern, path, match: bunMatch(pattern, path) })
		}
	})

	test('a pattern built to multiply its states stops matching and says so, instead of holding the CPU', () => {
		const random = prng(7)
		// Every path is a fresh string of a and b, so each character may need a new DFA state.
		const paths = Array.from({ length: 5_000 }, () => Array.from({ length: 40 }, () => (random() < 0.5 ? 'a' : 'b')).join(''))
		const glob = compileGlob(`*a${'?'.repeat(24)}`)
		const started = performance.now()
		for (const path of paths) {
			const answered = !glob.exhausted()
			const matched = glob.matches(path)
			if (answered && !glob.exhausted()) expect(matched).toBe(bunMatch(`*a${'?'.repeat(24)}`, path))
		}
		expect(glob.exhausted()).toBe(true)
		expect(performance.now() - started).toBeLessThan(2_000)
	})

	test('braces cost one automaton, not one per alternative', () => {
		const pattern = `${'{**/*,**/?}'.repeat(8)}${'**/*?*?*?*?*?'.repeat(8)}`
		const random = prng(11)
		const name = () => Array.from({ length: 1 + Math.floor(random() * 10) }, () => 'abcdefghij.'[Math.floor(random() * 11)]).join('')
		const paths = Array.from({ length: 20_000 }, () => Array.from({ length: 1 + Math.floor(random() * 6) }, name).join('/'))
		const glob = compileGlob(pattern)
		const started = performance.now()
		for (const path of paths) glob.matches(path)
		// Time alone: the oracle tests above own correctness, and this pattern matches none of these paths.
		expect(performance.now() - started).toBeLessThan(2_000)
	})

	test('an ordinary pattern over a large tree stays within its budget', () => {
		const random = prng(13)
		const segment = () => ['src', 'lib', 'test', 'components', 'utils', 'index', 'a.ts', 'b.tsx', 'README.md'][Math.floor(random() * 9)]
		const paths = Array.from({ length: 100_000 }, () => Array.from({ length: 1 + Math.floor(random() * 6) }, segment).join('/'))
		for (const pattern of ['src/**/*.{ts,tsx}', '**/README.md', '!**/test/**']) {
			const glob = compileGlob(pattern)
			const answers = paths.map((path) => glob.matches(path))
			expect({ pattern, exhausted: glob.exhausted() }).toEqual({ pattern, exhausted: false })
			expect(answers).toEqual(paths.map((path) => bunMatch(pattern, path)))
		}
	})

	test('stays linear where a regular expression would backtrack', () => {
		const glob = compileGlob(`${'*a'.repeat(40)}b`)
		const started = performance.now()
		expect(glob.matches('a'.repeat(5_000))).toBe(false)
		expect(performance.now() - started).toBeLessThan(1_000)
	})
})
