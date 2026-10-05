import { expect, test } from 'bun:test'
import { mutationObject } from '../mutation-codecs'
import { SqlSourceMutationStore } from '../mutation-store'
import { runZeropsPreparedEffect } from '../prepared-effect'
import { SourceTestDatabase } from './mutation-database'

test('stable upload operation converges after completion and refuses a changed manifest for the same version', async () => {
	const database = new SourceTestDatabase(), store = new SqlSourceMutationStore(database)
	await store.initialize()
	let calls = 0
	const run = (manifest: string) =>
		runZeropsPreparedEffect({
			store,
			kind: 'upload',
			operationId: 'trusted-installation-fixed-version',
			resource: 'trusted-installation-fixed-version',
			intent: { manifest },
			signal: new AbortController().signal,
			parse: value => mutationObject(value, ['uploaded']),
			async dispatch() {
				calls++
				return { uploaded: manifest }
			},
		})
	try {
		expect(await run('original')).toEqual({ uploaded: 'original' })
		expect(await run('original')).toEqual({ uploaded: 'original' })
		await expect(run('replacement')).rejects.toMatchObject({ code: 'conflict' })
		expect(calls).toBe(1)
	} finally {
		database.sqlite.close()
	}
})

test('stable upload operation retains unknown outcome and never replays after worker recovery', async () => {
	const database = new SourceTestDatabase(), store = new SqlSourceMutationStore(database)
	await store.initialize()
	let calls = 0
	const run = () =>
		runZeropsPreparedEffect({
			store,
			kind: 'upload',
			operationId: 'trusted-installation-unknown-version',
			resource: 'trusted-installation-unknown-version',
			intent: { manifest: 'original' },
			signal: new AbortController().signal,
			parse: value => mutationObject(value, ['uploaded']),
			async dispatch() {
				calls++
				throw new Error('native PUT accepted; response lost')
			},
		})
	try {
		await expect(run()).rejects.toMatchObject({ code: 'outcome-unknown' })
		const row = await store.read('trusted-installation-unknown-version')
		expect(row?.state).toBe('unknown')
		expect(row?.workerId).toBeNull()
		await expect(run()).rejects.toMatchObject({ code: 'outcome-unknown' })
		expect(calls).toBe(1)
	} finally {
		database.sqlite.close()
	}
})
