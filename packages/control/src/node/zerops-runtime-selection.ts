import { uuidv7 } from '@fabrika/auth-core'
import { jsonValueSchema } from '@fabrika/data-contract'
import { canonicalJson } from '@fabrika/data-core'
import type { SqlDatabase } from '@fabrika/platform'
import { SqlDeployLocks } from '@fabrika/platform'
import {
	ensureNamespaceProxyIam,
	parseZeropsRuntimeRolePlacementBinding,
	waitForProcess,
	ZEROPS_ACTIVE,
	ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE,
	ZEROPS_NAMESPACE_IAM_KEY_VARIABLE,
	ZEROPS_PROCESS_FINISHED,
	ZEROPS_PROCESS_TERMINAL,
	ZEROPS_TERMINAL,
	type ZeropsApi,
	zeropsRuntimePlacementSourceIdentity,
	type ZeropsRuntimeRolePlacementBinding,
	type ZeropsServiceEnvProcessApi,
	type ZeropsServiceEnvUpdateProcessApi,
} from '@fabrika/provider-zerops'
import { encodeProxyManifestJson, FABRIKA_PROXY_MANIFEST_JSON, parseProxyManifestJson, type ProxyManifest } from '@fabrika/proxy-contract'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { NamespaceEffectRepository, type NamespaceInvocation } from '../db/namespace-effects'
import { ControlRegistryRepository } from '../db/registry'
import { NamespaceOwnership } from '../namespace-ownership'
import { createProxyHeadStore } from './zerops-runtime-selection-head'
export { createZeropsProxyHeadCustody, type ZeropsApprovedProxyHead, type ZeropsNamespaceOwnershipCoordinates } from './zerops-runtime-selection-head'
export { ZEROPS_RUNTIME_SELECTION_MIGRATIONS } from './zerops-runtime-selection-migrations'

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const versionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const selectionSchema = z.object({
	operationId: id,
	namespaceId: id,
	appId: id,
	env: id,
	revisionId: id,
	sourceGeneration: digest,
	migrationSha256: digest,
	expectedManifestSha256: digest,
	expectedProxyVersionId: versionId,
}).strict()

export type ZeropsRuntimeSelectionRequest = z.infer<typeof selectionSchema>
export function parseZeropsRuntimeSelectionRequest(value: unknown): ZeropsRuntimeSelectionRequest {
	return selectionSchema.parse(value)
}
const scopeSchema = z.object({ namespaceId: id, appId: id, env: id }).strict()
export type ZeropsRuntimeSelectionScope = z.infer<typeof scopeSchema>
export function parseZeropsRuntimeSelectionScope(value: unknown): ZeropsRuntimeSelectionScope {
	return scopeSchema.parse(value)
}
export interface ZeropsRuntimeSelectionPredecessor extends ZeropsRuntimeSelectionScope {
	readonly expectedProxyVersionId: string
	readonly expectedManifestSha256: string
	readonly publicOrigin: string
}
export interface ZeropsRuntimeSelectionCandidate {
	readonly placement: ZeropsRuntimeRolePlacementBinding
	readonly trustedVersionId: string
	readonly generatedVersionId: string
	readonly datasetId: string
	readonly generation: string
	readonly sourceGeneration: string
	readonly executionFence: number
	readonly definitionSha256: string
	readonly migrationSha256: string
}

const candidateSchema = z.object({
	placement: z.unknown().transform(parseZeropsRuntimeRolePlacementBinding),
	trustedVersionId: versionId,
	generatedVersionId: versionId,
	datasetId: id,
	generation: digest,
	sourceGeneration: digest,
	executionFence: z.number().int().min(1).max(2147483647),
	definitionSha256: digest,
	migrationSha256: digest,
}).strict().refine(candidate => {
	const source = zeropsRuntimePlacementSourceIdentity(candidate.placement)
	return source.kind !== 'preview' || candidate.sourceGeneration === source.preparedArtifactSha256
}, 'candidate must retain its exact prepared source generation')
export function parseZeropsRuntimeSelectionCandidate(value: unknown): ZeropsRuntimeSelectionCandidate {
	return candidateSchema.parse(value)
}
const namespaceSchema = z.object({
	namespaceId: id,
	projectId: versionId,
	proxyServiceId: versionId,
	proxyBuildFromGit: z.string().url().max(2048),
	proxyBuildCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
	approvedManifestJson: z.string().max(256 * 1024),
	approvedProxyVersionId: versionId,
}).strict()
export type ZeropsRuntimeSelectionNamespace = z.infer<typeof namespaceSchema>
export function parseZeropsRuntimeSelectionNamespace(value: unknown): ZeropsRuntimeSelectionNamespace {
	const namespace = namespaceSchema.parse(value)
	const source = new URL(namespace.proxyBuildFromGit)
	if (source.protocol !== 'https:' || source.username || source.password) fail()
	parseZeropsSelectionManifest(namespace.approvedManifestJson)
	return namespace
}

export interface ZeropsRuntimeSelectionProbe {
	/** Exercise the real trusted frontdoor/generated/Data bridge with dedicated synthetic authority and this call ceiling. */
	probe(input: {
		readonly candidate: ZeropsRuntimeSelectionCandidate
		readonly candidateSha256: string
		readonly maxCalls: 32
		readonly signal: AbortSignal
	}): Promise<{
		readonly state: 'healthy' | 'unhealthy' | 'unknown'
		readonly candidateSha256: string
		readonly kernelHealthy: boolean
		readonly generatedHealthy: boolean
		readonly registrationEnabled: boolean
	}>
	/** Verify the running proxy's baked manifest/Caddy artifact and build commit, not just its environment or health URL. */
	inspectProxy(input: {
		readonly namespace: ZeropsRuntimeSelectionNamespace
		readonly candidate: ZeropsRuntimeSelectionCandidate | null
		readonly manifestJson: string
		readonly proxyVersionId: string
		readonly signal: AbortSignal
	}): Promise<{
		readonly state: 'verified' | 'unknown'
		readonly proxyVersionId: string
		readonly manifestSha256: string
		readonly proxyBuildCommitSha: string
	}>
}

