// The page: live camera video, an EAN-13 read from its frames, the check digit computed in WebAssembly. Each step says
// what the browser allowed, so the page shows the policy the proxy sent.

import { CHECK_DIGIT_WASM } from '../check-digit-wasm'
import { decodeRow, weightedSum } from '../ean13'

const status = element('status')
const result = element('result')
const policy = element('policy')
const video = document.querySelector('video')
const canvas = document.createElement('canvas')

function element(id: string): HTMLElement {
	const found = document.getElementById(id)
	if (found === null) throw new Error(`#${id} is missing`)
	return found
}

function line(target: HTMLElement, text: string, ok: boolean): void {
	const item = document.createElement('li')
	item.textContent = `${ok ? '✓' : '✗'} ${text}`
	item.className = ok ? 'ok' : 'refused'
	target.append(item)
}

/** What Chrome's `document.featurePolicy` says of a feature on this page; null where the browser has no such API. */
function policyAllows(feature: string): boolean | null {
	const reader: unknown = Reflect.get(document, 'featurePolicy')
	if (typeof reader !== 'object' || reader === null) return null
	const allowsFeature: unknown = Reflect.get(reader, 'allowsFeature')
	return typeof allowsFeature === 'function' ? Boolean(Reflect.apply(allowsFeature, reader, [feature])) : null
}

/** The check digit from WebAssembly, or null when the CSP refuses to compile it. */
async function wasmCheckDigit(): Promise<((sum: number) => number) | null> {
	try {
		const { instance } = await WebAssembly.instantiate(CHECK_DIGIT_WASM)
		const check = instance.exports['check']
		return typeof check === 'function' ? (sum: number) => Number(check(sum)) : null
	} catch {
		return null
	}
}

/** The middle rows of a frame, each as luminance, top to bottom. */
function rowsOf(frame: HTMLVideoElement): number[][] {
	canvas.width = frame.videoWidth
	canvas.height = frame.videoHeight
	const context = canvas.getContext('2d', { willReadFrequently: true })
	if (context === null || canvas.width === 0) return []
	context.drawImage(frame, 0, 0)
	const rows: number[][] = []
	for (let step = 1; step < 10; step++) {
		const y = Math.floor((canvas.height * step) / 10)
		const { data } = context.getImageData(0, y, canvas.width, 1)
		const row: number[] = []
		for (let x = 0; x < data.length; x += 4) row.push(0.299 * (data[x] ?? 0) + 0.587 * (data[x + 1] ?? 0) + 0.114 * (data[x + 2] ?? 0))
		rows.push(row)
	}
	return rows
}

async function main(): Promise<void> {
	const allowed = policyAllows('camera')
	line(policy, `Permissions-Policy allows the camera here: ${allowed === null ? 'unknown' : allowed ? 'yes' : 'no'}`, allowed === true)
	const check = await wasmCheckDigit()
	line(policy, check === null ? 'WebAssembly refused by the CSP' : "WebAssembly compiled (script-src 'wasm-unsafe-eval')", check !== null)
	if (video === null) return
	let stream: MediaStream
	try {
		stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
	} catch (error) {
		line(status, `camera refused: ${error instanceof DOMException ? error.name : 'unknown error'}`, false)
		return
	}
	video.srcObject = stream
	await video.play()
	const settings = stream.getVideoTracks()[0]?.getSettings()
	line(status, `live video ${settings?.width ?? '?'}×${settings?.height ?? '?'}`, true)
	const started = performance.now()
	const scan = (): void => {
		for (const row of rowsOf(video)) {
			const digits = decodeRow(row)
			if (digits === null) continue
			const expected = check === null ? (10 - (weightedSum(digits) % 10)) % 10 : check(weightedSum(digits))
			if (expected !== digits[12]) continue
			result.textContent = digits.join('')
			line(
				status,
				`EAN-13 ${digits.join('')} read in ${Math.round(performance.now() - started)} ms, check digit ${expected} from ${
					check === null ? 'JavaScript' : 'WebAssembly'
				}`,
				true,
			)
			document.body.dataset['scanned'] = digits.join('')
			return
		}
		requestAnimationFrame(scan)
	}
	requestAnimationFrame(scan)
}

void main()
