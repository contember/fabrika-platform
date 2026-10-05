import type { AuthContext } from '@fabrika/auth'
import {
	defaultDeliveryAutomationRules,
	type DeliverySourceOperationIdentityDto,
	deliverySourceOperationRequestSha256,
} from '@fabrika/control-contract'
import { expect, test } from 'bun:test'
import { createDeliveryPublication, decideDeliveryAutomation, type DeliveryWorkflowContext } from '../api/delivery-workflow'
import { toAppDto } from '../api/registry/apps'
import { READ_ONLY_DELIVERY_COMPILATION } from '../delivery-compilation'
import { HttpDeliverySourceCompiler } from '../node/delivery-compiler'
import { unavailableSourceConnection } from '../source-connection-port'
import { createHarness } from './helpers/harness'
import { allowAllAuth } from './helpers/iam'

const base = 'b'.repeat(40)
const input = {
	operationId: 'compile',
	sourceBindingId: '019c7654-1234-7123-8123-123456789012',
	revisionId: 'revision',
	revisionDigest: 'd'.repeat(64),
	modelFiles: [{ path: 'src/app.ts', content: 'export default 1\n' }],
	commitMessage: 'Publish exact revision',
}
const output = { modelPaths: ['src/app.ts'], compiledFiles: [{ path: 'package.json', content: '{"private":true}\n' }] }
type CompileOutput = typeof output

function deferred<T>() {
	let resolve: (value: T) => void = () => {
		throw new Error('uninitialized deferred')
	}
	const promise = new Promise<T>((accept) => {
		resolve = accept
	})
	return { promise, resolve }
}

async function fixture() {
	let clock = Math.floor(Date.now() / 1000)
	let observations = 0
	const harness = createHarness(() => clock)
	const { repositories } = harness
	await repositories.registry.createApp({
		id: 'app',
		repoUrl: 'https://github.com/acme/app',
		githubInstallationId: 123,
		ownerPrincipalId: 'mem-admin',
	})
	await repositories.registry.upsertAppEnv({
		appId: 'app',
		env: 'stage',
		provider: 'cloudflare',
		namespaceId: null,
		providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
		providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
	})
	const app = await repositories.registry.getApp('app')
	if (app === null) throw new Error('fixture app missing')
	await repositories.builderConnections.create(
		{
			version: 1,
			attemptId: input.sourceBindingId,
			provider: 'cloudflare',
			app: toAppDto(app),
			environment: { env: 'stage', namespaceId: null, domain: null, publicOrigin: null, triggerRef: null },
		},
		'selection',
		'mem-admin',
	)
	await repositories.delivery.setPlatform({
		version: 1,
		revision: 1,
		organization: 'acme',
		rules: defaultDeliveryAutomationRules(),
		updatedAt: clock,
		updatedBy: 'admin',
	}, null)
	const auth: AuthContext = {
		...allowAllAuth(),
		authentication: {
			kind: 'delegation',
			delegationId: 'delegation',
			sourceApp: 'builder',
			source: { kind: 'credential', credentialId: 'server-credential' },
			targets: [
				{ action: 'source.pull-request.create', target: { appId: 'app', env: 'stage' } },
				{ action: 'delivery.decide', target: { appId: 'app', env: 'stage' } },
			],
		},
	}
	const c: DeliveryWorkflowContext = {
		repositories,
		auth,
		now: () => clock,
		signal: new AbortController().signal,
		source: {
			...unavailableSourceConnection('cloudflare'),
			observations: {
				observe: async (request) => {
					observations++
					return {
						source: request.sourceBinding,
						registration: request.registration,
						observedAt: clock,
						baseCommitSha: base,
						headCommitSha: null,
						requiredChecks: [],
						checks: [],
						pullRequest: null,
						protection: { baseCommitSha: base, headCommitSha: null, state: 'unknown' },
					}
				},
			},
		},
	}
	return {
		c,
		harness,
		observations: () => observations,
		advance: () => {
			clock += 3600
		},
		row: () =>
			harness.sqlite.query<{ publication_id: string; reservation_json: string; intent_json: string | null }, []>(
				'SELECT publication_id, reservation_json, intent_json FROM delivery_publications',
			).get(),
		claim: () =>
			harness.sqlite.query<{ owner_id: string; read_only: number; output_sha256: string | null; conflicted: number }, []>(
				'SELECT owner_id, read_only, output_sha256, conflicted FROM delivery_compilation_claims',
			).get(),
	}
}

