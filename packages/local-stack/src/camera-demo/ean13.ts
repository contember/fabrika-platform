// EAN-13 symbology: the module patterns of each digit, its first digit's parity, and the check digit. The page decodes
// with it and the fake camera draws with it, so the two agree by construction.

/** Seven modules per digit, `1` a bar, in the left-hand odd-parity set (L). */
const L_CODES = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011']

/** The right-hand set (R) is L inverted; the left-hand even-parity set (G) is R reversed. */
const R_CODES = L_CODES.map((code) => [...code].map((bit) => (bit === '1' ? '0' : '1')).join(''))
const G_CODES = R_CODES.map((code) => [...code].reverse().join(''))

/** The parity of the six left digits (`L` or `G`) that encodes the first digit. */
const FIRST_DIGIT_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL']

/** The weighted sum of the first twelve digits, 1 and 3 alternating from the left. */
export function weightedSum(digits: readonly number[]): number {
	return digits.slice(0, 12).reduce((sum, digit, index) => sum + digit * (index % 2 === 0 ? 1 : 3), 0)
}

/** The 95 modules of a 13-digit code, `true` a bar. */
export function ean13Modules(code: string): boolean[] {
	const digits = [...code].map(Number)
	const parity = FIRST_DIGIT_PARITY[digits[0] ?? 0] ?? 'LLLLLL'
	const left = digits.slice(1, 7).map((digit, index) => (parity[index] === 'G' ? G_CODES : L_CODES)[digit] ?? '')
	const right = digits.slice(7).map((digit) => R_CODES[digit] ?? '')
	return ['101', ...left, '01010', ...right, '101'].join('').split('').map((bit) => bit === '1')
}

/** The run widths of each digit's pattern, starting with a space on the left and a bar on the right. */
function runsOf(code: string): number[] {
	const runs: number[] = []
	let previous = ''
	for (const bit of code) {
		if (bit === previous) runs[runs.length - 1] = (runs.at(-1) ?? 0) + 1
		else runs.push(1)
		previous = bit
	}
	return runs
}

const L_RUNS = L_CODES.map(runsOf)
const G_RUNS = G_CODES.map(runsOf)
const R_RUNS = R_CODES.map(runsOf)

/** The closest digit to four runs, by the summed distance of their widths in modules. */
function closest(runs: readonly number[], table: readonly number[][]): { digit: number; error: number } {
	const unit = runs.reduce((sum, run) => sum + run, 0) / 7
	let best = { digit: -1, error: Number.POSITIVE_INFINITY }
	for (const [digit, pattern] of table.entries()) {
		const error = pattern.reduce((sum, width, index) => sum + Math.abs((runs[index] ?? 0) / unit - width), 0)
		if (error < best.error) best = { digit, error }
	}
	return best
}

/** The runs of one row of luminance, the first a bar: alternate bar and space widths in pixels. */
function barRuns(row: readonly number[]): number[] {
	const threshold = (Math.min(...row) + Math.max(...row)) / 2
	const runs: number[] = []
	let bar: boolean | null = null
	for (const value of row) {
		const dark = value < threshold
		if (bar === null) {
			if (!dark) continue
			bar = true
			runs.push(1)
		} else if (dark === bar) {
			runs[runs.length - 1] = (runs.at(-1) ?? 0) + 1
		} else {
			bar = dark
			runs.push(1)
		}
	}
	return runs
}

/** The digits of an EAN-13 found in one row of luminance, check digit unverified, or null. */
export function decodeRow(row: readonly number[]): number[] | null {
	const runs = barRuns(row)
	// Guard (3 runs), six digits (24), middle guard (5), six digits (24), guard (3); a candidate starts on a bar.
	for (let start = 0; start + 59 <= runs.length; start += 2) {
		const window = runs.slice(start, start + 59)
		const unit = window.reduce((sum, run) => sum + run, 0) / 95
		const guards = [...window.slice(0, 3), ...window.slice(27, 32), ...window.slice(56)]
		if (guards.some((run) => run < unit * 0.5 || run > unit * 1.5)) continue
		const digits: number[] = []
		let parity = ''
		let failed = false
		for (let index = 0; index < 12 && !failed; index++) {
			const offset = index < 6 ? 3 + index * 4 : 32 + (index - 6) * 4
			const four = window.slice(offset, offset + 4)
			if (index < 6) {
				const l = closest(four, L_RUNS)
				const g = closest(four, G_RUNS)
				const pick = l.error <= g.error ? { ...l, set: 'L' } : { ...g, set: 'G' }
				failed = pick.error > 1.5
				digits.push(pick.digit)
				parity += pick.set
			} else {
				const r = closest(four, R_RUNS)
				failed = r.error > 1.5
				digits.push(r.digit)
			}
		}
		const first = FIRST_DIGIT_PARITY.indexOf(parity)
		if (!failed && first >= 0) return [first, ...digits]
	}
	return null
}
