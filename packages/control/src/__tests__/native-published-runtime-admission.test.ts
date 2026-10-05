import { uuidv7 } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { createControlRepositories, NativePublishedRuntimeRepository } from '../db'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres } from './helpers/postgres'

for (const backend of ['sqlite', 'postgres'] satisfies Array<'sqlite' | 'postgres'>) {
	test.skipIf(backend === 'postgres' && !hasPostgres)(
		`native published locator custody retains lost preparation and immutable same-run artifact/handle on ${backend}`,
		async () => {
			const postgres = backend === 'postgres' ? await createPostgres('native_published_admission') : null
			const sqlite = postgres === null ? createHarness() : null
			const sql = postgres?.db ?? sqlite?.d1
			if (!sql) throw new Error('Database unavailable')
			try {
				const repositories = createControlRepositories(sql), custody = new NativePublishedRuntimeRepository(sql), runId = uuidv7(), successorId = uuidv7()
				await repositories.registry.createApp({ id: 'demo', repoUrl: 'github.com/example/demo' })
				await repositories.registry.upsertAppEnv({
					appId: 'demo',
					env: 'preview',
					namespaceId: null,
					provider: 'cloudflare',
					providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
					providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
				})
				for (const id of [runId, successorId]) {
					await repositories.runs.createRun({ id, appId: 'demo', env: 'preview', ref: 'refs/heads/main', trigger: 'manual' })
				}
				const identity = JSON.stringify({ runId, sourceCommit: 'a'.repeat(40), revisionId: uuidv7() })
				await expect(custody.claim(runId, identity)).rejects.toMatchObject({ httpStatus: 503 })
				expect(await custody.get(runId)).toBeNull()
				await repositories.runs.markRunStarted(runId, `runs/${runId}/logs`)
				await custody.claim(runId, identity)
				const restarted = new NativePublishedRuntimeRepository(sql)
				await expect(restarted.claim(runId, identity)).rejects.toMatchObject({ httpStatus: 503 })
				expect((await restarted.get(runId))?.approval_reference).toBeNull()
				await expect(restarted.reserveHandle(runId, identity, '{}')).rejects.toMatchObject({ httpStatus: 409 })
				const reference = uuidv7(),
					artifact = JSON.stringify({
						approval: { reference, operation: reference },
						source: { runId, sourceCommit: 'a'.repeat(40) },
					})
				expect(reference).not.toBe(runId)
				await restarted.reserveArtifact(runId, identity, reference, artifact)
				expect((await restarted.get(runId))?.approval_reference).toBe(reference)
				expect((await restarted.get(runId))?.run_id).toBe(runId)
				expect(await restarted.get(reference)).toBeNull()
				await expect(restarted.reserveArtifact(runId, identity, uuidv7(), artifact)).rejects.toMatchObject({ httpStatus: 409 })
				await expect(restarted.reserveArtifact(runId, '{}', uuidv7(), artifact)).rejects.toMatchObject({ httpStatus: 409 })
				const handle = JSON.stringify({ version: 1, reference, fingerprint: 'b'.repeat(64) })
				await restarted.reserveHandle(runId, identity, handle)
				await restarted.reserveHandle(runId, identity, handle)
				await expect(restarted.reserveHandle(runId, identity, '{}')).rejects.toMatchObject({ httpStatus: 409 })
				await repositories.runs.markRunStarted(successorId, `runs/${successorId}/logs`)
				await restarted.claim(successorId, JSON.stringify({ runId: successorId }))
				expect((await restarted.get(successorId))?.approval_reference).toBeNull()
				expect((await restarted.get(runId))?.artifact_json).toBe(artifact)
				await sql.prepare('UPDATE delivery_native_published_runs SET artifact_json = ? WHERE run_id = ?').bind('{}', runId).run()
				await expect(restarted.get(runId)).rejects.toMatchObject({ httpStatus: 409 })
				await sql.prepare('UPDATE delivery_native_published_runs SET identity_json = ? WHERE run_id = ?').bind('{}', successorId).run()
				await expect(restarted.get(successorId)).rejects.toMatchObject({ httpStatus: 409 })
			} finally {
				sqlite?.sqlite.close()
				await postgres?.close()
			}
		},
	)
}
