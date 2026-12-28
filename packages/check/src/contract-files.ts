import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { contractReaderInputs } from './contract'
import { CONTRACT_FILE } from './layout'

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true

/** Whether `path`, relative to the application's root, is a file there. */
export const fileUnder = (root: string) => (path: string): boolean => isFile(join(root, path))

/** The files the contract reader asks for under `root`, as Control reads them at a commit; `null` without a `fabrika.contract.ts`. */
export function readContractFiles(root: string): ReadonlyMap<string, string> | null {
	const exists = fileUnder(root)
	if (!exists(CONTRACT_FILE)) return null
	const files = new Map<string, string>()
	for (;;) {
		const missing = contractReaderInputs(files, exists)
		if (missing.length === 0) return files
		for (const path of missing) files.set(path, readFileSync(join(root, path), 'utf8'))
	}
}
