// The reader of framework release 0.4 (ADR-0062). `readers.ts` imports this module only when an application pins 0.4.

import { CHECKER_VERSION, ContractError, contractReaderInputs, ContractSourceError, readContractSource } from '@fabrika/check-0.4/contract'
import { from04, OLDER_ACCESS_TABLES } from '../formats'
import { type ContractReader, onePhase } from '../readers'

export const reader: ContractReader = {
	checker: CHECKER_VERSION,
	inputs: onePhase(contractReaderInputs),
	read(files) {
		try {
			return { ok: true, contract: from04(readContractSource(files)), accessTables: OLDER_ACCESS_TABLES }
		} catch (error) {
			if (error instanceof ContractSourceError) return { ok: false, problems: error.findings.length }
			if (error instanceof ContractError) return { ok: false, problems: error.problems.length }
			throw error
		}
	},
}
