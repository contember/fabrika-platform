// `FABRIKA_PUSH_KEYS` as boot reads it (ADR-0088 §9): the pairs Control hands a notifying environment, the current one
// first; nothing when unset, and a boot refusal for a malformed value.

import { compileContract } from '@fabrika/app/contract'
import { describe, expect, test } from 'bun:test'
import { browserConfigs } from '../implement/browser-config'
import { readPushKeys } from '../implement/push-subscription'
import { pushContract, pushTables } from './fixtures/push-app'

describe('the page config carries the current key', () => {
	const artifact = compileContract(pushContract, pushTables)
	const environment = { framework: {}, application: {} }
	const operations = { dsn: null, release: null }

	test('to every SPA mount of a notifying contract, when the environment holds one', () => {
		const configs = browserConfigs(artifact, environment, operations, [], `B${'p'.repeat(86)}`)
		expect([...configs.values()].map((config) => config.push)).toEqual([`B${'p'.repeat(86)}`, `B${'p'.repeat(86)}`])
	})

	test('and not at all without a key', () => {
		const configs = browserConfigs(artifact, environment, operations, [])
		expect([...configs.values()].every((config) => !('push' in config))).toBe(true)
	})
})

const PUBLIC = `B${'p'.repeat(86)}`
const OTHER = `B${'q'.repeat(86)}`
const PRIVATE = 'd'.repeat(43)

describe('readPushKeys', () => {
	test('reads the pairs in order, the current one first', () => {
		const problems: string[] = []
		expect(readPushKeys(` ${PUBLIC}:${PRIVATE},${OTHER}:${PRIVATE} `, problems)).toEqual([
			{ publicKey: PUBLIC, privateKey: PRIVATE },
			{ publicKey: OTHER, privateKey: PRIVATE },
		])
		expect(problems).toEqual([])
	})

	test('unset or empty is no key, and no refusal', () => {
		const problems: string[] = []
		expect(readPushKeys(undefined, problems)).toEqual([])
		expect(readPushKeys('  ', problems)).toEqual([])
		expect(problems).toEqual([])
	})

	test.each([
		['a public key that is no point', `A${'p'.repeat(86)}:${PRIVATE}`],
		['a short private key', `${PUBLIC}:${'d'.repeat(42)}`],
		['an entry without its private key', PUBLIC],
		['an entry with a third part', `${PUBLIC}:${PRIVATE}:x`],
		['one key twice', `${PUBLIC}:${PRIVATE},${PUBLIC}:${PRIVATE}`],
		['an empty entry', `${PUBLIC}:${PRIVATE},`],
	])('refuses %s, naming the variable and never its value', (_name, value) => {
		const problems: string[] = []
		expect(readPushKeys(value, problems)).toEqual([])
		expect(problems).toHaveLength(1)
		expect(problems[0]).toContain('FABRIKA_PUSH_KEYS')
		expect(problems[0]).not.toContain(PRIVATE)
	})
})
