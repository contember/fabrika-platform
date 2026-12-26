import { dataJurisdictionFile } from '@fabrika/provider-contract/installation'
import { existsSync, readFileSync } from 'node:fs'
import { type DataJurisdictionSetting, parseDataJurisdiction } from '../data-jurisdiction'

/**
 * What `data-jurisdiction.json` of the installation's repository states (ADR-0113), read where it enters a stage; undefined
 * when the installation has no such file. A file that was named and is missing stops the stage, as an unreadable one does.
 */
export const installationDataJurisdiction = (env: Readonly<Record<string, string | undefined>>): DataJurisdictionSetting | undefined => {
	const file = dataJurisdictionFile(env)
	if (file === undefined || (!file.named && !existsSync(file.path))) return undefined
	return parseDataJurisdiction(readFileSync(file.path, 'utf8'))
}
