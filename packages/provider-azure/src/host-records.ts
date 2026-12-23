// The DNS records a host of a proxy needs on Azure, the platform's or a namespace's (`installation/platform-proxy.ts` says
// why), and whether they are in place. They are the operator's to make, in a zone fabrika does not reach.

import { Resolver } from 'node:dns/promises'
import type { PlatformEdge } from './azure/platform-edge'

export interface HostRecord {
	readonly type: 'CNAME' | 'TXT'
	readonly name: string
	readonly value: string
}

/** The two records of `host`: where it points, and Azure's code that says its zone's owner wants it there. */
export const hostRecords = (host: string, app: string, edge: PlatformEdge): readonly HostRecord[] => [
	{ type: 'CNAME', name: host, value: `${app}.${edge.defaultDomain}` },
	{ type: 'TXT', name: `asuid.${host}`, value: edge.verificationId },
]

/** Looks a name up: the values of its records of one type, none where it has none. */
export type HostRecordLookup = (type: HostRecord['type'], name: string) => Promise<readonly string[]>

/** No such name, or a name without a record of that type. Anything else is a lookup that failed. */
const ABSENT: ReadonlySet<unknown> = new Set(['ENOTFOUND', 'ENODATA'])

/** The machine's own resolver. A TXT record's parts are one value. */
export const lookupHostRecord: HostRecordLookup = async (type, name) => {
	const resolver = new Resolver({ timeout: 5_000, tries: 2 })
	try {
		if (type === 'CNAME') return await resolver.resolveCname(name)
		return (await resolver.resolveTxt(name)).map((parts) => parts.join(''))
	} catch (error) {
		if (error instanceof Error && ABSENT.has(Reflect.get(error, 'code'))) return []
		throw new Error(`azure: the ${type} record of ${name} could not be looked up`)
	}
}

/** `lookup`, for a caller to whom no answer is the same as no record. */
export const lenientLookup = (lookup: HostRecordLookup): HostRecordLookup => (type, name) => lookup(type, name).catch(() => [])

/** A name as DNS compares it: without regard to case, or to the dot it may end with. */
const normalized = (value: string): string => value.toLowerCase().replace(/\.$/, '')

/** The records that are missing or hold something else. */
export async function missingHostRecords(records: readonly HostRecord[], lookup: HostRecordLookup): Promise<readonly HostRecord[]> {
	const found = await Promise.all(
		records.map(async ({ type, name, value }) => (await lookup(type, name)).some((held) => normalized(held) === normalized(value))),
	)
	return records.filter((_, index) => found[index] !== true)
}

export const describeHostRecord = ({ type, name, value }: HostRecord): string => `${type} ${name} -> ${value}`
