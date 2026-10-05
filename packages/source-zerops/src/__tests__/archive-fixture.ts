export async function gitTar(files: readonly { path: string; content: string }[], commitSha: string): Promise<Uint8Array<ArrayBuffer>> {
	const payload = `comment=${commitSha}\n`
	let length = payload.length + 3
	while (`${length} ${payload}`.length !== length) length = `${length} ${payload}`.length
	const pax = new TextEncoder().encode(`${length} ${payload}`)
	const entries = files.map(file => ({ path: `root/${file.path}`, bytes: new TextEncoder().encode(file.content) }))
	const tar = new Uint8Array(1024 + entries.reduce((size, file) => size + 512 + Math.ceil(file.bytes.length / 512) * 512, 1024))
	tar.set(tarHeader('pax_global_header', pax.length, 'g'))
	tar.set(pax, 512)
	let offset = 1024
	for (const file of entries) {
		tar.set(tarHeader(file.path, file.bytes.length, '0'), offset)
		tar.set(file.bytes, offset + 512)
		offset += 512 + Math.ceil(file.bytes.length / 512) * 512
	}
	return new Uint8Array(await new Response(new Blob([tar]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
}

function tarHeader(path: string, size: number, type: 'g' | '0'): Uint8Array<ArrayBuffer> {
	const header = new Uint8Array(512)
	const write = (offset: number, value: string) => header.set(new TextEncoder().encode(value), offset)
	write(0, path)
	write(100, '0000644\0')
	write(108, '0000000\0')
	write(116, '0000000\0')
	write(124, size.toString(8).padStart(11, '0'))
	write(136, '00000000000\0')
	header.fill(32, 148, 156)
	header[156] = type.charCodeAt(0)
	write(257, 'ustar\0')
	write(263, '00')
	write(148, header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ')
	return header
}
