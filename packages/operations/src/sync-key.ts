// The private endpoints Control calls with the sync key: the key's check and their error answer.

/** Whether the bearer is the sync key, compared in constant time over the hashes. */
export async function validBearer(header: string | null, expected: string): Promise<boolean> {
	if (expected.length < 32 || header === null || !header.startsWith('Bearer ')) return false
	const supplied = header.slice('Bearer '.length)
	if (supplied.length === 0) return false
	const [left, right] = await Promise.all([sha256(supplied), sha256(expected)])
	let difference = left.length ^ right.length
	const length = Math.max(left.length, right.length)
	for (let index = 0; index < length; index++) {
		difference |= (left[index] ?? 0) ^ (right[index] ?? 0)
	}
	return difference === 0
}

async function sha256(value: string): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
}

export function jsonError(status: number, message: string, headers?: HeadersInit): Response {
	return Response.json({ error: message }, { status, headers })
}
