import { uuidv7 } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { RuntimePlacementRepository } from '../db/runtime-placement'
import { hasPostgres } from './helpers/postgres'
import { initializeControlRuntimeAllocationFixture } from './helpers/runtime-allocation'

for (const backend of ['sqlite', 'postgres'] satisfies Array<'sqlite' | 'postgres'>) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`permanent runtime placement admissions on ${backend}`, () => {
		test('a lost dispatch cannot transfer exclusions or resend, and only observed selection releases the original claims', async () => {
			const h = await initializeControlRuntimeAllocationFixture({
				backend,
				binding: {
					id: uuidv7(),
					organizationId: 'test-organization',
					application: { appId: 'demo', environment: 'preview' },
					repository: { owner: 'example', name: 'demo', baseBranch: 'main', connectionId: uuidv7() },
					sourceBindingId: uuidv7(),
					executionTarget: { provider: 'zerops', version: 1, payload: {} },
					dataRegistrationId: 'data-registration',
					dataConstraintsDigest: 'a'.repeat(64),
				},
				revision: { id: uuidv7(), projectId: uuidv7(), digest: 'b'.repeat(64) },
			})
			try {
				const repository = new RuntimePlacementRepository(h.controlDatabase), operationId = uuidv7(), successorId = uuidv7()
				const identity = JSON.stringify({ operationId, allocation: h.receipt, proxy: h.proxyArtifactBinding })
				const scopes = ['repository:example/demo', 'environment:demo/preview']
				expect(await repository.claim(operationId, identity, scopes)).toBe('fresh')
				await repository.beforeMutation(operationId, identity, 'create-version:trusted')
				const restarted = new RuntimePlacementRepository(h.controlDatabase)
				expect(await restarted.claim(operationId, identity, scopes)).toBe('unknown')
				await expect(restarted.beforeMutation(operationId, identity, 'create-version:trusted')).rejects.toMatchObject({ httpStatus: 503 })
				await expect(restarted.claim(successorId, JSON.stringify({ operationId: successorId }), scopes)).rejects.toMatchObject({ httpStatus: 409 })
				expect(await restarted.get(successorId)).toBeNull()
				await expect(restarted.claim(operationId, JSON.stringify({ changed: true }), scopes)).rejects.toMatchObject({ httpStatus: 409 })
				await expect(restarted.finish(operationId, identity)).rejects.toMatchObject({ httpStatus: 409 })
				expect((await restarted.get(operationId))?.state).toBe('claimed')
				const assignment = JSON.stringify({ attemptId: operationId, trustedVersionId: 'trusted-assigned', generatedVersionId: 'generated-assigned' })
				await expect(restarted.reserveVersionAssignment(operationId, identity, assignment)).rejects.toMatchObject({ httpStatus: 409 })
				expect((await restarted.get(operationId))?.version_assignment_json).toBeNull()
				await restarted.beforeMutation(operationId, identity, 'create-version:generated')
				await restarted.beforeMutation(operationId, identity, 'upload:trusted')
				expect(await restarted.reserveVersionAssignment(operationId, identity, assignment)).toBe(assignment)
				const assigned = new RuntimePlacementRepository(h.controlDatabase)
				expect((await assigned.get(operationId))?.version_assignment_json).toBe(assignment)
				expect(await assigned.reserveVersionAssignment(operationId, identity, assignment)).toBe(assignment)
				expect(await assigned.readVersionAssignment(operationId, identity, scopes)).toBe(assignment)
				await expect(assigned.readVersionAssignment(operationId, identity, ['repository:foreign/demo', scopes[1] ?? '']))
					.rejects.toMatchObject({ httpStatus: 409 })
				await expect(assigned.reserveVersionAssignment(operationId, '{}', assignment)).rejects.toMatchObject({ httpStatus: 409 })
				await expect(assigned.reserveVersionAssignment(operationId, identity, '{}')).rejects.toMatchObject({ httpStatus: 409 })
				await expect(assigned.beforeMutation(operationId, identity, 'upload:trusted')).rejects.toMatchObject({ httpStatus: 503 })
				const selection = JSON.stringify({ exactObservedSelection: 'original-native-version' })
				expect(await restarted.reserveSelection(operationId, identity, selection)).toBe(selection)
				await expect(restarted.reserveSelection(operationId, identity, JSON.stringify({ different: true }))).rejects.toMatchObject({ httpStatus: 409 })
				await restarted.finish(operationId, identity)
				expect((await restarted.get(operationId))?.state).toBe('completed')
				expect((await assigned.get(operationId))?.version_assignment_json).toBe(assignment)
				await expect(assigned.reserveVersionAssignment(operationId, identity, assignment)).rejects.toMatchObject({ httpStatus: 409 })
				await restarted.finish(operationId, identity)
				await expect(restarted.finish(operationId, JSON.stringify({ changed: true }))).rejects.toMatchObject({ httpStatus: 409 })
				expect(await restarted.claim(operationId, identity, scopes)).toBe('unknown')
				expect(await restarted.claim(successorId, JSON.stringify({ operationId: successorId }), scopes)).toBe('fresh')
				expect(await assigned.readVersionAssignment(operationId, identity, scopes)).toBe(assignment)
				await restarted.finish(operationId, identity)
				await expect(restarted.claim(uuidv7(), JSON.stringify({ another: true }), scopes)).rejects.toMatchObject({ httpStatus: 409 })
				await h.controlDatabase.prepare('UPDATE runtime_placement_admissions SET version_assignment_json = ? WHERE operation_id = ?')
					.bind('{}', operationId).run()
				await expect(assigned.get(operationId)).rejects.toMatchObject({ httpStatus: 409 })
				await h.controlDatabase.prepare('UPDATE runtime_placement_admissions SET identity_json = ? WHERE operation_id = ?')
					.bind(JSON.stringify({ corrupt: true }), operationId).run()
				await expect(restarted.get(operationId)).rejects.toMatchObject({ httpStatus: 409 })
			} finally {
				await h.close()
			}
		})
	})
}
