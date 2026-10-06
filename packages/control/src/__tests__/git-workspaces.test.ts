import type { AuthContext } from '@fabrika/auth'
import { type GitWorkspaceOperationDto, type GitWorkspaceSourcePort, parseEditGitWorkspaceRequest } from '@fabrika/control-contract'
import { type SqlDatabase, SqlDeployLocks } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import {
	createGitWorkspace,
	editGitWorkspace,
	getGitWorkspace,
	type GitWorkspaceContext,
	gitWorkspaceOperation,
	listGitWorkspaceFiles,
	previewGitWorkspace,
	readGitWorkspaceFiles,
} from '../api/git-workspaces'
import { toAppDto } from '../api/registry/apps'
import { createControlRepositories, RunRepository, uuidv7 } from '../db'
import { GitWorkspaceRepository, workspaceDto, type WorkspaceOperationRow } from '../db/git-workspaces'
import { reconcileProviderRuns, sweepStaleRuns } from '../provider-reconcile'
import { cancelDeploy, executeDeploy, type RunDeps } from '../run-lifecycle'
import { unavailableSourceConnection } from '../source-connection-port'
import { createHarness } from './helpers/harness'
import { allowAllAuth } from './helpers/iam'
import { makeFakeLock } from './helpers/lock'
import { createPostgres, hasPostgres } from './helpers/postgres'

const sha = 'a'.repeat(40)
const nextSha = 'b'.repeat(40)
const bindingId = '019c7654-1234-7123-8123-123456789012'

type CrashBoundary = 'reserved' | 'run' | 'before-receipt' | 'after-receipt' | 'before-queue' | 'after-queue'

class CrashWorkspaceRepository extends GitWorkspaceRepository {
	constructor(db: SqlDatabase, private readonly boundary: CrashBoundary) {
		super(db)
	}
	override async reserve(row: WorkspaceOperationRow): Promise<boolean> {
		const inserted = await super.reserve(row)
		if (this.boundary === 'reserved') throw new Error('process stopped after reserve')
		return inserted
	}
	override async finish(result: GitWorkspaceOperationDto, headSha?: string): Promise<GitWorkspaceOperationDto> {
		if (this.boundary === 'before-receipt') throw new Error('process stopped before receipt')
		const stored = await super.finish(result, headSha)
		if (this.boundary === 'after-receipt') throw new Error('process stopped after receipt')
		return stored
	}
}

class CrashRunRepository extends RunRepository {
	private stopped = false
	constructor(db: SqlDatabase, private readonly boundary: CrashBoundary) {
		super(db)
	}
	override async createRun(input: Parameters<RunRepository['createRun']>[0]) {
		const run = await super.createRun(input)
		if (this.boundary === 'run') {
			this.stopped = true
			throw new Error('process stopped after run')
		}
		return run
	}
	override getRun(id: string) {
		if (this.stopped) throw new Error('process is stopped')
		return super.getRun(id)
	}
}

