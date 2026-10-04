import {
	type DataAuthorityCaller,
	type DataAuthorityResult,
	type EstablishDataAuthorityInput,
	type IamDataAuthorityRpc,
	parseDataAuthorityCaller,
	parseDataAuthorityResult,
	parseEstablishDataAuthorityInput,
	parsePrepareDispatchAuthorityInput,
	parseRefreshDataAuthorityInput,
	type PrepareDispatchAuthorityInput,
	type RefreshDataAuthorityInput,
} from '@fabrika/auth-core'
import { dataFaultCodeSchema } from '@fabrika/data-contract'
import { DataKernelError, fail } from './sql-seam.js'

export interface AuthorityPort {
	establish(input: EstablishDataAuthorityInput): Promise<DataAuthorityResult>
	refresh(input: RefreshDataAuthorityInput): Promise<DataAuthorityResult>
	prepareDispatch(input: PrepareDispatchAuthorityInput): Promise<DataAuthorityResult>
}

export function normalizeDataError(error: unknown): DataKernelError {
	try {
		if (error instanceof DataKernelError) {
			const descriptor = Object.getOwnPropertyDescriptor(error, 'code')
			const value: unknown = descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined
			const parsed = dataFaultCodeSchema.safeParse(value)
			if (parsed.success) return new DataKernelError(parsed.data)
		}
	} catch {}
	return new DataKernelError('unavailable')
}

export async function readAuthority(call: () => Promise<DataAuthorityResult>): Promise<DataAuthorityResult> {
	try {
		return parseDataAuthorityResult(await call()) ?? fail('unavailable')
	} catch {
		return fail('unavailable')
	}
}

export function createIamDataAuthorizer(rpc: IamDataAuthorityRpc, caller: DataAuthorityCaller): AuthorityPort {
	const credentials = parseDataAuthorityCaller(caller) ?? fail('invalid_input')
	return {
		establish(input) {
			const parsed = parseEstablishDataAuthorityInput(input) ?? fail('invalid_input')
			return readAuthority(() => rpc.establish({ ...credentials }, parsed))
		},
		refresh(input) {
			const parsed = parseRefreshDataAuthorityInput(input) ?? fail('invalid_input')
			return readAuthority(() => rpc.refresh({ ...credentials }, parsed))
		},
		prepareDispatch(input) {
			const parsed = parsePrepareDispatchAuthorityInput(input) ?? fail('invalid_input')
			return readAuthority(() => rpc.prepareDispatch({ ...credentials }, parsed))
		},
	}
}
