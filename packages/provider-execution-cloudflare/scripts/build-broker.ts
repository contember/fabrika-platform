import { mkdir, writeFile } from 'node:fs/promises'
import { hash } from '../src/schemas'

const destination = new URL('../docker/dist/', import.meta.url)
await mkdir(destination, { recursive: true })
const result = await Bun.build({
	entrypoints: [new URL('../docker/broker.ts', import.meta.url).pathname],
	target: 'bun',
	minify: false,
	sourcemap: 'none',
})
if (!result.success || result.outputs.length !== 1) throw new Error('Broker compilation failed')
const output = result.outputs[0]
if (!output) throw new Error('Missing broker artifact')
const bytes = new Uint8Array(await output.arrayBuffer())
await writeFile(new URL('broker.js', destination), bytes)
await writeFile(new URL('broker.sha256', destination), `${await hash(bytes)}\n`)
console.info(await hash(bytes))