test('failed read-only compilation retries the stored request, publication id, observation and timestamp exactly', async () => {
	const f = await fixture()
	const requests: string[] = []
	const compiler = {
		compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
		compile: async (request: Parameters<NonNullable<DeliveryWorkflowContext['compiler']>['compile']>[0]) => {
			const { signal: _signal, ...stored } = request
			requests.push(JSON.stringify(stored))
			if (requests.length === 1) throw new Error('compiler interrupted')
			return output
		},
	}
	const c = { ...f.c, compiler }
	await expect(createDeliveryPublication(c, input)).rejects.toMatchObject({ httpStatus: 503 })
	const reserved = f.row()
	if (reserved === null) throw new Error('publication reservation missing')
	const firstClaim = f.claim()
	if (firstClaim === null) throw new Error('compilation claim missing')
	f.advance()
	const publication = await createDeliveryPublication(c, input)
	expect(publication.publication.publicationId).toBe(reserved.publication_id)
	expect(f.row()?.reservation_json).toBe(reserved?.reservation_json)
	expect(f.claim()?.owner_id).not.toBe(firstClaim.owner_id)
	expect(f.claim()?.output_sha256).toBe(publication.publication.trustedConfigSha256)
	expect(requests).toHaveLength(2)
	expect(requests[1]).toBe(requests[0])
	expect(f.observations()).toBe(1)
	expect(await createDeliveryPublication(c, input)).toEqual(publication)
	expect(requests).toHaveLength(2)
})

test('overlapping read-only readers agree on one immutable result and only the current owner can accept it', async () => {
	const f = await fixture()
	const started = deferred<void>()
	const oldOutput = deferred<CompileOutput>()
	let calls = 0
	const c = {
		...f.c,
		compiler: {
			compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
			compile: async () => {
				calls++
				if (calls === 1) {
					started.resolve()
					return oldOutput.promise
				}
				return output
			},
		},
	}
	const oldReader = createDeliveryPublication(c, input)
	await started.promise
	const original = f.row()
	if (original === null) throw new Error('publication reservation missing')
	const owner = f.claim()?.owner_id
	if (owner === undefined) throw new Error('compilation owner missing')
	const current = await createDeliveryPublication(c, input)
	expect(f.claim()?.owner_id).not.toBe(owner)
	expect(current.publication.publicationId).toBe(original.publication_id)
	oldOutput.resolve(output)
	expect(await oldReader).toEqual(current)
	expect(f.claim()?.conflicted).toBe(0)
	expect(calls).toBe(2)
})

test('a late conflicting compiler response cannot replace accepted output or admit a queued publication', async () => {
	const f = await fixture()
	const started = deferred<void>()
	const oldOutput = deferred<CompileOutput>()
	let calls = 0
	const c = {
		...f.c,
		compiler: {
			compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
			compile: async () => {
				calls++
				if (calls === 1) {
					started.resolve()
					return oldOutput.promise
				}
				return output
			},
		},
	}
	const oldReader = createDeliveryPublication(c, input).then(
		(value) => ({ ok: true, value }),
		(error: unknown) => ({ ok: false, error }),
	)
	await started.promise
	const publication = await createDeliveryPublication(c, input)
	const decision = await decideDeliveryAutomation(c, { kind: 'publish', publication: publication.publication })
	const accepted = f.row()
	const workflow = c.repositories.delivery.workflow
	const stored = await workflow.getPublication(publication.publication.publicationId)
	if (stored === null) throw new Error('accepted publication missing')
	const request = {
		kind: 'publish',
		request: { operationId: 'queued-publish', decisionId: decision.decisionId, publicationId: publication.publication.publicationId },
		intent: stored.intent,
	}
	const operation = { ...request, kind: 'publish' } satisfies Parameters<typeof workflow.reserveOperation>[1]
	const identity: DeliverySourceOperationIdentityDto = {
		operationId: 'queued-publish',
		source: publication.publication.source,
		actor: decision.actor,
		requestSha256: await deliverySourceOperationRequestSha256(operation, publication.publication.source, decision.actor),
	}
	await workflow.reserveOperation(identity, operation)
	oldOutput.resolve({ ...output, compiledFiles: [{ path: 'package.json', content: '{"private":false}\n' }] })
	expect(await oldReader).toMatchObject({ ok: false, error: { httpStatus: 409 } })
	expect(f.row()?.intent_json).toBe(accepted?.intent_json)
	expect(f.claim()?.conflicted).toBe(1)
	expect(await workflow.claimOperation('queued-publish', decision, decision.createdAt)).toBe(false)
	expect((await workflow.getOperation('queued-publish'))?.dispatched).toBe(false)
	await expect(createDeliveryPublication(c, input)).rejects.toMatchObject({ httpStatus: 409 })
	await expect(workflow.getPublication(publication.publication.publicationId)).rejects.toThrow()
	expect(calls).toBe(2)
})

