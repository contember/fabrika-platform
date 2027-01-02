// A cron job's `memberChanges` in the conservative access diff (ADR-0111): learning who loses access to the application
// widens, and dropping it narrows.

import { compileContract, defineApp } from '@fabrika/app/contract'
import { describe, expect, test } from 'bun:test'
import { tables } from '../../../app/src/__tests__/kit-fixture/src/db/tables'
import { shared } from '../../../app/src/__tests__/kit-fixture/src/shared'
import { vocabulary } from '../../../app/src/__tests__/kit-fixture/src/vocabulary'
import { snapshotDeviations } from '../approval/diff'
import type { AccessSnapshot } from '../approval/snapshot'
import { classifyAccess } from './helpers/access'

const app = defineApp(vocabulary, tables)

function snapshot(memberChanges: boolean): AccessSnapshot {
	const actions = ['crm.read'] as const
	const offboard = memberChanges
		? app.cron('0 3 * * *', { actions, memberChanges: true }).handle(async () => {})
		: app.cron('0 3 * * *', { actions }).handle(async () => {})
	const contract = app.contract(() => ({ shared, jobs: { offboard } }))
	return { version: 1, contract: compileContract(contract, tables), migrations: [], checker: '0.0.0' }
}

describe("a job's memberChanges in the approval diff", () => {
	test('declaring it widens, and is a deviation', () => {
		expect(classifyAccess(snapshot(false), snapshot(true))).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: "Job `offboard` learns who loses or regains access to the application, by the person's id" }],
		})
		expect(snapshotDeviations(snapshot(true))).toEqual([
			{ subject: 'Job `offboard`', steps: ["learns who loses or regains access to the application, by the person's id"] },
		])
		expect(snapshotDeviations(snapshot(false))).toEqual([])
	})

	test('dropping it narrows, and keeping it changes nothing', () => {
		expect(classifyAccess(snapshot(true), snapshot(false))).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Job `offboard` no longer learns who loses access' }],
		})
		expect(classifyAccess(snapshot(true), snapshot(true))).toEqual({ outcome: 'none', changes: [] })
	})
})
