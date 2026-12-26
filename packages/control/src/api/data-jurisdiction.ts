// Where the installation's data lies (ADR-0113): the provider reads it, Control answers the console and the command line.
// Nothing is stored; every call reads the provider live.

import type {
	ApplicationJurisdictionException,
	DataJurisdictionResponse,
	DataJurisdictionSettingResponse,
	ListResponse,
} from '@fabrika/control-contract'
import type { ControlProvider } from '@fabrika/provider-contract'
import type { ControlRepositories } from '../db'
import { fail } from './domain'

/** What did not answer within this is reported as unreadable. */
export const DATA_JURISDICTION_TIMEOUT_MS = 25_000

export interface DataJurisdictionContext {
	readonly repositories: Pick<ControlRepositories, 'registry'>
	readonly provider: ControlProvider
	readonly signal: AbortSignal
	readonly now?: () => Date
}

export async function dataJurisdictionSettingUseCase(c: DataJurisdictionContext): Promise<DataJurisdictionSettingResponse> {
	return { setting: c.provider.dataJurisdiction?.setting(c.now?.() ?? new Date()) ?? null }
}

export async function readDataJurisdictionUseCase(c: DataJurisdictionContext): Promise<DataJurisdictionResponse> {
	const now = c.now?.() ?? new Date()
	const answer = { provider: c.provider.id, readAt: now.toISOString() }
	if (c.provider.dataJurisdiction === undefined) return { ...answer, report: null }
	try {
		const signal = AbortSignal.any([c.signal, AbortSignal.timeout(DATA_JURISDICTION_TIMEOUT_MS)])
		return { ...answer, report: await c.provider.dataJurisdiction.read({ now, signal }) }
	} catch {
		fail(502, `the ${c.provider.id} provider did not answer where the data lies`)
	}
}

/** The exceptions each environment of the application may rely on; reads no provider. */
export async function applicationExceptionsUseCase(
	c: DataJurisdictionContext,
	appId: string,
): Promise<ListResponse<ApplicationJurisdictionException>> {
	const { dataJurisdiction, id } = c.provider
	if (dataJurisdiction === undefined) return { items: [] }
	const now = c.now?.() ?? new Date()
	const environments = (await c.repositories.registry.listAppEnvs(appId)).filter((row) => row.provider === id)
	const items = await Promise.all(environments.map(async ({ env }) => {
		const exceptions = await dataJurisdiction.exceptions({ environment: { app: appId, env }, now, signal: c.signal })
		return exceptions.map((exception) => ({ env, ...exception }))
	}))
	return { items: items.flat() }
}