test('unknown compiler semantics never reclaim a pending owner through time or a later capability upgrade', async () => {
	const f = await fixture()
	let calls = 0
	const compiler = {
		compile: async () => {
			calls++
			throw new Error('interrupted')
		},
	}
	await expect(createDeliveryPublication({ ...f.c, compiler }, input)).rejects.toMatchObject({ httpStatus: 503 })
	const owner = f.claim()?.owner_id
	f.advance()
	await expect(createDeliveryPublication({ ...f.c, compiler }, input)).rejects.toMatchObject({ httpStatus: 503 })
	const upgradedCompiler = { ...compiler, compilationSemantics: READ_ONLY_DELIVERY_COMPILATION }
	await expect(createDeliveryPublication({ ...f.c, compiler: upgradedCompiler }, input))
		.rejects.toMatchObject({ httpStatus: 503 })
	expect(f.claim()?.owner_id).toBe(owner)
	expect(f.claim()?.read_only).toBe(0)
	expect(calls).toBe(1)
})

test('a recovered publication still grants only one permanent queued Source dispatch claim', async () => {
	const f = await fixture()
	let attempts = 0
	const compiler = {
		compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
		compile: async () => {
			attempts++
			if (attempts === 1) throw new Error('compiler unavailable')
			return output
		},
	}
	const c = { ...f.c, compiler }
	await expect(createDeliveryPublication(c, input)).rejects.toMatchObject({ httpStatus: 503 })
	const publication = await createDeliveryPublication(c, input)
	const decision = await decideDeliveryAutomation(c, { kind: 'publish', publication: publication.publication })
	const workflow = c.repositories.delivery.workflow
	const stored = await workflow.getPublication(publication.publication.publicationId)
	if (stored === null) throw new Error('publication missing')
	const operation = {
		kind: 'publish',
		request: { operationId: 'queued-publish', decisionId: decision.decisionId, publicationId: publication.publication.publicationId },
		intent: stored.intent,
	} satisfies Parameters<typeof workflow.reserveOperation>[1]
	const identity = {
		operationId: 'queued-publish',
		source: publication.publication.source,
		actor: decision.actor,
		requestSha256: await deliverySourceOperationRequestSha256(operation, publication.publication.source, decision.actor),
	}
	await workflow.reserveOperation(identity, operation)
	expect(await workflow.claimOperation('queued-publish', decision, decision.createdAt)).toBe(true)
	f.advance()
	expect(await createDeliveryPublication(c, input)).toEqual(publication)
	expect(await workflow.claimOperation('queued-publish', decision, decision.createdAt)).toBe(false)
	expect((await workflow.getOperation('queued-publish'))?.dispatched).toBe(true)
	expect(attempts).toBe(2)
})

test('authoritative revision digest mismatch fences recovery permanently and changed input cannot reuse its identity', async () => {
	const f = await fixture()
	let calls = 0
	const compiler = new HttpDeliverySourceCompiler({
		endpoint: 'http://builder.internal/private/compile',
		key: 'k'.repeat(32),
		compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
		fetch: async () => {
			calls++
			return Response.json({
				revision: {
					id: input.revisionId,
					digest: input.revisionDigest,
					files: input.modelFiles,
					plan: { summary: 'Application', decisions: [], acceptance: ['Responds'] },
				},
				...output,
			})
		},
	})
	const c = { ...f.c, compiler }
	await expect(createDeliveryPublication(c, input)).rejects.toMatchObject({ httpStatus: 409 })
	expect(f.claim()?.conflicted).toBe(1)
	await expect(createDeliveryPublication(c, input)).rejects.toMatchObject({ httpStatus: 409 })
	await expect(createDeliveryPublication(c, { ...input, revisionDigest: 'e'.repeat(64) })).rejects.toMatchObject({ httpStatus: 409 })
	await expect(createDeliveryPublication(c, { ...input, commitMessage: 'Retargeted' })).rejects.toMatchObject({ httpStatus: 409 })
	expect(f.row()?.intent_json).toBeNull()
	expect(calls).toBe(1)
})
