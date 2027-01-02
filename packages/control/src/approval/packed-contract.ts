// The packed form of a stored contract, for one that fits its row neither plain nor in the shared encoding: the shared
// encoding as canonical JSON, compressed with gzip, in base64. The approved snapshot of an environment is one text in one
// row, and the shared encoding still writes everything that is not a schema in full for each procedure, so an application
// with many of them outgrows the row; that text repeats itself.

import { type ContractArtifact, encodedArtifactJson } from '@fabrika/auth-core'
import { gunzipSync, gzipSync } from 'node:zlib'
import { z } from 'zod'

/**
 * The `encoding` of a packed contract. A Control from before it reads every value with an `encoding` as the shared
 * encoding, whose schema admits only its own name, so it refuses this one rather than read another contract out of it.
 */
export const PACKED_ENCODING = 'shared-shapes-gzip'

/**
 * The ceiling of the text a packed contract holds, in UTF-8 bytes: a small row must not unpack into more than a Worker's
 * isolate can parse. Decompression stops there, and a contract over it is refused before it is stored.
 */
export const UNPACKED_CONTRACT_BYTES = 4 * 1024 * 1024

const packedContractSchema = z.object({ encoding: z.literal(PACKED_ENCODING), data: z.string() }).strict()

export type PackedContract = z.infer<typeof packedContractSchema>

/** A stored packed contract cannot be unpacked. The message holds nothing of the stored value. */
export class PackedContractUnreadable extends Error {
	override readonly name = 'PackedContractUnreadable'

	constructor(reason: string) {
		super(`the stored contract cannot be unpacked: ${reason}`)
	}
}

/** The packed form of the artifact, or null when its text is over `UNPACKED_CONTRACT_BYTES`. */
export function packContract(contract: ContractArtifact): PackedContract | null {
	const text = new TextEncoder().encode(encodedArtifactJson(contract))
	if (text.byteLength > UNPACKED_CONTRACT_BYTES) return null
	return { encoding: PACKED_ENCODING, data: gzipSync(text).toString('base64') }
}

export function isPackedContract(value: unknown): boolean {
	return typeof value === 'object' && value !== null && 'encoding' in value && value.encoding === PACKED_ENCODING
}

/** The shared encoding a packed contract holds, as parsed JSON; `parseEncodedArtifact` reads it. */
export function unpackContract(value: unknown): unknown {
	const packed = packedContractSchema.safeParse(value)
	if (!packed.success) throw new PackedContractUnreadable('it is not a packed contract')
	const bytes = unpackedBytes(packed.data.data)
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} catch {
		throw new PackedContractUnreadable('its content is not JSON')
	}
}

/** gzip carries the checksum and the length of the text, so a changed or cut value fails here. */
function unpackedBytes(data: string): Uint8Array {
	try {
		return gunzipSync(Buffer.from(data, 'base64'), { maxOutputLength: UNPACKED_CONTRACT_BYTES })
	} catch (error) {
		// Bun and workerd throw a RangeError at `maxOutputLength` and a plain Error on bad data; workerd's `code` depends on its version.
		if (error instanceof RangeError) {
			throw new PackedContractUnreadable(`it holds more than ${UNPACKED_CONTRACT_BYTES} bytes`)
		}
		throw new PackedContractUnreadable('its data is damaged')
	}
}
