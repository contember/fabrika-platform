// A namespace's database against a Cloud SQL in memory: made once and only for a member with a table, recorded before it
// is asked for, refused without failing the pass, and never replaced by an empty one.

import { contractDigest } from '@fabrika/auth-core'
import type { ProviderDeploymentNamespace, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { gcpAppArtifactCodec, type GcpAppTarget, gcpNamespaceTargetCodec } from '../codecs'
import { GoogleError } from '../google/rest'
import { gcpNamespaceTargetEnvelope, type GcpProxySource } from '../namespace'
import { checkGcpDatabaseKey, followGcpDatabase, gcpDatabasePassword, needsGcpDatabase, startGcpDatabase } from '../namespace-database'
import { fakeDatabases } from './helpers/fake-databases'

const installation: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika' }
const proxySource: GcpProxySource = { repository: { owner: 'example', name: 'platform' }, commitSha: 'd'.repeat(40) }
const NAME = 'n6-shared-prod'
const KEY = '5'.repeat(64)

const { github: _, ...mounts } = notesArtifact.mounts
const memberOf = (change: Partial<typeof notesArtifact>): ProviderNamespaceMember => {
	const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {}, mounts, ...change }
	const digest = contractDigest(contract)
	return {
		appId: 'notes',
		env: 'prod',
		domain: 'notes.example.com',
		artifact: { provider: 'gcp', version: 1, payload: gcpAppArtifactCodec.encode({ contractDigest: digest, healthPath: '/healthz' }) },
		access: { contract, contractDigest: digest, schema: schemaFromContract(contract), checker: '0.9.1' },
	}
}
const stateless = memberOf({})
const stateful = memberOf({ tables: notesArtifact.tables })

test('a member needs the database for its tables and for what the framework keeps there', () => {
	expect(needsGcpDatabase([stateless])).toBe(false)
	const { tables, jobs, files } = notesArtifact
	for (const change of [{ tables }, { jobs }, { files }, { mounts: notesArtifact.mounts }, { notifications: true as const }]) {
		expect({ change: Object.keys(change), needs: needsGcpDatabase([stateless, memberOf(change)]) }).toEqual({
			change: Object.keys(change),
			needs: true,
		})
	}
})

const planned: ProviderDeploymentNamespace = {
	id: 'shared',
	env: 'prod',
	target: gcpNamespaceTargetEnvelope({
		projectId: installation.projectId,
		region: installation.region,
		cluster: installation.cluster,
		kubernetesNamespace: NAME,
		sizing: 'cheap',
		proxyRepository: 'example/platform',
		proxyCommitSha: proxySource.commitSha,
	}),
}
const recordOf = (namespace: ProviderDeploymentNamespace) => {
	const { databaseState, databaseRefusal } = gcpNamespaceTargetCodec.decode(namespace.target.payload)
	return [databaseState, databaseRefusal]
}

function setup() {
	const google = fakeDatabases()
	const log: string[] = []
	const state = { held: true }
	const context = { installation, proxySource, databases: google.client, databaseKey: KEY }
	const input = (namespace: ProviderDeploymentNamespace, members: readonly ProviderNamespaceMember[] = [stateful]) => ({
		namespace,
		members,
		events: {
			checkpoint: async (written: ProviderDeploymentNamespace) => {
				log.push(`${recordOf(written).join(' ')}, ${google.creates.length} created`)
			},
			boundary: async () => {
				if (!state.held) throw new Error('the lease is lost')
			},
		},
		signal: new AbortController().signal,
	})
	/** One pass: the start, then one look. */
	const pass = async (namespace: ProviderDeploymentNamespace, members?: readonly ProviderNamespaceMember[]) => {
		const started = await startGcpDatabase(context, input(namespace, members))
		return started.settled ? started : followGcpDatabase(context, input(started.namespace, members))
	}
	return { google, log, state, pass, follow: (namespace: ProviderDeploymentNamespace) => followGcpDatabase(context, input(namespace)) }
}

const googleFailure = (code: string, status: number, retryable = false) => new GoogleError('CloudSql.Call', code, status, retryable)

