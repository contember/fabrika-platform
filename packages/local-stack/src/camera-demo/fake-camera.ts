// Writes a Y4M video of an EAN-13 barcode for Chrome's fake capture device
// (`--use-file-for-fake-video-capture=<file>`), which loops it as the camera's live video.
//
//   bun packages/local-stack/src/camera-demo/fake-camera.ts <out.y4m> [code]

import { writeFileSync } from 'node:fs'
import { ean13Modules } from './ean13'

const WIDTH = 640
const HEIGHT = 480
const MODULE = 4
const FRAMES = 30

const [out, code = '4006381333931'] = process.argv.slice(2)
if (out === undefined || !/^\d{13}$/.test(code)) {
	console.error('usage: fake-camera.ts <out.y4m> [13-digit code]')
	process.exit(2)
}

const modules = ean13Modules(code)
const left = Math.floor((WIDTH - modules.length * MODULE) / 2)
const luma = new Uint8Array(WIDTH * HEIGHT)
for (let y = 0; y < HEIGHT; y++) {
	for (let x = 0; x < WIDTH; x++) {
		const module = Math.floor((x - left) / MODULE)
		const bar = y > 120 && y < 360 && module >= 0 && module < modules.length && modules[module] === true
		// A label on a grey desk: the code on white, the light falling off towards the edges.
		const onLabel = x > left - 40 && x < left + modules.length * MODULE + 40 && y > 100 && y < 380
		luma[y * WIDTH + x] = bar ? 30 : onLabel ? 225 - Math.round(Math.abs(x - WIDTH / 2) / 16) : 120
	}
}
const chroma = new Uint8Array((WIDTH / 2) * (HEIGHT / 2)).fill(128)
const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, chroma, chroma])
const header = Buffer.from(`YUV4MPEG2 W${WIDTH} H${HEIGHT} F30:1 Ip A1:1 C420jpeg\n`)
writeFileSync(out, Buffer.concat([header, ...Array.from({ length: FRAMES }, () => frame)]))
console.info(`${out}: ${WIDTH}x${HEIGHT}, EAN-13 ${code}`)
