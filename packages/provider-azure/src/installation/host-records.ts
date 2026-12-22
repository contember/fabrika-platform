// The DNS records the platform's hosts need on Azure (`platform-proxy.ts` says why), and whether they are in place. They
// are the operator's to make, in a zone fabrika does not reach.

import type { PlatformHosts, PlatformProxyService } from '@fabrika/installation-init'
import { Resolver } from 'node:dns/promises'
import type { PlatformEdge } from '../azure/platform-edge'
import { AZURE_PROXY_APP } from './platform-proxy'

export interface HostRecord {
	readonly service: PlatformProxyService
	readonly type: 'CNAME' | 'TXT'
	readonly name: string
	readonly value: string
}

/** Two records for each host: where it points, and Azure's code that says its zone's owner wants it there. */
export const azureHostRecords = (hosts: PlatformHosts, edge: PlatformEdge): readonly HostRecord[] =>
	(['iam', 'control', 'operations'] as const).flatMap((service): readonly HostRecord[] => [
		{ service, type: 'CNAME', name: hosts[service], value: `${AZURE_PROXY_APP}.${edge.defaultDomain}` },
		{ service, type: 'TXT', name: `asuid.${hosts[service]}`, value: edge.verificationId },
	])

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