describe("a namespace's database", () => {
	test('is not made for members without a table', async () => {
		const { google, pass } = setup()
		// Not even asked about.
		google.state.getFailure = googleFailure('notAuthorized', 403)
		expect(await pass(planned, [stateless])).toEqual({ namespace: planned, settled: true })
		expect(google.creates).toEqual([])
	})

	test('is recorded before it is asked for, made once, and settled when it serves', async () => {
		const { google, log, pass } = setup()
		const first = await pass(planned, [stateless, stateful])
		expect(first.settled).toBe(false)
		expect(log).toEqual(['requested , 0 created'])
		expect(google.creates).toEqual([{
			name: NAME,
			request: {
				region: 'europe-west3',
				labels: { 'managed-by': 'fabrika', 'fabrika-namespace': 'shared', 'fabrika-environment': 'prod' },
				password: gcpDatabasePassword(KEY, NAME),
			},
		}])
		google.settle(NAME)
		const served = await pass(first.namespace)
		expect([served.settled, ...recordOf(served.namespace)]).toEqual([true, 'ready', undefined])
		expect((await pass(served.namespace)).namespace).toBe(served.namespace)
		expect(google.creates).toHaveLength(1)
	})

	test('that served and is gone is not replaced by an empty one, and one that was never made is asked for again', async () => {
		const { google, pass } = setup()
		const requested = await pass(planned)
		google.instances.clear()
		await pass(requested.namespace)
		expect(google.creates).toHaveLength(2)
		google.settle(NAME)
		const served = await pass(requested.namespace)
		google.instances.clear()
		const gone = await pass(served.namespace)
		expect([gone.settled, ...recordOf(gone.namespace)]).toEqual([true, 'ready', 'InstanceGone'])
		expect(google.creates).toHaveLength(2)
	})

	test('that cannot be used is refused, which fails no pass and ends once it can be', async () => {
		const { google, pass } = setup()
		const requested = (await pass(planned)).namespace
		const cases = [
			[{ labels: { 'managed-by': 'fabrika', 'fabrika-namespace': 'other', 'fabrika-environment': 'prod' } }, 'InstanceOfOther'],
			[{ region: 'us-central1' }, 'InstanceInOtherRegion'],
			[{ state: 'down' }, 'InstanceDown'],
			[{ address: null }, 'InstanceNotConnected'],
			[{ host: null }, 'InstanceNotConnected'],
		] as const
		const made = google.instances.get(NAME)
		if (made === undefined) throw new Error('no instance')
		for (const [change, reason] of cases) {
			google.instances.set(NAME, made)
			google.settle(NAME, change)
			const refused = await pass(requested)
			expect([refused.settled, ...recordOf(refused.namespace)]).toEqual([true, 'requested', reason])
			google.instances.set(NAME, made)
			google.settle(NAME)
			expect(recordOf((await pass(refused.namespace)).namespace)).toEqual(['ready', undefined])
		}
	})

	test('Google refuses is recorded with its code; a call that may be answered later is not a refusal', async () => {
		const { google, pass } = setup()
		google.state.createFailure = googleFailure('quotaExceeded', 403)
		const refused = await pass(planned)
		expect([refused.settled, ...recordOf(refused.namespace)]).toEqual([true, 'requested', 'quotaExceeded'])
		google.state.createFailure = null
		const requested = (await pass(refused.namespace)).namespace
		expect(recordOf(requested)).toEqual(['requested', undefined])
		google.state.getFailure = googleFailure('backendError', 503, true)
		expect(await pass(requested)).toEqual({ namespace: requested, settled: false })
	})

	test('whose first request never reached Google is asked for again while the pass waits', async () => {
		const { google, pass, follow } = setup()
		google.state.getFailure = googleFailure('backendError', 503, true)
		const { namespace } = await pass(planned)
		expect(google.creates).toEqual([])
		google.state.getFailure = null
		expect(recordOf((await follow(namespace)).namespace)).toEqual(['requested', undefined])
		expect(google.creates).toHaveLength(1)
	})

	test('that has served, or was refused, is waited for no more: no answer and a maintenance leave what is recorded', async () => {
		const { google, pass } = setup()
		const requested = (await pass(planned)).namespace
		google.settle(NAME)
		const served = (await pass(requested)).namespace
		google.settle(NAME, { state: 'down' })
		const refused = (await pass(requested)).namespace
		for (const namespace of [served, refused]) {
			google.settle(NAME, { state: 'working' })
			expect(await pass(namespace)).toEqual({ namespace, settled: true })
			google.state.getFailure = googleFailure('backendError', 503, true)
			expect(await pass(namespace)).toEqual({ namespace, settled: true })
			google.state.getFailure = null
		}
	})

	test('is not asked for once the lease is lost', async () => {
		const { google, state, pass } = setup()
		state.held = false
		await expect(pass(planned)).rejects.toThrow('the lease is lost')
		expect(google.creates).toEqual([])
	})
})

test('a password follows from the key and the name alone, and a malformed key is refused without being quoted', () => {
	expect(gcpDatabasePassword(KEY, NAME)).toMatch(/^Fd1[0-9a-f]{64}$/)
	expect(gcpDatabasePassword(KEY, NAME)).toBe(gcpDatabasePassword(KEY, NAME))
	expect(gcpDatabasePassword(KEY, 'n6-shared-stage')).not.toBe(gcpDatabasePassword(KEY, NAME))
	expect(gcpDatabasePassword('6'.repeat(64), NAME)).not.toBe(gcpDatabasePassword(KEY, NAME))
	expect(() => checkGcpDatabaseKey('hunter2')).toThrow(/^gcp: the database key is not 64 hexadecimal digits$/)
})
