import { dataJurisdictionFile } from '@fabrika/provider-contract/installation'
import { lstatSync, readFileSync } from 'node:fs'
import { type DataJurisdictionSetting, parseDataJurisdiction } from '../data-jurisdiction'

/**
 * What `data-jurisdiction.json` of the installation's repository states (ADR-0113), read where it enters a stage; undefined
 * when the installation has no such file. A file that was named and is missing stops the stage, as an unreadable one does.
 */
export const installationDataJurisdiction = (env: Readonly<Record<string, string | undefined>>): DataJurisdictionSetting | undefined => {
	const file = dataJurisdictionFile(env)
	// `existsSync` would answer false for a dangling link and for a directory it may not search.
	if (file === undefined || (!file.named && lstatSync(file.path, { throwIfNoEntry: false }) === undefined)) return undefined
	return parseDataJurisdiction(readFileSync(file.path, 'utf8'))
}