export type ZeropsRuntimeSelectionApi =
	& Pick<ZeropsApi, 'listServiceEnv' | 'getProcess' | 'triggerPipeline' | 'getAppVersion'>
	& ZeropsServiceEnvProcessApi
	& ZeropsServiceEnvUpdateProcessApi

export interface ZeropsRuntimeSelectionOptions {
	readonly sql: SqlDatabase
	readonly registry: {
		resolveNamespace(namespaceId: string, signal: AbortSignal): Promise<ZeropsRuntimeSelectionNamespace>
		resolveCandidate(request: ZeropsRuntimeSelectionRequest, signal: AbortSignal): Promise<ZeropsRuntimeSelectionCandidate>
		/** Resolve every live runtime-role upstream from private allocation/selection custody; reject unregistered runtime routes. */
		resolveSelectedCandidates(
			namespace: ZeropsRuntimeSelectionNamespace,
			manifest: ProxyManifest,
			signal: AbortSignal,
		): Promise<readonly ZeropsRuntimeSelectionCandidate[]>
	}
	readonly api: ZeropsRuntimeSelectionApi
	readonly probe: ZeropsRuntimeSelectionProbe
	readonly iam: { readonly issuer: string; readonly key: string }
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface ZeropsProxyWriterOptions {
	readonly sql: SqlDatabase
	readonly api: ZeropsRuntimeSelectionApi
	readonly registry: { resolveNamespace(namespaceId: string, signal: AbortSignal): Promise<ZeropsRuntimeSelectionNamespace> }
	readonly iam: { readonly issuer: string; readonly key: string }
	readonly inspectProxy: ZeropsRuntimeSelectionProbe['inspectProxy']
	/** Verify every selected runtime upstream from private custody using real IAM/Data/generated probes. */
	readonly probeSelected: (
		input: { readonly namespace: ZeropsRuntimeSelectionNamespace; readonly manifest: ProxyManifest; readonly signal: AbortSignal },
	) => Promise<void>
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

interface ProxyCustodyOptions extends ZeropsProxyWriterOptions {
	readonly selection?: {
		readonly resolveCandidate: ZeropsRuntimeSelectionOptions['registry']['resolveCandidate']
		readonly probe: ZeropsRuntimeSelectionProbe['probe']
	}
}

const processSchema = z.object({
	id: versionId,
	actionName: z.string().min(1).max(100),
	serviceStackId: versionId,
	appVersionId: versionId.nullable(),
}).strict()
const pendingSchema = z.object({ kind: z.enum(['issuer', 'iam-key', 'manifest', 'trigger', 'session-owner']), receipt: processSchema.nullable() })
	.strict()
const stateSchema = z.object({
	step: z.number().int().min(0).max(4),
	pending: pendingSchema.nullable(),
	selectedVersionId: versionId.nullable(),
	failureStatus: z.string().min(1).max(128).nullable().default(null),
	headAdopted: z.boolean().default(false),
	sessionOwnerCleared: z.boolean().optional(),
}).strict()
type SelectionState = z.infer<typeof stateSchema>
const selectionIntentSchema = z.object({
	kind: z.literal('selection').default('selection'),
	request: selectionSchema,
	namespace: namespaceSchema,
	candidate: candidateSchema,
	priorManifestJson: z.string(),
	manifestJson: z.string(),
	iamIssuer: z.string(),
	iamKeySha256: digest,
}).strict()
const namespaceRequestSchema = z.object({ operationId: id, namespaceId: id, expectedManifestSha256: digest, expectedProxyVersionId: versionId })
	.strict()
const namespaceIntentSchema = z.object({
	kind: z.literal('namespace'),
	request: namespaceRequestSchema,
	namespace: namespaceSchema,
	priorManifestJson: z.string(),
	manifestJson: z.string(),
	iamIssuer: z.string(),
	iamKeySha256: digest,
}).strict()
const intentSchema = z.union([selectionIntentSchema, namespaceIntentSchema])
type SelectionIntent = z.infer<typeof intentSchema>
const rowSchema = z.object({ intent_json: z.string(), state_json: z.string(), generation: z.number().int().nonnegative() })
type StoredSelection = { intent: SelectionIntent; state: SelectionState; generation: number }

export interface ZeropsProxyRollReceipt {
	readonly state: 'selected' | 'pending' | 'unknown' | 'not-found'
	readonly operationId: string
	readonly trustedServiceId?: string
	readonly trustedVersionId?: string
	readonly generatedVersionId?: string
	readonly datasetId?: string
	readonly proxyServiceId?: string
	readonly candidateSha256?: string
	readonly priorManifestSha256?: string
	readonly manifestSha256?: string
	readonly proxyVersionId?: string
	readonly processId?: string
	readonly failureStatus?: string
	readonly retainPredecessor: true
}

export interface ZeropsRuntimeSelectionReceipt extends ZeropsProxyRollReceipt {
	readonly request: ZeropsRuntimeSelectionRequest
}

export interface ZeropsNamespaceProxyWriter {
	syncNamespace(
		input: { readonly namespaceId: string; readonly wait: 'active' | 'started' },
		compile: (live: ProxyManifest) => Promise<ProxyManifest>,
		signal: AbortSignal,
		invocation?: NamespaceInvocation,
	): Promise<ZeropsProxyRollReceipt>
	inspectNamespace(namespaceId: string, signal: AbortSignal, invocation?: NamespaceInvocation): Promise<ZeropsProxyRollReceipt | null>
}

export function zeropsSelectionDigest(value: string): string {
	return createHash('sha256').update(value).digest('hex')
}

export function parseZeropsSelectionManifest(text: string) {
	const parsed = parseProxyManifestJson(text)
	if (parsed === null) fail()
	if (canonicalJson(jsonValueSchema.parse(JSON.parse(text))) !== canonicalJson(jsonValueSchema.parse(parsed))) fail()
	return parsed
}

function fail(): never {
	throw new Error('zerops selection: refused or reconciliation required; predecessor retained')
}
function conflict(): never {
	throw new Error('zerops selection: proxy writer admission conflict; reconciliation required')
}

/** No expiry, takeover or remote CAS. Every cooperating writer must use this same private SQL table. */
export function createZeropsProxyWriteAdmission(sql: SqlDatabase) {
	return {
		async claim(namespaceId: string, proxyServiceId: string, operationId: string): Promise<void> {
			id.parse(namespaceId)
			versionId.parse(proxyServiceId)
			id.parse(operationId)
			const result = await sql.prepare(`INSERT INTO zerops_proxy_write_admission (proxy_service_id, namespace_id, operation_id)
				VALUES (?, ?, ?) ON CONFLICT (proxy_service_id) DO UPDATE SET operation_id = excluded.operation_id
				WHERE zerops_proxy_write_admission.namespace_id = excluded.namespace_id
				AND zerops_proxy_write_admission.operation_id IS NULL`).bind(proxyServiceId, namespaceId, operationId).run()
			if (result.meta.changes !== 1) conflict()
		},
		async owns(namespaceId: string, proxyServiceId: string, operationId: string): Promise<boolean> {
			const row = await sql.prepare(`SELECT namespace_id, operation_id FROM zerops_proxy_write_admission WHERE proxy_service_id = ?`)
				.bind(proxyServiceId).first<unknown>()
			const owner = z.object({ namespace_id: z.string(), operation_id: z.string().nullable() }).safeParse(row)
			return owner.success && owner.data.namespace_id === namespaceId && owner.data.operation_id === operationId
		},
		async current(namespaceId: string, proxyServiceId: string): Promise<string | null> {
			const row = await sql.prepare('SELECT namespace_id, operation_id FROM zerops_proxy_write_admission WHERE proxy_service_id = ?')
				.bind(proxyServiceId).first<unknown>()
			if (row === null) return null
			const owner = z.object({ namespace_id: id, operation_id: id.nullable() }).parse(row)
			if (owner.namespace_id !== namespaceId) conflict()
			return owner.operation_id
		},
		async release(namespaceId: string, proxyServiceId: string, operationId: string): Promise<void> {
			await sql.prepare(`UPDATE zerops_proxy_write_admission SET operation_id = NULL
				WHERE proxy_service_id = ? AND namespace_id = ? AND operation_id = ?`).bind(proxyServiceId, namespaceId, operationId).run()
		},
	}
}
export type ZeropsProxyWriteAdmission = ReturnType<typeof createZeropsProxyWriteAdmission>

async function requireHealthyCandidate(
	api: ZeropsRuntimeSelectionApi,
	probe: ZeropsRuntimeSelectionProbe['probe'],
	candidate: ZeropsRuntimeSelectionCandidate,
	signal: AbortSignal,
): Promise<void> {
	const candidateSha256 = zeropsSelectionDigest(JSON.stringify(candidate))
	const proof = await probe({ candidate: structuredClone(candidate), candidateSha256, maxCalls: 32, signal })
	if (
		proof.state !== 'healthy' || proof.candidateSha256 !== candidateSha256 || proof.kernelHealthy !== true
		|| proof.generatedHealthy !== true || proof.registrationEnabled !== true || signal.aborted
	) fail()
	const versions = [
		{
			serviceId: candidate.placement.allocation.trustedServiceId,
			projectId: candidate.placement.trustedProjectId,
			appVersionId: candidate.trustedVersionId,
		},
		{
			serviceId: candidate.placement.allocation.generatedServiceId,
			projectId: candidate.placement.executionProjectId,
			appVersionId: candidate.generatedVersionId,
		},
	]
	for (const { serviceId, projectId, appVersionId } of versions) {
		const version = await api.getAppVersion({ appVersionId, signal })
		if (version.id !== appVersionId || version.status !== ZEROPS_ACTIVE || version.serviceStackId !== serviceId || version.projectId !== projectId) {
			fail()
		}
	}
}

/** Both classic republish and candidate selection use this same concrete-resource custody implementation. */
export function createZeropsProxyWriter(options: ZeropsProxyWriterOptions): ZeropsNamespaceProxyWriter {
	return createZeropsProxyCustody(options).proxyWriter
}

/** Private composition only. Callers supply immutable revision coordinates, never an upstream or manifest. */
export function createZeropsRuntimeSelection(options: ZeropsRuntimeSelectionOptions) {
	return createZeropsProxyCustody({
		sql: options.sql,
		api: options.api,
		registry: options.registry,
		iam: options.iam,
		sleep: options.sleep,
		inspectProxy: options.probe.inspectProxy,
		selection: { resolveCandidate: options.registry.resolveCandidate, probe: options.probe.probe },
		probeSelected: async ({ namespace, manifest, signal }) => {
			const selected = await options.registry.resolveSelectedCandidates(namespace, manifest, signal)
			const seen = new Set<string>()
			for (const raw of selected) {
				const candidate = candidateSchema.parse(raw), placement = candidate.placement
				if (seen.has(placement.appId) || placement.proxyServiceId !== namespace.proxyServiceId || placement.trustedProjectId !== namespace.projectId) {
					fail()
				}
				seen.add(placement.appId)
				const app = manifest.apps.find(entry => entry.id === placement.appId)
				if (app === undefined || app.upstream !== `${placement.runtimeRoles.trusted}:8080`) fail()
				await requireHealthyCandidate(options.api, options.probe.probe, candidate, signal)
			}
		},
	})
}

function createZeropsProxyCustody(options: ProxyCustodyOptions) {
	const sql = options.sql, api = options.api
	const iam = { issuer: options.iam.issuer, key: options.iam.key }
	const admission = createZeropsProxyWriteAdmission(sql)
	const heads = createProxyHeadStore(sql)
	const sleep = options.sleep ?? ((ms, signal) =>
		new Promise<void>(resolve => {
			if (signal.aborted) return resolve()
			const timer = setTimeout(done, ms)
			function done() {
				clearTimeout(timer)
				signal.removeEventListener('abort', done)
				resolve()
			}
			signal.addEventListener('abort', done, { once: true })
		}))
	if (!iam.issuer || !iam.key || typeof options.probeSelected !== 'function' || typeof options.inspectProxy !== 'function') fail()
	async function resolveNamespace(namespaceId: string, signal: AbortSignal) {
		const initial = parseZeropsRuntimeSelectionNamespace(await options.registry.resolveNamespace(namespaceId, signal))
		if (initial.namespaceId !== namespaceId) fail()
		return heads.resolveApprovedNamespace(initial, signal)
	}
	function sameResource(left: ZeropsRuntimeSelectionNamespace, right: ZeropsRuntimeSelectionNamespace): boolean {
		return left.namespaceId === right.namespaceId && left.projectId === right.projectId && left.proxyServiceId === right.proxyServiceId
			&& left.proxyBuildFromGit === right.proxyBuildFromGit && left.proxyBuildCommitSha === right.proxyBuildCommitSha
	}

	async function read(operationId: string): Promise<StoredSelection | null> {
		const raw = await sql.prepare('SELECT intent_json, state_json, generation FROM zerops_runtime_selections WHERE operation_id = ?').bind(operationId)
			.first<unknown>()
		if (raw === null) return null
		const row = rowSchema.parse(raw)
		return { intent: intentSchema.parse(JSON.parse(row.intent_json)), state: stateSchema.parse(JSON.parse(row.state_json)), generation: row.generation }
	}
	async function save(record: StoredSelection, state: SelectionState): Promise<StoredSelection> {
		const validated = stateSchema.parse(state)
		const result = await sql.prepare(`UPDATE zerops_runtime_selections SET state_json = ?, generation = generation + 1
			WHERE operation_id = ? AND generation = ?`).bind(JSON.stringify(validated), record.intent.request.operationId, record.generation).run()
		if (result.meta.changes !== 1) conflict()
		return { ...record, state: validated, generation: record.generation + 1 }
	}
	async function liveManifest(namespace: ZeropsRuntimeSelectionNamespace, signal: AbortSignal): Promise<string> {
		const variables = await api.listServiceEnv({ serviceId: namespace.proxyServiceId, signal })
		const entries = variables.filter(entry => entry.key === FABRIKA_PROXY_MANIFEST_JSON)
		const entry = entries[0]
		if (
			entries.length !== 1 || entry === undefined || !entry.id
			|| (entry.serviceStackId !== undefined && entry.serviceStackId !== namespace.proxyServiceId)
		) {
			fail()
		}
		const text = entry.content
		parseZeropsSelectionManifest(text)
		return text
	}
	async function activeProxyVersion(namespace: ZeropsRuntimeSelectionNamespace, appVersionId: string, signal: AbortSignal) {
		const current = await api.getAppVersion({ appVersionId, signal })
		if (
			current.id !== appVersionId || current.status !== ZEROPS_ACTIVE
			|| current.serviceStackId !== namespace.proxyServiceId || current.projectId !== namespace.projectId
		) fail()
		return current
	}
	async function healthy(candidate: ZeropsRuntimeSelectionCandidate, signal: AbortSignal): Promise<void> {
		if (options.selection === undefined) fail()
		await requireHealthyCandidate(api, options.selection.probe, candidate, signal)
	}
	async function healthyRoutes(intent: SelectionIntent, signal: AbortSignal): Promise<void> {
		if (intent.kind === 'selection') await healthy(intent.candidate, signal)
		const manifest = parseZeropsSelectionManifest(intent.manifestJson)
		await options.probeSelected({ namespace: structuredClone(intent.namespace), manifest, signal })
	}
	function receipt(record: StoredSelection): ZeropsProxyRollReceipt {
		const { intent, state } = record
		const proxyVersionId = state.selectedVersionId ?? state.pending?.receipt?.appVersionId
		return {
			state: state.selectedVersionId !== null ? 'selected' : state.pending?.receipt === null ? 'unknown' : 'pending',
			operationId: intent.request.operationId,
			...(intent.kind === 'selection'
				? {
					trustedServiceId: intent.candidate.placement.allocation.trustedServiceId,
					trustedVersionId: intent.candidate.trustedVersionId,
					generatedVersionId: intent.candidate.generatedVersionId,
					datasetId: intent.candidate.datasetId,
					candidateSha256: zeropsSelectionDigest(JSON.stringify(intent.candidate)),
				}
				: {}),
			proxyServiceId: intent.namespace.proxyServiceId,
			priorManifestSha256: zeropsSelectionDigest(intent.priorManifestJson),
			manifestSha256: zeropsSelectionDigest(intent.manifestJson),
			...(proxyVersionId === null || proxyVersionId === undefined ? {} : { proxyVersionId }),
			...(state.pending?.receipt === null || state.pending?.receipt === undefined ? {} : { processId: state.pending.receipt.id }),
			...(state.failureStatus === null ? {} : { failureStatus: state.failureStatus }),
			retainPredecessor: true,
		}
	}
	function selectionReceipt(record: StoredSelection): ZeropsRuntimeSelectionReceipt {
		if (record.intent.kind !== 'selection') fail()
		return { ...receipt(record), request: structuredClone(record.intent.request) }
	}
	async function verifySelection(record: StoredSelection, proxyVersionId: string, signal: AbortSignal): Promise<StoredSelection> {
		const { intent } = record
		if (await liveManifest(intent.namespace, signal) !== intent.manifestJson) fail()
		const version = await activeProxyVersion(intent.namespace, proxyVersionId, signal)
		const proof = await options.inspectProxy({
			namespace: structuredClone(intent.namespace),
			candidate: intent.kind === 'selection' ? structuredClone(intent.candidate) : null,
			manifestJson: intent.manifestJson,
			proxyVersionId,
			signal,
		})
		if (
			proof.state !== 'verified' || proof.proxyVersionId !== proxyVersionId
			|| proof.manifestSha256 !== zeropsSelectionDigest(intent.manifestJson) || proof.proxyBuildCommitSha !== intent.namespace.proxyBuildCommitSha
		) fail()
		await healthyRoutes(intent, signal)
		const current = await api.getAppVersion({ appVersionId: proxyVersionId, signal })
		if (
			current.id !== version.id || current.status !== ZEROPS_ACTIVE || current.serviceStackId !== version.serviceStackId
			|| current.projectId !== version.projectId || await liveManifest(intent.namespace, signal) !== intent.manifestJson || signal.aborted
		) fail()
		const completed = await save(record, { step: 4, pending: null, selectedVersionId: proxyVersionId, failureStatus: null, headAdopted: false })
		if (!await admission.owns(intent.namespace.namespaceId, intent.namespace.proxyServiceId, intent.request.operationId)) conflict()
		await heads.advance({
			namespace: intent.namespace,
			expectedProxyVersionId: intent.request.expectedProxyVersionId,
			expectedManifestSha256: intent.request.expectedManifestSha256,
			manifestJson: intent.manifestJson,
			receipt: receipt(completed),
		}, signal)
		return save(completed, { ...completed.state, headAdopted: true })
	}
	async function adoptCompleted(record: StoredSelection, signal: AbortSignal): Promise<StoredSelection> {
		if (record.state.selectedVersionId === null) fail()
		if (record.state.headAdopted) return record
		return verifySelection(record, record.state.selectedVersionId, signal)
	}
	async function poll(record: StoredSelection, signal: AbortSignal): Promise<StoredSelection> {
		const pending = record.state.pending
		if (pending === null || pending.receipt === null) fail()
		const started = pending.receipt
		let observedVersionId = started.appVersionId
		const process = await waitForProcess({
			api: {
				getProcess: async input => {
					const result = await api.getProcess(input)
					if (
						result.id !== started.id || result.actionName !== started.actionName
						|| (result.serviceStackId !== undefined && result.serviceStackId !== started.serviceStackId)
					) fail()
					if (result.appVersionId !== undefined) {
						if (observedVersionId !== null && observedVersionId !== result.appVersionId) fail()
						if (observedVersionId === null) {
							observedVersionId = versionId.parse(result.appVersionId)
							record = await save(record, { ...record.state, pending: { ...pending, receipt: { ...started, appVersionId: observedVersionId } } })
						}
					}
					if (result.status !== undefined && ZEROPS_PROCESS_TERMINAL.has(result.status) && result.status !== ZEROPS_PROCESS_FINISHED) {
						record = await save(record, { ...record.state, failureStatus: result.status })
						fail()
					}
					return result
				},
			},
			processId: started.id,
			sleep,
			signal,
		})
		if (pending.kind === 'session-owner') return save(record, { ...record.state, sessionOwnerCleared: true, pending: null })
		if (pending.kind !== 'trigger') return save(record, { ...record.state, step: record.state.step + 1, pending: null })
		const selectedVersion = observedVersionId ?? process.appVersionId
		if (selectedVersion === undefined || selectedVersion === null) fail()
		for (let attempt = 0; attempt < 1400; attempt++) {
			signal.throwIfAborted()
			const current = await api.getAppVersion({ appVersionId: selectedVersion, signal })
			if (
				current.id !== selectedVersion || current.serviceStackId !== record.intent.namespace.proxyServiceId
				|| current.projectId !== record.intent.namespace.projectId
			) fail()
			if (current.status === ZEROPS_ACTIVE) return verifySelection(record, selectedVersion, signal)
			if (current.status !== undefined && ZEROPS_TERMINAL.has(current.status)) {
				await save(record, { ...record.state, failureStatus: current.status })
				fail()
			}
			await sleep(3000, signal)
		}
		return record
	}
	async function writeVariable(
		record: StoredSelection,
		kind: 'issuer' | 'iam-key' | 'manifest' | 'session-owner',
		key: string,
		value: string,
		signal: AbortSignal,
	): Promise<StoredSelection> {
		const { namespace } = record.intent
		const entries = (await api.listServiceEnv({ serviceId: namespace.proxyServiceId, signal })).filter(entry => entry.key === key)
		if (
			entries.length > 1 || entries.some(entry => !entry.id || (entry.serviceStackId !== undefined && entry.serviceStackId !== namespace.proxyServiceId))
		) fail()
		if (kind === 'manifest') {
			await healthyRoutes(record.intent, signal)
			// This is a predecessor check under local admission, not a remote compare-and-swap.
			if (await liveManifest(namespace, signal) !== record.intent.priorManifestJson) fail()
			await activeProxyVersion(namespace, record.intent.request.expectedProxyVersionId, signal)
		}
		signal.throwIfAborted()
		if (!await admission.owns(namespace.namespaceId, namespace.proxyServiceId, record.intent.request.operationId)) conflict()
		record = await save(record, { ...record.state, pending: { kind, receipt: null } })
		const existing = entries[0]
		const response = existing === undefined
			? await api.createServiceEnvProcess({ serviceId: namespace.proxyServiceId, key, value, signal })
			: await api.updateServiceEnvProcess({ serviceId: namespace.proxyServiceId, envId: existing.id, key, value, signal })
		const process = processSchema.parse({ ...response, appVersionId: null })
		if (process.serviceStackId !== namespace.proxyServiceId || process.actionName !== 'stack.updateUserData') fail()
		record = await save(record, { ...record.state, pending: { kind, receipt: process } })
		return poll(record, signal)
	}

	async function select(raw: ZeropsRuntimeSelectionRequest, signal: AbortSignal): Promise<ZeropsRuntimeSelectionReceipt> {
		if (options.selection === undefined) fail()
		const request = selectionSchema.parse(raw)
		signal.throwIfAborted()
		let record = await read(request.operationId)
		const namespace = await resolveNamespace(request.namespaceId, signal)
		if (record !== null) {
			if (
				record.intent.kind !== 'selection' || JSON.stringify(record.intent.request) !== JSON.stringify(request)
				|| !sameResource(record.intent.namespace, namespace) || record.intent.iamIssuer !== iam.issuer
				|| record.intent.iamKeySha256 !== zeropsSelectionDigest(iam.key)
			) fail()
			if (record.state.selectedVersionId !== null) {
				try {
					record = await adoptCompleted(record, signal)
				} catch {
					return { ...selectionReceipt(record), state: 'unknown' }
				}
				await admission.release(namespace.namespaceId, namespace.proxyServiceId, request.operationId)
				return selectionReceipt(record)
			}
		}
		const candidate = candidateSchema.parse(await options.selection.resolveCandidate(request, signal))
		const placement = candidate.placement
		if (
			namespace.namespaceId !== request.namespaceId || placement.appId !== request.appId || placement.env !== request.env
			|| placement.runtimeRoles.revisionId !== request.revisionId || candidate.sourceGeneration !== request.sourceGeneration
			|| candidate.migrationSha256 !== request.migrationSha256 || placement.proxyServiceId !== namespace.proxyServiceId
			|| (record === null && namespace.approvedProxyVersionId !== request.expectedProxyVersionId)
			|| placement.trustedProjectId !== namespace.projectId || !/^https:\/\//.test(namespace.proxyBuildFromGit)
		) fail()
		const approved = parseZeropsSelectionManifest(namespace.approvedManifestJson)
		if (record !== null) {
			if (record.intent.kind !== 'selection') fail()
			if (JSON.stringify(record.intent.candidate) !== JSON.stringify(candidate)) fail()
			if (!await admission.owns(namespace.namespaceId, namespace.proxyServiceId, request.operationId)) conflict()
			if (record.state.pending?.receipt === null) return selectionReceipt(record)
		} else {
			await admission.claim(namespace.namespaceId, namespace.proxyServiceId, request.operationId)
			try {
				await healthy(candidate, signal)
				const priorManifestJson = await liveManifest(namespace, signal)
				if (zeropsSelectionDigest(priorManifestJson) !== request.expectedManifestSha256 || priorManifestJson !== namespace.approvedManifestJson) fail()
				await activeProxyVersion(namespace, request.expectedProxyVersionId, signal)
				const match = approved.apps.find(app => app.id === request.appId)
				if (match === undefined) fail()
				const host = placement.runtimeRoles.trusted
				if (!/^[a-z0-9]{1,25}$/.test(host) || host !== placement.allocation.request.roles.trusted) fail()
				const manifestJson = encodeProxyManifestJson({
					apps: approved.apps.map(app => app.id === request.appId ? { ...app, upstream: `${host}:8080` } : app),
				})
				const intent: SelectionIntent = {
					kind: 'selection',
					request,
					namespace,
					candidate,
					priorManifestJson,
					manifestJson,
					iamIssuer: iam.issuer,
					iamKeySha256: zeropsSelectionDigest(iam.key),
				}
				const state: SelectionState = { step: 0, pending: null, selectedVersionId: null, failureStatus: null, headAdopted: false }
				const inserted = await sql.prepare(`INSERT INTO zerops_runtime_selections (operation_id, intent_json, state_json, generation)
					VALUES (?, ?, ?, 0) ON CONFLICT (operation_id) DO NOTHING`).bind(request.operationId, JSON.stringify(intent), JSON.stringify(state)).run()
				if (inserted.meta.changes !== 1) conflict()
				record = { intent, state, generation: 0 }
			} catch (error) {
				if (await read(request.operationId) === null) await admission.release(namespace.namespaceId, namespace.proxyServiceId, request.operationId)
				throw error
			}
		}
		const advanced = await advance(record, signal, 'active')
		return { ...advanced, request }
	}
	async function advance(record: StoredSelection, signal: AbortSignal, wait: 'active' | 'started'): Promise<ZeropsProxyRollReceipt> {
		const { request, namespace } = record.intent
		if (record.state.failureStatus !== null) return { ...receipt(record), state: 'unknown' }
		try {
			await healthyRoutes(record.intent, signal)
			if (record.state.pending !== null) record = await poll(record, signal)
			if (record.state.pending !== null && record.state.selectedVersionId === null) return receipt(record)
			if (record.state.step < 4 && record.state.sessionOwnerCleared !== true) {
				const values = (await api.listServiceEnv({ serviceId: namespace.proxyServiceId, signal })).filter(entry =>
					entry.key === 'FABRIKA_PROXY_SESSION_OWNER_JSON'
				)
				if (values.length > 1) fail()
				record = values[0]?.content === 'null'
					? await save(record, { ...record.state, sessionOwnerCleared: true })
					: await writeVariable(record, 'session-owner', 'FABRIKA_PROXY_SESSION_OWNER_JSON', 'null', signal)
			}
			// Reuse native IAM convergence with a receipt-first, step-fenced writer instead of its hidden-poll API.
			if (record.state.step < 2) {
				await ensureNamespaceProxyIam({
					api: {
						listServiceEnv: input => api.listServiceEnv(input),
						putServiceEnv: async input => {
							if (input.key === 'FABRIKA_PROXY_SESSION_OWNER_JSON') {
								if (input.value !== 'null' || input.serviceId !== namespace.proxyServiceId || record.state.sessionOwnerCleared !== true) fail()
								return
							}
							const issuer = input.key === ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE
							if (!issuer && input.key !== ZEROPS_NAMESPACE_IAM_KEY_VARIABLE) fail()
							if (issuer && record.state.step > 0) return
							if (!issuer && record.state.step !== 1) {
								if (record.state.step !== 0) fail()
								record = await save(record, { ...record.state, step: 1 })
							}
							if (input.serviceId !== namespace.proxyServiceId || input.value !== (issuer ? iam.issuer : iam.key)) fail()
							record = await writeVariable(record, issuer ? 'issuer' : 'iam-key', input.key, input.value, signal)
						},
					},
					proxyServiceId: namespace.proxyServiceId,
					iamUrl: iam.issuer,
					iamKey: iam.key,
					signal,
				})
			}
			if (record.state.step === 2) record = await writeVariable(record, 'manifest', FABRIKA_PROXY_MANIFEST_JSON, record.intent.manifestJson, signal)
			if (record.state.step === 3) {
				await healthyRoutes(record.intent, signal)
				if (
					await liveManifest(namespace, signal) !== record.intent.manifestJson
					|| !await admission.owns(namespace.namespaceId, namespace.proxyServiceId, request.operationId)
				) fail()
				signal.throwIfAborted()
				record = await save(record, { ...record.state, pending: { kind: 'trigger', receipt: null } })
				const response = await api.triggerPipeline({
					serviceId: namespace.proxyServiceId,
					buildFromGit: namespace.proxyBuildFromGit,
					zeropsSetup: 'proxy',
					signal,
				})
				if (response === null || (response.serviceStackId !== undefined && response.serviceStackId !== namespace.proxyServiceId)) fail()
				const process = processSchema.parse({
					id: response.id,
					actionName: response.actionName,
					serviceStackId: namespace.proxyServiceId,
					appVersionId: response.appVersionId ?? null,
				})
				if (process.actionName !== 'stack.build') fail()
				record = await save(record, { ...record.state, pending: { kind: 'trigger', receipt: process } })
				if (wait === 'started') return receipt(record)
				record = await poll(record, signal)
			}
			if (record.state.selectedVersionId !== null) await admission.release(namespace.namespaceId, namespace.proxyServiceId, request.operationId)
			return receipt(record)
		} catch {
			const latest = await read(request.operationId)
			if (latest === null) fail()
			return { ...receipt(latest), state: 'unknown' }
		}
	}
	async function inspect(raw: ZeropsRuntimeSelectionRequest, signal: AbortSignal): Promise<ZeropsRuntimeSelectionReceipt> {
		const request = selectionSchema.parse(raw)
		let record = await read(request.operationId)
		if (record === null) return { state: 'not-found', operationId: request.operationId, request, retainPredecessor: true }
		if (record.intent.kind !== 'selection') fail()
		if (JSON.stringify(record.intent.request) !== JSON.stringify(request)) fail()
		await resolveNamespace(request.namespaceId, signal)
		if (record.state.selectedVersionId !== null) {
			try {
				record = await adoptCompleted(record, signal)
			} catch {
				return { ...selectionReceipt(record), state: 'unknown' }
			}
			await admission.release(request.namespaceId, record.intent.namespace.proxyServiceId, request.operationId)
			return selectionReceipt(record)
		}
		if (!await admission.owns(request.namespaceId, record.intent.namespace.proxyServiceId, request.operationId)) conflict()
		if (record.state.failureStatus !== null) return { ...selectionReceipt(record), state: 'unknown' }
		try {
			if (record.state.pending?.kind === 'trigger' && record.state.pending.receipt !== null) record = await poll(record, signal)
			if (record.state.selectedVersionId !== null) {
				await admission.release(request.namespaceId, record.intent.namespace.proxyServiceId, request.operationId)
			}
			return selectionReceipt(record)
		} catch {
			const latest = await read(request.operationId)
			if (latest === null) fail()
			return { ...selectionReceipt(latest), state: 'unknown' }
		}
	}
	async function syncNamespace(
		input: { readonly namespaceId: string; readonly wait: 'active' | 'started' },
		compile: (live: ProxyManifest) => Promise<ProxyManifest>,
		signal: AbortSignal,
	): Promise<ZeropsProxyRollReceipt> {
		id.parse(input.namespaceId)
		signal.throwIfAborted()
		const namespace = await resolveNamespace(input.namespaceId, signal)
		if (namespace.namespaceId !== input.namespaceId || namespace.approvedProxyVersionId === undefined) fail()
		const owner = await admission.current(namespace.namespaceId, namespace.proxyServiceId)
		if (owner !== null) {
			const retained = await read(owner)
			if (retained === null || retained.intent.kind !== 'namespace') conflict()
			const intent = retained.intent
			if (
				!sameResource(intent.namespace, namespace) || intent.iamIssuer !== iam.issuer
				|| intent.iamKeySha256 !== zeropsSelectionDigest(iam.key)
			) fail()
			const desired = encodeProxyManifestJson(await compile(parseZeropsSelectionManifest(intent.priorManifestJson)))
			if (desired !== intent.manifestJson) {
				const settled = await inspectNamespace(input.namespaceId, signal)
				if (settled?.state !== 'selected') conflict()
				return syncNamespace(input, compile, signal)
			}
			if (retained.state.selectedVersionId !== null) {
				let completed: StoredSelection
				try {
					completed = await adoptCompleted(retained, signal)
				} catch {
					return { ...receipt(retained), state: 'unknown' }
				}
				await admission.release(namespace.namespaceId, namespace.proxyServiceId, owner)
				return receipt(completed)
			}
			if (retained.state.pending?.receipt === null) return receipt(retained)
			return advance(retained, signal, input.wait)
		}
		const operationId = uuidv7()
		await admission.claim(namespace.namespaceId, namespace.proxyServiceId, operationId)
		try {
			const priorManifestJson = await liveManifest(namespace, signal)
			if (priorManifestJson !== namespace.approvedManifestJson) fail()
			await activeProxyVersion(namespace, namespace.approvedProxyVersionId, signal)
			const manifestJson = encodeProxyManifestJson(await compile(parseZeropsSelectionManifest(priorManifestJson)))
			parseZeropsSelectionManifest(manifestJson)
			const intent: SelectionIntent = {
				kind: 'namespace',
				namespace,
				request: {
					operationId,
					namespaceId: namespace.namespaceId,
					expectedManifestSha256: zeropsSelectionDigest(priorManifestJson),
					expectedProxyVersionId: namespace.approvedProxyVersionId,
				},
				priorManifestJson,
				manifestJson,
				iamIssuer: iam.issuer,
				iamKeySha256: zeropsSelectionDigest(iam.key),
			}
			await healthyRoutes(intent, signal)
			const state: SelectionState = { step: 0, pending: null, selectedVersionId: null, failureStatus: null, headAdopted: false }
			const inserted = await sql.prepare(`INSERT INTO zerops_runtime_selections (operation_id, intent_json, state_json, generation)
				VALUES (?, ?, ?, 0) ON CONFLICT (operation_id) DO NOTHING`).bind(operationId, JSON.stringify(intent), JSON.stringify(state)).run()
			if (inserted.meta.changes !== 1) conflict()
			return advance({ intent, state, generation: 0 }, signal, input.wait)
		} catch {
			const retained = await read(operationId)
			if (retained !== null) return { ...receipt(retained), state: 'unknown' }
			await admission.release(namespace.namespaceId, namespace.proxyServiceId, operationId)
			fail()
		}
	}
	async function inspectNamespace(namespaceId: string, signal: AbortSignal): Promise<ZeropsProxyRollReceipt | null> {
		id.parse(namespaceId)
		const namespace = await resolveNamespace(namespaceId, signal)
		if (namespace.namespaceId !== namespaceId) fail()
		const operationId = await admission.current(namespaceId, namespace.proxyServiceId)
		if (operationId === null) return null
		let record = await read(operationId)
		if (record === null) conflict()
		if (record.state.failureStatus !== null || record.state.pending?.receipt === null) return { ...receipt(record), state: 'unknown' }
		try {
			if (record.state.selectedVersionId !== null) record = await adoptCompleted(record, signal)
			if (record.state.selectedVersionId !== null) {
				await admission.release(namespaceId, namespace.proxyServiceId, operationId)
				return receipt(record)
			}
			return advance(record, signal, 'active')
		} catch {
			const latest = await read(operationId)
			if (latest === null) fail()
			return { ...receipt(latest), state: 'unknown' }
		}
	}
	const effects = new NamespaceEffectRepository(sql)
	const registry = new ControlRegistryRepository(sql)
	const locks = new SqlDeployLocks(sql)
	async function owned<T extends ZeropsProxyRollReceipt | null>(
		namespaceId: string,
		signal: AbortSignal,
		work: (signal: AbortSignal) => Promise<T>,
		invocation?: NamespaceInvocation,
	): Promise<T> {
		const owner = invocation === undefined
			? await NamespaceOwnership.acquire(registry, {
				acquire: (key, holder) => locks.acquire(key, holder, 30 * 60 * 1000),
				renew: (key, holder) => locks.renew(key, holder, 30 * 60 * 1000),
				release: (key, holder) => locks.release(key, holder),
			}, namespaceId)
			: null
		if (invocation === undefined && owner === null) conflict()
		const fence = invocation ?? owner?.invocation
		if (fence === undefined || fence.namespaceId !== namespaceId) conflict()
		try {
			const namespace = await resolveNamespace(namespaceId, signal)
			const operationId = await effects.begin({
				invocation: fence,
				writer: 'runtime',
				operationId: `runtime:${namespaceId}`,
				resources: [
					{ provider: 'zerops', kind: 'project', id: namespace.projectId },
					{ provider: 'zerops', kind: 'proxy', id: namespace.proxyServiceId },
				],
			})
			if (owner !== null) await owner.checkpoint(owner.row.provider_target_json, 'provisioning')
			const result = await work(owner === null ? signal : AbortSignal.any([signal, owner.signal]))
			if ((result === null || result.state === 'selected') && await admission.current(namespaceId, namespace.proxyServiceId) === null) {
				await effects.finish(fence, operationId)
				if (owner !== null) await owner.checkpoint(owner.row.provider_target_json, 'ready')
			}
			return result
		} finally {
			await owner?.close()
		}
	}
	const proxyWriter: ZeropsNamespaceProxyWriter = {
		syncNamespace: (input, compile, signal, invocation) => owned(input.namespaceId, signal, inner => syncNamespace(input, compile, inner), invocation),
		inspectNamespace: (namespaceId, signal, invocation) => owned(namespaceId, signal, inner => inspectNamespace(namespaceId, inner), invocation),
	}
	async function predecessor(raw: ZeropsRuntimeSelectionScope, signal: AbortSignal): Promise<ZeropsRuntimeSelectionPredecessor> {
		const scope = scopeSchema.parse(raw)
		const namespace = await resolveNamespace(scope.namespaceId, signal)
		if (namespace.namespaceId !== scope.namespaceId || await admission.current(namespace.namespaceId, namespace.proxyServiceId) !== null) conflict()
		const manifest = parseZeropsSelectionManifest(namespace.approvedManifestJson)
		const app = manifest.apps.find(entry => entry.id === scope.appId)
		if (app === undefined || app.scheme !== 'https' || app.hosts.length === 0) fail()
		if (await liveManifest(namespace, signal) !== namespace.approvedManifestJson) fail()
		await activeProxyVersion(namespace, namespace.approvedProxyVersionId, signal)
		const proof = await options.inspectProxy({
			namespace,
			candidate: null,
			manifestJson: namespace.approvedManifestJson,
			proxyVersionId: namespace.approvedProxyVersionId,
			signal,
		})
		if (
			proof.state !== 'verified' || proof.proxyVersionId !== namespace.approvedProxyVersionId
			|| proof.manifestSha256 !== zeropsSelectionDigest(namespace.approvedManifestJson) || proof.proxyBuildCommitSha !== namespace.proxyBuildCommitSha
		) fail()
		await activeProxyVersion(namespace, namespace.approvedProxyVersionId, signal)
		if (await liveManifest(namespace, signal) !== namespace.approvedManifestJson || signal.aborted) fail()
		return {
			...scope,
			expectedProxyVersionId: namespace.approvedProxyVersionId,
			expectedManifestSha256: zeropsSelectionDigest(namespace.approvedManifestJson),
			publicOrigin: new URL(`https://${app.hosts[0]}`).origin,
		}
	}
	return {
		select: (input: ZeropsRuntimeSelectionRequest, signal: AbortSignal) => owned(input.namespaceId, signal, inner => select(input, inner)),
		inspect: (input: ZeropsRuntimeSelectionRequest, signal: AbortSignal) => owned(input.namespaceId, signal, inner => inspect(input, inner)),
		predecessor,
		admission,
		proxyWriter,
		approvedHead: heads.approvedHead,
		enrollNamespace: heads.enroll,
		resolveApprovedNamespace: heads.resolveApprovedNamespace,
	}
}

export type ZeropsRuntimeSelection = ReturnType<typeof createZeropsRuntimeSelection>
