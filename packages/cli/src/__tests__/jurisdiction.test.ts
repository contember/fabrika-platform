import type { DataJurisdictionResponse } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { runJurisdictionCli } from '../jurisdiction'

const ANSWER: DataJurisdictionResponse = {
	provider: 'cloudflare',
	readAt: '2026-12-26T12:00:00.000Z',
	report: {
		jurisdiction: 'eu',
		exceptions: [{ resource: 'workers-logs', reason: 'needed\tto find\u001b[2J faults', by: 'Ann', until: '2027-06-30', state: 'inForce' }],
		resources: [
			{ environment: null, resource: 'd1_database:prod-fabrika-control', place: { state: 'read', jurisdiction: 'eu' }, judgement: 'held' },
			{
				environment: { app: 'notes', env: 'prod' },
				resource: 'r2_bucket:prod-notes-files',
				place: { state: 'read', jurisdiction: null },
				judgement: 'refused',
			},
			{
				environment: { app: 'notes', env: 'prod' },
				resource: 'queue:prod-notes-jobs',
				place: { state: 'unreadable', reason: 'HTTP 502' },
				judgement: null,
			},
		],
	},
}

const run = async (answer: DataJurisdictionResponse, argv: readonly string[] = []): Promise<string> => {
	const printed: string[] = []
	const client = {
		dataJurisdiction: {
			read: () => Promise.resolve(answer),
			setting: () => Promise.resolve({ setting: null }),
			exceptions: () => Promise.resolve({ items: [] }),
		},
	}
	await runJurisdictionCli(argv, {}, { client, print: (text) => printed.push(text) })
	return printed.join('\n')
}

describe('fabrika platform jurisdiction', () => {
	test('prints the setting, the exceptions and a row per store', async () => {
		expect((await run(ANSWER)).split('\n')).toEqual([
			'data jurisdiction: eu',
			'exception workers-logs until 2027-06-30: needed to find [2J faults (Ann)',
			'held\td1_database:prod-fabrika-control\teu\tinstallation',
			'outside\tr2_bucket:prod-notes-files\tnone\tnotes@prod',
			'unreadable\tqueue:prod-notes-jobs\tHTTP 502\tnotes@prod',
		])
		expect(JSON.parse(await run(ANSWER, ['--json']))).toMatchObject({ report: { jurisdiction: 'eu' } })
	})

	test('says of an ended exception whether deploys only warn', async () => {
		const ended = { resource: 'workers-logs', reason: 'faults', by: 'Ann', until: '2027-06-30', state: 'ended' as const }
		const files = { ...ended, resource: 'r2_bucket:prod-notes-files' }
		const printed = await run({ ...ANSWER, report: { jurisdiction: 'eu', exceptions: [{ ...ended, endOnlyWarns: true }, files], resources: [] } })
		expect(printed).toContain('exception workers-logs ended 2027-06-30, deploys only warn: faults (Ann)')
		expect(printed).toContain('exception r2_bucket:prod-notes-files ended 2027-06-30: faults (Ann)')
	})

	test('says when the provider cannot tell, and refuses an unknown argument', async () => {
		expect(await run({ ...ANSWER, report: null })).toBe('the cloudflare provider cannot tell where the data lies')
		await expect(run(ANSWER, ['--fix'])).rejects.toThrow('Unknown argument: --fix')
	})
})
