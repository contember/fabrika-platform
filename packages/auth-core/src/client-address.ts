// The client a per-client abuse bucket counts, derived from the address an ingress wrote. IAM and the application
// runtime both key on it, so one client is one bucket on either side. IAM's audit records store the exact address.

/** Longest header value read; an IPv6 address with a zone id fits with room to spare. */
const MAX_ADDRESS_LENGTH = 64

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const HEXTET = /^[0-9a-f]{1,4}$/

/**
 * The eight groups of an IPv6 address, or `null`. An embedded IPv4 tail (`::ffff:192.0.2.1`) counts as two groups,
 * and a zone id (`%eth0`) is dropped.
 */
function ipv6Groups(text: string): number[] | null {
	const address = text.split('%')[0] ?? ''
	const halves = address.split('::')
	if (halves.length > 2) {
		return null
	}
	const groupsOf = (half: string): number[] | null => {
		if (half === '') {
			return []
		}
		const groups: number[] = []
		const parts = half.split(':')
		for (const [index, part] of parts.entries()) {
			if (index === parts.length - 1 && IPV4.test(part)) {
				const [a = 0, b = 0, c = 0, d = 0] = part.split('.').map(Number)
				groups.push(a * 256 + b, c * 256 + d)
			} else if (HEXTET.test(part)) {
				groups.push(Number.parseInt(part, 16))
			} else {
				return null
			}
		}
		return groups
	}
	const head = groupsOf(halves[0] ?? '')
	const tail = halves.length === 2 ? groupsOf(halves[1] ?? '') : []
	if (head === null || tail === null) {
		return null
	}
	if (halves.length === 1) {
		return head.length === 8 ? head : null
	}
	const missing = 8 - head.length - tail.length
	return missing < 1 ? null : [...head, ...Array.from({ length: missing }, () => 0), ...tail]
}

/** An address read from a client-address header value: an IPv4 address, or an IPv6 address's eight groups. */
type ParsedAddress = { readonly v4: string } | { readonly v6: readonly number[] }

/**
 * The first value of a client-address header, parsed; an IPv4-mapped IPv6 address is its IPv4 address. Only the first
 * value counts, so a caller that appends a second copy cannot change it. `null` when the value is absent or no IP address.
 */
function parseClientAddress(header: string | null): ParsedAddress | null {
	const value = (header ?? '').split(',')[0]?.trim().toLowerCase() ?? ''
	if (value === '' || value.length > MAX_ADDRESS_LENGTH) {
		return null
	}
	if (IPV4.test(value)) {
		return { v4: value }
	}
	const groups = ipv6Groups(value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value)
	if (groups === null) {
		return null
	}
	const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff
	if (mapped) {
		const [high = 0, low = 0] = groups.slice(6)
		return { v4: [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.') }
	}
	return { v6: groups }
}

/**
 * The client a client-address header value counts as: an IPv4 address, or an IPv6 address's /64 (one subscriber's
 * prefix, of which it may hold every address); an IPv4-mapped IPv6 address counts as its IPv4 address. Only the first
 * value counts, so a caller that appends a second copy cannot change the key. `null` when the value is absent or no
 * IP address.
 */
export function clientAddressKey(header: string | null): string | null {
	const address = parseClientAddress(header)
	if (address === null) {
		return null
	}
	if ('v4' in address) {
		return address.v4
	}
	return `${address.v6.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`
}

/**
 * The client's own address, as an audit record names it: an IPv4 address, or an IPv6 address in its canonical text
 * form (RFC 5952: lower case, no leading zeros, the longest run of two or more zero groups as `::`, a zone id dropped);
 * an IPv4-mapped IPv6 address is its IPv4 address. Only the first value counts, as for `clientAddressKey`. `null` when
 * the value is absent or no IP address.
 */
export function clientIpAddress(header: string | null): string | null {
	const address = parseClientAddress(header)
	if (address === null) {
		return null
	}
	return 'v4' in address ? address.v4 : canonicalIpv6(address.v6)
}

/** RFC 5952 section 4: the first longest run of at least two zero groups becomes `::`. */
function canonicalIpv6(groups: readonly number[]): string {
	let runStart = -1
	let runLength = 0
	for (let index = 0; index < groups.length;) {
		if (groups[index] !== 0) {
			index++
			continue
		}
		let end = index
		while (end < groups.length && groups[end] === 0) end++
		if (end - index > runLength) {
			runStart = index
			runLength = end - index
		}
		index = end
	}
	const hex = groups.map((group) => group.toString(16))
	if (runLength < 2) {
		return hex.join(':')
	}
	return `${hex.slice(0, runStart).join(':')}::${hex.slice(runStart + runLength).join(':')}`
}