async function setup(db: SqlDatabase) {
	const repositories = createControlRepositories(db)
	await db.prepare(`INSERT INTO github_source_connections_keyed (
		connection_id, transport_kind, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		credential_sha256, webhook_url, webhook_secret_ref, installation_id, installation_account_login,
		installation_selection, verified_repositories_json, requested_repositories_json, connected_by, connected_at, verified_at, version, capability
	) VALUES ('connection', 'keyed-v2', 'github-app', 'github-app', 'https://github.com/apps/github-app', 'acme', 'github-app', 0,
		?, 'https://control.example.test/webhooks/github', 'vault:webhook', 42, 'acme', 'all', '["acme/app"]', '[]', 'mem-admin', 1, 1, 1, 'builder-write')`)
		.bind('c'.repeat(64)).run()
	await repositories.registry.createApp({ id: 'app', repoUrl: 'github.com/acme/app', githubConnectionId: 'connection', githubInstallationId: 42 })
	const envelope = JSON.stringify({ provider: 'zerops', version: 1, payload: {} })
	await repositories.registry.createDeploymentNamespace({
		id: 'workspace-ns',
		env: 'stage',
		provider: 'zerops',
		exclusiveAppId: 'app',
		providerTargetJson: envelope,
		state: 'ready',
	})
	await repositories.registry.upsertAppEnv({
		appId: 'app',
		env: 'stage',
		namespaceId: 'workspace-ns',
		publicOrigin: 'https://preview.example.test',
		provider: 'zerops',
		providerTargetJson: envelope,
		providerArtifactJson: envelope,
	})
	const app = await repositories.registry.getApp('app')
	if (app === null) throw new Error('missing app')
	await repositories.builderConnections.create(
		{
			version: 1,
			attemptId: bindingId,
			provider: 'zerops',
			app: toAppDto(app),
			environment: {
				env: 'stage',
				namespaceId: 'workspace-ns',
				domain: null,
				publicOrigin: 'https://preview.example.test',
				triggerRef: null,
			},
		},
		'selection',
		'mem-admin',
	)
	const auth: AuthContext = {
		...allowAllAuth(),
		authentication: {
			kind: 'delegation',
			delegationId: 'delegation',
			sourceApp: 'builder',
			source: { kind: 'credential', credentialId: 'credential' },
			targets: [
				{ action: 'source.workspace.read', target: { appId: 'app', env: 'stage' } },
				{ action: 'source.workspace.write', target: { appId: 'app', env: 'stage' } },
				{ action: 'deploy.trigger', target: { appId: 'app', env: 'stage' } },
			],
		},
	}
	let edits = 0
	let liveHead = sha
	let editHead = nextSha
	const lineage = new Set([sha, nextSha])
	const observedDelegations: string[] = []
	const editedDelegations: string[] = []
	let loseResponse = false
	const receipts = new Map<string, GitWorkspaceOperationDto>()
	const port: GitWorkspaceSourcePort = {
		get: async ({ authority }) => {
			const row = await repositories.gitWorkspaces.get(authority.workspaceId)
			if (row === null) throw new Error('missing workspace')
			return { ...workspaceDto(row), headSha: liveHead }
		},
		inspectBinding: async () => ({
			bindingId,
			repository: { owner: 'acme', name: 'app' },
			baseRef: 'refs/heads/main',
			baseSha: sha,
			appId: 'app',
			env: 'stage',
			previewOrigin: null,
		}),
		listFiles: async (input) => {
			if (!lineage.has(input.operation.request.commitSha)) throw new Error('unrelated commit')
			return { workspaceId: input.authority.workspaceId, commitSha: input.operation.request.commitSha, entries: [] }
		},
		readFiles: async (input) => {
			if (!lineage.has(input.operation.request.commitSha)) throw new Error('unrelated commit')
			return {
				workspaceId: input.authority.workspaceId,
				commitSha: input.operation.request.commitSha,
				files: input.operation.request.paths.map((path) => ({ path, content: 'hello' })),
			}
		},
		create: async ({ authority, operation }) => ({
			workspaceId: authority.workspaceId,
			operationId: operation.request.operationId,
			state: 'completed',
			result: {
				kind: 'create',
				workspace: {
					id: authority.workspaceId,
					bindingId: authority.bindingId,
					ownerId: authority.actor.principalId,
					repository: { owner: 'acme', name: 'app' },
					baseRef: authority.source.baseRef,
					workingRef: authority.workingRef,
					appId: authority.registration.appId,
					env: authority.registration.env,
					previewOrigin: null,
					headSha: sha,
				},
			},
		}),
		edit: async ({ authority, operation }) => {
			if (operation.request.expectedHeadSha !== liveHead) throw new Error('stale source head')
			liveHead = editHead
			lineage.add(liveHead)
			edits++
			editedDelegations.push(authority.actor.delegationId)
			const result: GitWorkspaceOperationDto = {
				workspaceId: authority.workspaceId,
				operationId: operation.request.operationId,
				state: 'completed',
				result: { kind: 'edit', headSha: editHead },
			}
			receipts.set(operation.request.operationId, result)
			if (loseResponse) throw new Error('response lost')
			return result
		},
		pullRequest: async () => {
			throw new Error('not requested')
		},
		status: async ({ authority, operation }) => {
			observedDelegations.push(authority.actor.delegationId)
			return receipts.get(operation.request.operationId)
				?? { workspaceId: authority.workspaceId, operationId: operation.request.operationId, state: 'not-found' }
		},
	}
	const queued: string[] = []
	const context: GitWorkspaceContext = {
		repositories,
		auth,
		source: { ...unavailableSourceConnection('zerops'), gitWorkspaces: port },
		signal: new AbortController().signal,
		namespaceIds: ['workspace-ns'],
		queue: {
			send: async (job) => {
				if (job.kind === undefined) queued.push(job.runId)
			},
		},
	}
	const created = await createGitWorkspace(context, { bindingId, operationId: 'create', expectedHeadSha: sha })
	if (created.state !== 'completed' || created.result.kind !== 'create') throw new Error('workspace not created')
	return {
		context,
		workspace: created.result.workspace,
		queued,
		edits: () => edits,
		observedDelegations,
		editedDelegations,
		advanceHead: (head: string) => {
			liveHead = head
			lineage.add(head)
		},
		nextEditHead: (head: string) => {
			editHead = head
		},
		loseResponse: () => {
			loseResponse = true
		},
	}
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`Git workspace ${backend}`, () => {
		async function database() {
			if (backend === 'postgres') return createPostgres('git_workspace')
			const harness = createHarness()
			return {
				db: harness.d1,
				close: async () => {
					harness.sqlite.close()
				},
			}
		}

		test('repeated previews use exact SHA ordinary runs; immutable op conflicts, foreign and stale edits are refused', async () => {
			const fixture = await database()
			try {
				const { context, workspace, queued } = await setup(fixture.db)
				expect(
					await context.repositories.gitWorkspaces.create(
						{ ...workspace, id: 'other-workspace', bindingId: 'other-binding' },
						'd'.repeat(64),
						'workspace-ns',
					),
				).toBe(
					false,
				)
				const input = { workspaceId: workspace.id, operationId: 'preview-one', expectedHeadSha: sha }
				await previewGitWorkspace(context, input)
				await previewGitWorkspace(context, input)
				await previewGitWorkspace(context, { ...input, operationId: 'preview-two' })
				const runs = await context.repositories.runs.listRuns({ limit: 10 })
				expect(runs).toHaveLength(2)
				expect(runs.every((run) => run.commit_sha === sha && run.ref === workspace.workingRef)).toBe(true)
				expect(queued).toHaveLength(3)
				await expect(previewGitWorkspace(context, { ...input, expectedHeadSha: nextSha })).rejects.toMatchObject({ httpStatus: 409 })
				await expect(
					editGitWorkspace(context, {
						workspaceId: workspace.id,
						operationId: 'stale',
						expectedHeadSha: nextSha,
						message: 'Edit',
						files: [{ kind: 'put', path: 'src/app.ts', content: 'changed' }],
					}),
				).rejects.toMatchObject({ httpStatus: 409 })
				await expect(
					getGitWorkspace({ ...context, auth: { ...context.auth, principal: { type: 'user', id: 'foreign', label: 'Foreign' } } }, workspace.id),
				).rejects.toMatchObject({ httpStatus: 404 })
				await expect(editGitWorkspace({ ...context, auth: { ...context.auth, principal: { type: 'user', id: 'foreign', label: 'Foreign' } } }, {
					workspaceId: workspace.id,
					operationId: 'foreign-edit',
					expectedHeadSha: sha,
					message: 'Edit',
					files: [{ kind: 'put', path: 'src/app.ts', content: 'foreign' }],
				})).rejects.toMatchObject({ httpStatus: 404 })
				await context.repositories.registry.upsertAppVar({ appId: 'app', env: 'stage', name: 'RECIPE_SETTING', value: 'changed' })
				await expect(previewGitWorkspace(context, { ...input, operationId: 'drifted' })).rejects.toMatchObject({ httpStatus: 409 })
			} finally {
				await fixture.close()
			}
		})

		test('uncertain Source response blocks successors and reconciles without repeating the edit', async () => {
			const fixture = await database()
			try {
				const { context, workspace, loseResponse, edits, observedDelegations, editedDelegations } = await setup(fixture.db)
				loseResponse()
				const input = parseEditGitWorkspaceRequest({
					workspaceId: workspace.id,
					operationId: 'edit',
					expectedHeadSha: sha,
					message: 'Change source',
					files: [{ kind: 'put', path: 'src/app.ts', content: 'new source' }],
				})
				expect((await editGitWorkspace(context, input)).state).toBe('indeterminate')
				expect((await editGitWorkspace(context, input)).state).toBe('indeterminate')
				await expect(previewGitWorkspace(context, { workspaceId: workspace.id, operationId: 'blocked', expectedHeadSha: sha })).rejects.toMatchObject({
					httpStatus: 409,
				})
				const observer = (sourceApp: string): GitWorkspaceContext => ({
					...context,
					auth: {
						...context.auth,
						can: (action) => action === 'source.workspace.read',
						authentication: {
							kind: 'delegation',
							delegationId: 'fresh-observer',
							sourceApp,
							source: { kind: 'credential', credentialId: 'credential' },
							targets: [{ action: 'source.workspace.read', target: { appId: 'app', env: 'stage' } }],
						},
					},
				})
				await expect(gitWorkspaceOperation(observer('other-app'), input)).rejects.toMatchObject({ httpStatus: 404 })
				await expect(gitWorkspaceOperation({ ...observer('builder'), auth: { ...observer('builder').auth, can: () => false } }, input)).rejects
					.toMatchObject({ httpStatus: 404 })
				await expect(editGitWorkspace(observer('builder'), { ...input, operationId: 'read-cannot-edit' })).rejects.toMatchObject({ httpStatus: 404 })
				expect((await gitWorkspaceOperation(observer('builder'), input)).state).toBe('completed')
				expect(observedDelegations).toEqual(['delegation'])
				expect((await getGitWorkspace(context, workspace.id)).headSha).toBe(nextSha)
				expect(edits()).toBe(1)
				if (context.auth.authentication?.kind !== 'delegation') throw new Error('expected delegation fixture')
				const writer: GitWorkspaceContext = {
					...context,
					auth: { ...context.auth, authentication: { ...context.auth.authentication, delegationId: 'fresh-writer' } },
				}
				await expect(editGitWorkspace(writer, input)).rejects.toMatchObject({ httpStatus: 409 })
				expect((await editGitWorkspace(writer, { ...input, operationId: 'new-edit', expectedHeadSha: nextSha })).state).toBe('indeterminate')
				expect(editedDelegations).toEqual(['delegation', 'fresh-writer'])
			} finally {
				await fixture.close()
			}
		})

		test('mutations use their narrow action grant and direct OAuth cannot reserve previews', async () => {
			const fixture = await database()
			try {
				const f = await setup(fixture.db)
				if (f.context.auth.authentication?.kind !== 'delegation') throw new Error('expected delegation')
				const narrow = (action: string): GitWorkspaceContext => ({
					...f.context,
					auth: {
						...f.context.auth,
						can: (requested) => requested === action,
						authentication: {
							kind: 'delegation',
							delegationId: `only-${action}`,
							sourceApp: 'builder',
							source: { kind: 'credential', credentialId: 'credential' },
							targets: [{ action, target: { appId: 'app', env: 'stage' } }],
						},
					},
				})
				expect(
					(await editGitWorkspace(
						narrow('source.workspace.write'),
						parseEditGitWorkspaceRequest({
							workspaceId: f.workspace.id,
							operationId: 'narrow-edit',
							expectedHeadSha: sha,
							message: 'Narrow edit',
							files: [{ kind: 'put', path: 'src/app.ts', content: 'new' }],
						}),
					)).state,
				).toBe('completed')
				expect(
					(await previewGitWorkspace(narrow('deploy.trigger'), { workspaceId: f.workspace.id, operationId: 'narrow-preview', expectedHeadSha: nextSha }))
						.state,
				).toBe('completed')
				const oauth: GitWorkspaceContext = {
					...f.context,
					auth: { ...f.context.auth, authentication: { kind: 'oauth', clientId: 'builder', grantId: 'oauth-grant', scopes: [], downstream: [] } },
				}
				await expect(previewGitWorkspace(oauth, { workspaceId: f.workspace.id, operationId: 'oauth-preview', expectedHeadSha: nextSha })).rejects
					.toMatchObject({ httpStatus: 403 })
				expect(await f.context.repositories.gitWorkspaces.operation('oauth-preview')).toBeNull()
			} finally {
				await fixture.close()
			}
		})

		test('each approved workspace receives an exclusive allowlisted namespace', async () => {
			const fixture = await database()
			try {
				const f = await setup(fixture.db)
				const repositories = f.context.repositories
				async function approved(appId: string, namespaceId: string, exclusiveAppId: string) {
					await repositories.registry.createApp({ id: appId, repoUrl: 'github.com/acme/app', githubConnectionId: 'connection', githubInstallationId: 42 })
					const envelope = JSON.stringify({ provider: 'zerops', version: 1, payload: {} })
					if (await repositories.registry.getDeploymentNamespace(namespaceId) === null) {
						await repositories.registry.createDeploymentNamespace({
							id: namespaceId,
							env: 'stage',
							provider: 'zerops',
							exclusiveAppId,
							providerTargetJson: envelope,
							state: 'ready',
						})
					}
					await repositories.registry.upsertAppEnv({
						appId,
						env: 'stage',
						namespaceId,
						publicOrigin: `https://${appId}.example.test`,
						provider: 'zerops',
						providerTargetJson: envelope,
						providerArtifactJson: envelope,
					})
					const app = await repositories.registry.getApp(appId)
					if (app === null) throw new Error('missing approved app')
					const id = uuidv7()
					await repositories.builderConnections.create(
						{
							version: 1,
							attemptId: id,
							provider: 'zerops',
							app: toAppDto(app),
							environment: { env: 'stage', namespaceId, domain: null, publicOrigin: `https://${appId}.example.test`, triggerRef: null },
						},
						id,
						'mem-admin',
					)
					const context: GitWorkspaceContext = {
						...f.context,
						namespaceIds: ['workspace-ns', 'second-ns', 'wrong-owner-ns'],
						auth: {
							...f.context.auth,
							authentication: {
								kind: 'delegation',
								delegationId: 'delegation',
								sourceApp: 'builder',
								source: { kind: 'credential', credentialId: 'credential' },
								targets: [{ action: 'source.workspace.write', target: { appId, env: 'stage' } }],
							},
						},
					}
					return createGitWorkspace(context, { bindingId: id, operationId: `create-${appId}`, expectedHeadSha: sha })
				}
				expect((await approved('second', 'second-ns', 'second')).state).toBe('completed')
				await expect(approved('shared', 'workspace-ns', 'app')).rejects.toMatchObject({ httpStatus: 409 })
				await expect(approved('production', 'production-ns', 'production')).rejects.toMatchObject({ httpStatus: 409 })
				await expect(approved('wrong-owner', 'wrong-owner-ns', 'app')).rejects.toMatchObject({ httpStatus: 409 })
				const { results } = await fixture.db.prepare('SELECT namespace_id FROM git_workspaces ORDER BY namespace_id').all<{ namespace_id: string }>()
				expect(results.map(row => row.namespace_id)).toEqual(['second-ns', 'workspace-ns'])
				expect(
					await repositories.gitWorkspaces.create(
						{ ...f.workspace, id: 'intruder', bindingId: 'intruder-binding', appId: 'second', env: 'other' },
						'd'.repeat(64),
						'workspace-ns',
					),
				).toBe(false)
			} finally {
				await fixture.close()
			}
		})

		test('live Git heads allow external fast forwards and exact historical reads', async () => {
			const fixture = await database()
			try {
				const f = await setup(fixture.db)
				const external = 'c'.repeat(40)
				f.advanceHead(external)
				expect((await getGitWorkspace(f.context, f.workspace.id)).headSha).toBe(external)
				expect((await readGitWorkspaceFiles(f.context, { workspaceId: f.workspace.id, commitSha: sha, paths: ['src/app.ts'] })).commitSha).toBe(sha)
				expect((await listGitWorkspaceFiles(f.context, { workspaceId: f.workspace.id, commitSha: sha })).commitSha).toBe(sha)
				await expect(readGitWorkspaceFiles(f.context, { workspaceId: f.workspace.id, commitSha: 'f'.repeat(40), paths: ['src/app.ts'] })).rejects.toThrow(
					'unrelated',
				)
				await expect(previewGitWorkspace(f.context, { workspaceId: f.workspace.id, operationId: 'stale-preview', expectedHeadSha: sha })).rejects
					.toMatchObject({ httpStatus: 409 })
				expect(
					(await editGitWorkspace(
						f.context,
						parseEditGitWorkspaceRequest({
							workspaceId: f.workspace.id,
							operationId: 'external-edit',
							expectedHeadSha: external,
							message: 'Edit new head',
							files: [{ kind: 'put', path: 'src/app.ts', content: 'new' }],
						}),
					)).state,
				).toBe('completed')
			} finally {
				await fixture.close()
			}
		})

		test('late concurrent source observers cannot roll back newer heads or terminal receipts', async () => {
			const fixture = await database()
			try {
				const f = await setup(fixture.db)
				f.loseResponse()
				const edit = parseEditGitWorkspaceRequest({
					workspaceId: f.workspace.id,
					operationId: 'edit-one',
					expectedHeadSha: sha,
					message: 'First',
					files: [{ kind: 'put', path: 'src/app.ts', content: 'one' }],
				})
				await editGitWorkspace(f.context, edit)
				const port = f.context.source.gitWorkspaces
				if (port === undefined) throw new Error('missing source')
				const entered = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				const delayed: GitWorkspaceContext = {
					...f.context,
					source: {
						...f.context.source,
						gitWorkspaces: {
							...port,
							status: async (request) => {
								const result = await port.status(request)
								entered.resolve()
								await release.promise
								return result
							},
						},
					},
				}
				const slow = gitWorkspaceOperation(delayed, edit)
				await entered.promise
				expect((await gitWorkspaceOperation(f.context, edit)).state).toBe('completed')
				const latest = 'c'.repeat(40)
				f.nextEditHead(latest)
				const second = { ...edit, operationId: 'edit-two', expectedHeadSha: nextSha }
				await editGitWorkspace(f.context, second)
				await gitWorkspaceOperation(f.context, second)
				release.resolve()
				expect((await slow).state).toBe('completed')
				const row = await f.context.repositories.gitWorkspaces.get(f.workspace.id)
				if (row === null) throw new Error('missing workspace')
				expect(workspaceDto(row).headSha).toBe(latest)
				expect(
					(await f.context.repositories.gitWorkspaces.finish({ workspaceId: f.workspace.id, operationId: edit.operationId, state: 'running' })).state,
				).toBe('completed')
			} finally {
				await fixture.close()
			}
		})

		test('existing operation remains observable after recipe drift while new mutations are refused', async () => {
			const fixture = await database()
			try {
				const f = await setup(fixture.db)
				f.loseResponse()
				const input = parseEditGitWorkspaceRequest({
					workspaceId: f.workspace.id,
					operationId: 'drift-edit',
					expectedHeadSha: sha,
					message: 'First',
					files: [{ kind: 'put', path: 'src/app.ts', content: 'one' }],
				})
				await editGitWorkspace(f.context, input)
				await f.context.repositories.registry.upsertAppVar({ appId: 'app', env: 'stage', name: 'NEW_RECIPE', value: 'new' })
				expect((await gitWorkspaceOperation(f.context, input)).state).toBe('completed')
				await expect(editGitWorkspace(f.context, { ...input, operationId: 'drift-new', expectedHeadSha: nextSha })).rejects.toMatchObject({
					httpStatus: 409,
				})
			} finally {
				await fixture.close()
			}
		})

		for (const boundary of ['reserved', 'run', 'before-receipt', 'after-receipt', 'before-queue', 'after-queue']) {
			test(`preview recovers the exact reserved run after crash at ${boundary}`, async () => {
				const fixture = await database()
				try {
					if (
						boundary !== 'reserved' && boundary !== 'run' && boundary !== 'before-receipt' && boundary !== 'after-receipt' && boundary !== 'before-queue'
						&& boundary !== 'after-queue'
					) throw new Error('invalid boundary')
					const f = await setup(fixture.db)
					const crashed: GitWorkspaceContext = {
						...f.context,
						repositories: {
							...f.context.repositories,
							gitWorkspaces: new CrashWorkspaceRepository(fixture.db, boundary),
							runs: new CrashRunRepository(fixture.db, boundary),
						},
						queue: {
							send: async (job) => {
								if (boundary === 'before-queue') throw new Error('process stopped before queue')
								await f.context.queue.send(job)
								if (boundary === 'after-queue') throw new Error('process stopped after queue')
							},
						},
					}
					const input = { workspaceId: f.workspace.id, operationId: 'crash-preview', expectedHeadSha: sha }
					await expect(previewGitWorkspace(crashed, input)).rejects.toThrow('process')
					const reservation = await f.context.repositories.gitWorkspaces.operation(input.operationId)
					if (reservation?.run_id === null || reservation === null) throw new Error('missing durable reservation')
					f.advanceHead(nextSha)
					const restarted = { ...f.context, repositories: createControlRepositories(fixture.db) }
					expect((await gitWorkspaceOperation(restarted, input)).state).toBe('completed')
					const runs = await restarted.repositories.runs.listRuns({ limit: 10 })
					expect(runs).toHaveLength(1)
					expect(runs[0]).toMatchObject({ id: reservation.run_id, commit_sha: sha, ref: f.workspace.workingRef })
					expect(f.queued.length).toBeGreaterThan(0)
					expect(f.queued.every(id => id === reservation.run_id)).toBe(true)
				} finally {
					await fixture.close()
				}
			})
		}

		test('fresh observers report only live active versions matched to pinned runs in the workspace coordinates', async () => {
			const fixture = await database()
			try {
				const { context, workspace } = await setup(fixture.db)
				let externalId: string | null = null
				let observationFails = false
				const observer: GitWorkspaceContext = {
					...context,
					provider: {
						id: 'zerops',
						normalizeRegistration: (input) => input,
						deploy: async () => {
							throw new Error('observation must never deploy')
						},
						observeDeployment: async (input) => {
							expect(input.app.id).toBe('app')
							expect(input.environment.env).toBe('stage')
							if (observationFails) throw new Error('provider unavailable')
							return { externalId }
						},
					},
					auth: {
						...context.auth,
						can: (action) => action === 'source.workspace.read',
						authentication: {
							kind: 'delegation',
							delegationId: 'fresh-observer',
							sourceApp: 'builder',
							source: { kind: 'credential', credentialId: 'credential' },
							targets: [{ action: 'source.workspace.read', target: { appId: 'app', env: 'stage' } }],
						},
					},
				}
				const first = { workspaceId: workspace.id, operationId: 'observed-first', expectedHeadSha: sha }
				const receipt = await previewGitWorkspace(context, first)
				if (receipt.state !== 'completed' || receipt.result.kind !== 'preview' || receipt.result.preview.runId === null) {
					throw new Error('missing preview run')
				}
				const runId = receipt.result.preview.runId
				expect(await gitWorkspaceOperation(observer, first)).toMatchObject({
					result: { preview: { status: 'pending', activeSha: null, versionId: null } },
				})
				await context.repositories.runs.markRunStarted(runId, 'logs')
				await context.repositories.runs.setRunExternalId(runId, 'version-one')
				await context.repositories.runs.markRunFinished(runId, 'succeeded', 0)
				expect(await gitWorkspaceOperation(observer, first)).toMatchObject({ result: { preview: { status: 'indeterminate', activeSha: null } } })
				externalId = 'version-one'
				expect(await gitWorkspaceOperation(observer, first)).toMatchObject({
					result: { preview: { status: 'active', activeSha: sha, versionId: 'version-one' } },
				})
				await editGitWorkspace(
					context,
					parseEditGitWorkspaceRequest({
						workspaceId: workspace.id,
						operationId: 'replacement-edit',
						expectedHeadSha: sha,
						message: 'Replacement',
						files: [{ kind: 'put', path: 'src/app.ts', content: 'replacement' }],
					}),
				)
				const second = { workspaceId: workspace.id, operationId: 'observed-second', expectedHeadSha: nextSha }
				const replacement = await previewGitWorkspace(context, second)
				if (replacement.state !== 'completed' || replacement.result.kind !== 'preview' || replacement.result.preview.runId === null) {
					throw new Error('missing replacement run')
				}
				await context.repositories.runs.markRunStarted(replacement.result.preview.runId, 'replacement-logs')
				await context.repositories.runs.setRunExternalId(replacement.result.preview.runId, 'version-two')
				await context.repositories.runs.markRunFinished(replacement.result.preview.runId, 'failed', 1)
				expect(await gitWorkspaceOperation(observer, second)).toMatchObject({
					result: { preview: { status: 'failed', requestedSha: nextSha, activeSha: sha, versionId: 'version-one' } },
				})
				externalId = 'version-two'
				expect(await gitWorkspaceOperation(observer, first)).toMatchObject({
					result: { preview: { status: 'indeterminate', activeSha: nextSha, versionId: 'version-two' } },
				})
				externalId = 'manual-version'
				const evidence = await context.repositories.runs.getDeliveryEvidence(runId)
				if (evidence?.registrationSha256 === null || evidence === null) throw new Error('missing pinned recipe')
				await context.repositories.registry.createApp({ id: 'foreign', repoUrl: 'https://github.com/acme/foreign' })
				const pinned = { appId: 'app', env: 'stage', ref: workspace.workingRef, registrationSha256: evidence.registrationSha256 }
				for (
					const wrong of [
						{ ...pinned, id: 'foreign-app-run', appId: 'foreign' },
						{ ...pinned, id: 'foreign-env-run', env: 'production' },
						{ ...pinned, id: 'foreign-branch-run', ref: 'refs/heads/other' },
						{ ...pinned, id: 'foreign-recipe-run', registrationSha256: 'f'.repeat(64) },
					]
				) {
					await context.repositories.runs.createRun({ ...wrong, commitSha: nextSha, trigger: 'manual' })
					await context.repositories.runs.markRunStarted(wrong.id, 'unrelated-logs')
					await context.repositories.runs.setRunExternalId(wrong.id, 'manual-version')
					await context.repositories.runs.markRunFinished(wrong.id, 'succeeded', 0)
				}
				expect(await gitWorkspaceOperation(observer, first)).toMatchObject({
					result: { preview: { status: 'indeterminate', activeSha: null, versionId: null } },
				})
				externalId = 'version-one'
				observationFails = true
				expect(await gitWorkspaceOperation(observer, first)).toMatchObject({
					result: { preview: { status: 'indeterminate', activeSha: null, versionId: null } },
				})
			} finally {
				await fixture.close()
			}
		})

		test('expired authority settles only through read-only terminal evidence; cancellation and terminal crash fences recover', async () => {
			const fixture = await database()
			try {
				const f = await setup(fixture.db)
				let terminal = false
				let reconciles = 0
				const provider: NonNullable<GitWorkspaceContext['provider']> = {
					id: 'zerops',
					normalizeRegistration: input => input,
					deploy: async () => {
						throw new Error('not dispatched here')
					},
					observeRun: async () => ({ state: terminal ? 'terminal' : 'running' }),
					reconcile: async () => {
						reconciles++
						return { state: 'succeeded' }
					},
					cancel: async () => ({ state: terminal ? 'settled' : 'pending' }),
				}
				async function dispatched(operationId: string) {
					const receipt = await previewGitWorkspace(f.context, { workspaceId: f.workspace.id, operationId, expectedHeadSha: sha })
					if (receipt.state !== 'completed' || receipt.result.kind !== 'preview' || receipt.result.preview.runId === null) throw new Error('missing run')
					const id = receipt.result.preview.runId
					await f.context.repositories.runs.markRunStarted(id, 'logs')
					await f.context.repositories.runs.setRunExternalId(id, `${operationId}-external`)
					const run = await f.context.repositories.runs.getRun(id)
					if (run === null) throw new Error('missing run')
					const lock = makeFakeLock(fixture.db)
					const key = `${run.app_id}:${run.env}`
					expect(await lock.acquire(key, operationId)).toBe(true)
					expect(
						await f.context.repositories.runs.beginProviderEffect(run, {
							holder: operationId,
							nowMs: Date.now(),
							expectedProviderStateJson: run.provider_state_json,
						}),
					).toBe(true)
					await lock.release(key, operationId)
					return run
				}
				const run = await dispatched('expired')
				const deps = {
					repositories: f.context.repositories,
					provider,
					lock: makeFakeLock(fixture.db),
					authorizeWorkspace: async () => {
						throw new Error('expired delegation')
					},
				}
				await reconcileProviderRuns(deps)
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(true)
				expect((await deps.repositories.runs.getRun(run.id))?.status).toBe('running')
				terminal = true
				await reconcileProviderRuns(deps)
				expect((await deps.repositories.runs.getRun(run.id))?.status).toBe('failed')
				expect(await fixture.db.prepare('SELECT terminal_reason FROM runs WHERE id = ?').bind(run.id).first<{ terminal_reason: string | null }>())
					.toEqual({
						terminal_reason: 'authority-expired',
					})
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(false)
				expect(reconciles).toBe(0)
				const cancelling = await dispatched('cancelling')
				terminal = false
				await cancelDeploy(deps, cancelling)
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(true)
				terminal = true
				await reconcileProviderRuns(deps)
				expect((await deps.repositories.runs.getRun(cancelling.id))?.status).toBe('failed')
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(false)
				const crashed = await dispatched('terminal-crash')
				await deps.repositories.runs.markRunFinished(crashed.id, 'failed', null)
				terminal = false
				await reconcileProviderRuns(deps)
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(true)
				terminal = true
				await reconcileProviderRuns(deps)
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(false)
				expect(reconciles).toBe(0)
				const runnerFinished = await dispatched('runner-finished')
				await deps.repositories.runs.markRunFinished(runnerFinished.id, 'succeeded', 0)
				terminal = false
				await reconcileProviderRuns(deps)
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(true)
				terminal = true
				await reconcileProviderRuns(deps)
				expect(await deps.repositories.runs.hasUnresolvedEffect('app', 'stage')).toBe(false)
				expect((await deps.repositories.runs.getRun(runnerFinished.id))?.status).toBe('succeeded')
			} finally {
				await fixture.close()
			}
		})

		test('unknown provider effect survives lease loss, repository recreation and stale sweep', async () => {
			const fixture = await database()
			try {
				const repositories = createControlRepositories(fixture.db)
				await repositories.registry.createApp({ id: 'plain', repoUrl: 'https://github.com/acme/plain' })
				const envelope = JSON.stringify({ provider: 'memory', version: 1, payload: {} })
				await repositories.registry.upsertAppEnv({
					appId: 'plain',
					env: 'stage',
					namespaceId: null,
					provider: 'memory',
					providerTargetJson: envelope,
					providerArtifactJson: envelope,
				})
				for (const id of ['first', 'second']) {
					await repositories.runs.createRun({ id, appId: 'plain', env: 'stage', ref: 'refs/heads/main', trigger: 'manual', commitSha: sha })
				}
				let effects = 0
				let clock = 1
				const locks = new SqlDeployLocks(fixture.db, { now: () => clock })
				const lock = {
					acquire: (key: string, holder: string) => locks.acquire(key, holder, 10),
					renew: (key: string, holder: string) => locks.renew(key, holder, 10),
					release: (key: string, holder: string) => locks.release(key, holder),
				}
				const deps: RunDeps = {
					ownershipTiming: {
						now: () => clock,
						ttlMs: 10,
						pollMs: 1000,
						wait: (_ms, signal) =>
							new Promise((_resolve, reject) => {
								signal.throwIfAborted()
								signal.addEventListener('abort', () => reject(signal.reason), { once: true })
							}),
					},
					repositories,
					secrets: { resolveSecret: async () => '' },
					lock,
					logs: { put: async () => {} },
					provider: {
						id: 'memory',
						normalizeRegistration: (input) => input,
						deploy: async () => {
							effects++
							clock = 100
							expect((await executeDeploy({ ...deps, repositories: createControlRepositories(fixture.db) }, { runId: 'second' })).status).toBe('deferred')
							throw new Error('remote accepted, response lost')
						},
					},
				}
				expect((await executeDeploy(deps, { runId: 'first' })).status).toBe('running')
				const restarted = { ...deps, repositories: createControlRepositories(fixture.db) }
				await sweepStaleRuns(restarted, -1)
				expect((await restarted.repositories.runs.getRun('first'))?.status).toBe('running')
				await fixture.db.prepare("UPDATE runs SET status = 'pending' WHERE id = 'second'").run()
				expect((await executeDeploy(restarted, { runId: 'second' })).status).toBe('deferred')
				expect(effects).toBe(1)
			} finally {
				await fixture.close()
			}
		})
	})
}
