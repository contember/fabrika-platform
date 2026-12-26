// Control's side of the database export job: the namespace it finds for an environment, the job it hands the runner, and
// what it refuses before the runner is reached.

import { describe, expect, test } from 'bun:test'
import type { DatabaseExportJob } from '../database-export'
import { createCloudflareDatabaseExports } from '../database-export-control'

const API = 'https://api.cloudflare.com/client/v4/accounts/acc-1/workers/scripts'
const NAMESPACE = 'a'.repeat(32)
const APPLICATION = { type: 'durable_object_namespace', name: 'FABRIKA_APPLICATION', namespace_id: NAMESPACE }
const input = {
	target: { appId: 'notes', env: 'prod' },
	object: 'application',
	dump: '0198c0de-0000-7000-8000-000000000001',
	bookmark: 'bookmark-1',
	databaseBytes: 4096,
	contractDigest: `sha256:${'b'.repeat(64)}`,
	bucket: 'prod-notes-files',
}
const signal = new AbortController().signal

function world(bindings: unknown[]) {
	const jobs: DatabaseExportJob[] = []
	const sent: { url: string; redirect: RequestRedirect | undefined }[] = []
	const settings: Record<string, unknown> = {
		[`${API}/prod-notes-proxy/settings`]: { bindings: [{ type: 'service', name: 'APP', service: 'prod-notes' }] },
		[`${API}/prod-notes/settings`]: { bindings },
	}
	const exports = createCloudflareDatabaseExports({
		accountId: 'acc-1',
		apiToken: 'the-token',
		fetch: (url, init) => {
			sent.push({ url, redirect: init.redirect })
			return Promise.resolve(Response.json({ success: true, errors: [], result: settings[url] ?? null }))
		},
	}, {
		start: (job) => {
			jobs.push(job)
			return Promise.resolve()
		},
		status: () => Promise.resolve(null),
		stop: () => Promise.resolve(),
	})
	return { exports, jobs, sent }
}

describe('createCloudflareDatabaseExports', () => {
	test("starts the job on the namespace the environment's own Worker binds its objects by", async () => {
		const { exports, jobs, sent } = world([
			{ type: 'durable_object_namespace', name: 'OTHER', namespace_id: 'c'.repeat(32) },
			{ type: 'secret_text', name: 'KEY' },
			APPLICATION,
		])
		await exports.start(input, signal)
		const { target: _target, ...source } = input
		expect(jobs).toEqual([{ ...source, accountId: 'acc-1', apiToken: 'the-token', namespaceId: NAMESPACE }])
		expect(sent).toEqual([
			{ url: `${API}/prod-notes-proxy/settings`, redirect: 'manual' },
			{ url: `${API}/prod-notes/settings`, redirect: 'manual' },
		])
	})

	test('names the jurisdiction of the objects and of the files bucket, each as the Worker is bound', async () => {
		const variable = { type: 'plain_text', name: 'FABRIKA_APPLICATION_JURISDICTION', text: 'eu' }
		const files = { type: 'r2_bucket', name: 'FABRIKA_FILES', bucket_name: 'prod-notes-files' }
		const started = async (bindings: unknown[]) => {
			const { exports, jobs } = world([APPLICATION, ...bindings])
			await exports.start(input, signal)
			return [jobs[0]?.objectJurisdiction, jobs[0]?.bucketJurisdiction]
		}
		expect(await started([variable, { ...files, jurisdiction: 'eu' }])).toEqual(['eu', 'eu'])
		expect(await started([variable, files])).toEqual(['eu', undefined])
		expect(await started([{ ...files, jurisdiction: 'eu' }])).toEqual([undefined, 'eu'])
		await expect(started([{ ...files, jurisdiction: 'mars' }])).rejects.toThrow()
	})

	test('starts nothing for a Worker without exactly one such namespace', async () => {
		for (const bindings of [[], [APPLICATION, APPLICATION], [{ ...APPLICATION, namespace_id: undefined }]]) {
			const { exports, jobs } = world(bindings)
			await expect(exports.start(input, signal)).rejects.toThrow('prod-notes binds no single FABRIKA_APPLICATION')
			expect(jobs).toEqual([])
		}
	})
})
