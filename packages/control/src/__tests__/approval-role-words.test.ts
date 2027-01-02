// The words people read in place of a role's key, in the approval: read from an application's source, shown when they
// change and never as a change of access, and on the access map beside the roles.

import { readContractSource } from '@fabrika/check/contract'
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { accessMap } from '../approval/access-map'
import type { AccessSnapshot } from '../approval/snapshot'
import { classifyAccess } from './helpers/access'

const FIXTURE = new URL('../../../app/src/__tests__/fixtures/agent-tools/', import.meta.url)
const VOCABULARY = 'src/vocabulary.ts'
const files = new Map<string, string>()
for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(FIXTURE))) {
	files.set(path, await Bun.file(new URL(path, FIXTURE)).text())
}

/** The application whose first role also declares `words`. */
function snapshot(words: string): AccessSnapshot {
	const text = files.get(VOCABULARY) ?? ''
	const start = text.indexOf('grants:', text.indexOf('roles:'))
	if (start === -1) throw new Error(`${VOCABULARY} declares no role`)
	const sources = new Map(files).set(VOCABULARY, `${text.slice(0, start)}${words}${text.slice(start)}`)
	return { version: 1, contract: readContractSource(sources), migrations: [], checker: '0.0.0', framework: '0.9.0' }
}

const plain = snapshot('')
const named = snapshot("label: 'Team lead', description: 'Runs one team.', ")
const role = Object.keys(named.contract?.roles ?? {}).find((name) => named.contract?.roles[name]?.label !== undefined) ?? ''
const lines = (before: AccessSnapshot, after: AccessSnapshot) => classifyAccess(before, after).changes.map(({ effect, line }) => ({ effect, line }))

test('a change of the words is said and is neutral', () => {
	expect(lines(plain, named)).toEqual([
		{ effect: 'neutral', line: `Role \`${role}\` is shown to people as "Team lead"` },
		{ effect: 'neutral', line: `Role \`${role}\` is described to people as "Runs one team."` },
	])
	expect(lines(named, plain)).toEqual([
		{ effect: 'neutral', line: `Role \`${role}\` is shown to people by its key again` },
		{ effect: 'neutral', line: `Role \`${role}\` is no longer described to people` },
	])
	expect(lines(named, named)).toEqual([])
})

test('the access map names the role beside its key, and says nothing for an application without words', () => {
	if (named.contract === null || plain.contract === null) throw new Error('fixture')
	expect(accessMap(named.contract).roleWords).toEqual({ [role]: { label: 'Team lead', description: 'Runs one team.' } })
	expect(accessMap(plain.contract)).not.toHaveProperty('roleWords')
	expect(accessMap(named.contract).roles).toEqual(accessMap(plain.contract).roles)
})
