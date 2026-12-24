/** An archive in the form Cloudflare's export has: stored entries, sizes and checksum after the data, ZIP64 records. */
export function exportZip(files: Record<string, string | Uint8Array>): Buffer {
	const parts: Buffer[] = []
	const directory: Buffer[] = []
	let offset = 0
	const add = (part: Buffer) => {
		parts.push(part)
		offset += part.length
	}
	for (const [name, content] of Object.entries(files)) {
		const data = Buffer.from(content)
		const crc = Bun.hash.crc32(data)
		const start = offset
		const local = Buffer.alloc(30)
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(45, 4)
		local.writeUInt16LE(0x8, 6)
		local.writeUInt32LE(0xffffffff, 18)
		local.writeUInt32LE(0xffffffff, 22)
		local.writeUInt16LE(Buffer.byteLength(name), 26)
		local.writeUInt16LE(20, 28)
		const extra = Buffer.alloc(20)
		extra.writeUInt16LE(1, 0)
		extra.writeUInt16LE(16, 2)
		add(Buffer.concat([local, Buffer.from(name), extra, data]))
		const descriptor = Buffer.alloc(24)
		descriptor.writeUInt32LE(0x08074b50, 0)
		descriptor.writeUInt32LE(crc, 4)
		descriptor.writeBigUInt64LE(BigInt(data.length), 8)
		descriptor.writeBigUInt64LE(BigInt(data.length), 16)
		add(descriptor)
		const central = Buffer.alloc(46)
		central.writeUInt32LE(0x02014b50, 0)
		central.writeUInt16LE(0x8, 8)
		central.writeUInt32LE(crc, 16)
		central.writeUInt32LE(0xffffffff, 20)
		central.writeUInt32LE(0xffffffff, 24)
		central.writeUInt16LE(Buffer.byteLength(name), 28)
		central.writeUInt16LE(28, 30)
		central.writeUInt32LE(0xffffffff, 42)
		const sizes = Buffer.alloc(28)
		sizes.writeUInt16LE(1, 0)
		sizes.writeUInt16LE(24, 2)
		sizes.writeBigUInt64LE(BigInt(data.length), 4)
		sizes.writeBigUInt64LE(BigInt(data.length), 12)
		sizes.writeBigUInt64LE(BigInt(start), 20)
		directory.push(central, Buffer.from(name), sizes)
	}
	const start = offset
	add(Buffer.concat(directory))
	const count = BigInt(Object.keys(files).length)
	const end64 = Buffer.alloc(56)
	end64.writeUInt32LE(0x06064b50, 0)
	end64.writeBigUInt64LE(44n, 4)
	end64.writeBigUInt64LE(count, 24)
	end64.writeBigUInt64LE(count, 32)
	end64.writeBigUInt64LE(BigInt(offset - start), 40)
	end64.writeBigUInt64LE(BigInt(start), 48)
	const locator = Buffer.alloc(20)
	locator.writeUInt32LE(0x07064b50, 0)
	locator.writeBigUInt64LE(BigInt(offset), 8)
	locator.writeUInt32LE(1, 16)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.fill(0xff, 4, 20)
	add(Buffer.concat([end64, locator, end]))
	return Buffer.concat(parts)
}
