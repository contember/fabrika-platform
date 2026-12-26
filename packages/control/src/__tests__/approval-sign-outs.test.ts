// An application that ends its people's sessions in the whole installation (ADR-0104 §6) in the approval, read from an
// application's source: who may sign whom out is shown line by line, another person's for closer review, and a framework
// release that does not know the fields is refused, because it would drop them unseen.

import { readContractSource } from '@fabrika/check/contract'
import { IAM_FEATURES } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { accessMap } from '../approval/access-map'
import { enforcementRefusal } from '../approval/enforcement'
import { SIGN_OUTS_SINCE } from '../approval/floors'
import type { AccessSnapshot } from '../approval/snapshot'
import { assertIamServes } from '../iam-features'
import { classifyAccess } from './helpers/access'

const FIXTURE = new URL('../../../app/src/__tests__/fixtures/sign-outs/', import.meta.url)

const FILES = new Map<string, string>()
for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(FIXTURE))) {
	FILES.set(path, await Bun.file(new URL(path, FIXTURE)).text())
}

type Edit = readonly [file: string, from: string, to: string]

/** The application with each `[file, from, to]` edited, every time `from` stands there. */
function snapshot(...edits: readonly Edit[]): AccessSnapshot {
	const files = new Map(FILES)
	for (const [file, from, to] of edits) {
		const text = files.get(file) ?? ''
		if (!text.includes(from)) throw new Error(`${file} does not hold ${from}`)
		files.set(file, text.replaceAll(from, to))
	}
	return { version: 1, contract: readContractSource(files), migrations: [], checker: '0.0.0', framework: '0.9.0' }
}

const OWN: Edit = ['src/endpoints.ts', " signsOut: 'self',", '']
const OTHERS: Edit = ['src/endpoints.ts', "		signsOut: 'members',\n", '']
const FINISH: Edit = ['src/jobs.ts', ", signsOut: 'finish'", '']
const ACTION: Edit = ['src/vocabulary.ts', ", signOut: 'people.manage'", '']

const NOTHING: AccessSnapshot = { version: 1, contract: null, migrations: [], checker: '0.0.0' }
const all = snapshot()
const own = snapshot(OTHERS, ACTION)
const none = snapshot(OWN, OTHERS, FINISH, ACTION)

const lines = (before: AccessSnapshot, after: AccessSnapshot) =>
	classifyAccess(before, after).changes.map(({ effect, line, review }) => [effect, line, ...(review === undefined ? [] : [review])])

describe('the approval', () => {
	test('shows whom each site signs out, and another person for closer review', () => {
		expect(lines(none, own)).toEqual([
			['widens', 'Endpoint `api.account.fail` signs its caller out of every application of the installation'],
			['widens', 'Endpoint `api.account.signOutEverywhere` signs its caller out of every application of the installation'],
			[
				'widens',
				"Job `follow` finishes sign-outs IAM did not answer: on the application's word that a person asked, it signs one of the application's people out of every application of the installation, at most 10 times an hour each",
				'closer',
			],
		])
		expect(lines(own, all)).toEqual([
			[
				'widens',
				'Holders of `people.manage` in the whole application sign any person holding one of its roles out of every application of the installation',
				'closer',
			],
			['widens', 'Endpoint `api.people.signOut` signs another person of the application out of every application of the installation', 'closer'],
		])
		expect(lines(all, all)).toEqual([])
	})

	test('shows a dropped reach as a narrowing', () => {
		expect(lines(all, none).map(([effect]) => effect).sort()).toEqual(['narrows', 'narrows', 'narrows', 'narrows', 'narrows'])
	})

	test('says it of a new application too', () => {
		const words = lines(NOTHING, all).map(([, line]) => line).join('\n')
		expect(words).toContain('signs another person of the application out of every application of the installation')
		expect(words).toContain('Holders of `people.manage` in the whole application sign any person')
	})

	test('the access map names the action that signs the people out', () => {
		const people = (snapshot: AccessSnapshot) =>
			(snapshot.contract === null ? [] : accessMap(snapshot.contract).actions).find(({ action }) => action === 'people.manage')?.members
		expect(people(all)).toEqual(["manage the application's members", "sign the application's members out of the installation"])
		expect(people(own)).toEqual(["manage the application's members"])
	})
})

describe('publication', () => {
	test('refuses the fields to a framework release that does not know them, and names the first that does', () => {
		for (const pinned of ['0.9.0-dev.14', '0.9.0-dev.112', '0.9.0-dev.113', '0.9.0-dev.114', '0.8.4', undefined]) {
			expect(enforcementRefusal(own.contract, pinned)).toContain(`enforces from ${SIGN_OUTS_SINCE.text}`)
			expect(enforcementRefusal(own.contract, pinned)).toContain('session of endpoint api.account.signOutEverywhere')
		}
		for (const pinned of [SIGN_OUTS_SINCE.text, '0.9.0']) expect(enforcementRefusal(all.contract, pinned)).toBeNull()
	})

	test('refuses them under an IAM that only names sessions, and asks nothing for an application without them', async () => {
		let asked = 0
		const under = (features: readonly string[], { contract }: AccessSnapshot) =>
			assertIamServes({ read: () => (asked += 1, Promise.resolve(features)) }, contract, new AbortController().signal)
		await expect(under(['session-id'], own)).rejects.toThrow(
			"api.account.signOutEverywhere declares `signsOut`, and this installation's IAM does not sign a person out",
		)
		await under(IAM_FEATURES, all)
		expect(asked).toBe(2)
		const plain = none.contract
		if (plain === null) throw new Error('the fixture has a contract')
		await under([], { ...none, contract: { ...plain, endpoints: plain.endpoints.map(({ session: _session, ...row }) => row) } })
		expect(asked).toBe(2)
	})

	test('refuses them where no endpoint needs a session either', () => {
		const contract = all.contract
		if (contract === null) throw new Error('the fixture has a contract')
		const bare = { ...contract, endpoints: contract.endpoints.map(({ session: _session, ...row }) => row) }
		expect(enforcementRefusal(bare, '0.9.0-dev.112')).toContain('declares 5 fields an earlier release would not enforce (members.signOut, signsOut of')
		expect(enforcementRefusal(none.contract, '0.9.0')).toBeNull()
	})
})
