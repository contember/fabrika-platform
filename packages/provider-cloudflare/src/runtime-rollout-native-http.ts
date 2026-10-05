import type { D1Database } from '@cloudflare/workers-types'
import type {
	CandidateProof,
	CandidateRegistration,
	NativeHTTPTransport,
	NativeRuntimeDeployment,
	NativeSerializedProxyActivator,
	NativeTrustedCandidateDeployment,
	NativeWorkerArtifact,
	PrivateCandidateVerifier,
	ProxySelectionGuard,
	RolloutIntent,
	RolloutRecord,
	RuntimeRolloutReadableCustody,
	WorkerReceipt,
} from './runtime-rollout-contract'
import {
	nativeCandidateRegistration,
	nativeDigest,
	nativeInstalledCandidateIdentity,
	nativeObject,
	nativeVariableText,
	nativeWorkerReceipt,
} from './runtime-rollout-native'
import { NATIVE_PRIVATE_PROBE_ROUTER_SOURCE } from './runtime-rollout-native-probe-router'
import { nativeProbeRoutingReceipt } from './runtime-rollout-probe'
import type { NativeProbeRouterDeployment, NativeProbeRouterUpload, NativeProbeRoutingInput } from './runtime-rollout-probe-contract'

export const refuse = (detail: string): Error => new Error(`cloudflare runtime rollout: ${detail}`)

export const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
	if (typeof value === 'object' && value !== null) {
		return `{${
			Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
				.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')
		}}`
	}
	return JSON.stringify(value) ?? 'null'
}

export function object(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw refuse('invalid response object')
	return Object.fromEntries(Object.entries(value))
}

export function text(value: unknown): string {
	if (typeof value !== 'string' || value === '' || value.length > 1024) throw refuse('invalid response identifier')
	return value
}

interface NativeWorkerBinding {
	readonly name: string
	readonly type: string
	readonly service?: string
	readonly entrypoint?: string
	readonly id?: string
	readonly text?: string
}

export const RUNTIME_ROLLOUT_PROXY_OWNERSHIP_SQL = `
CREATE TABLE runtime_proxy_owners (
 account_id TEXT NOT NULL, proxy_name TEXT NOT NULL, scope TEXT NOT NULL,
 PRIMARY KEY (account_id, proxy_name)
);
CREATE TRIGGER runtime_proxy_owner_immutable BEFORE UPDATE ON runtime_proxy_owners
WHEN NEW.scope <> OLD.scope OR NEW.account_id <> OLD.account_id OR NEW.proxy_name <> OLD.proxy_name
BEGIN SELECT RAISE(ABORT, 'proxy owner is immutable'); END;
CREATE TRIGGER runtime_proxy_owner_no_delete BEFORE DELETE ON runtime_proxy_owners
BEGIN SELECT RAISE(ABORT, 'proxy owner is immutable'); END;`

export const RUNTIME_ROLLOUT_OPERATION_TABLES_SQL = `
CREATE TABLE runtime_rollouts (
 scope TEXT NOT NULL, operation TEXT NOT NULL, revision TEXT NOT NULL, record TEXT NOT NULL,
 PRIMARY KEY (scope, operation)
);
CREATE TABLE runtime_rollout_resources (
 identity TEXT PRIMARY KEY, scope TEXT NOT NULL, operation TEXT NOT NULL, revision TEXT NOT NULL
);`

export const RUNTIME_ROLLOUT_CUSTODY_SQL = `${RUNTIME_ROLLOUT_PROXY_OWNERSHIP_SQL}${RUNTIME_ROLLOUT_OPERATION_TABLES_SQL}`

function parseReceipt(value: unknown): WorkerReceipt | null {
	if (value === null) return null
	const { name, version, digest } = object(value)
	return { name: text(name), version: text(version), digest: text(digest) }
}

function parseProof(value: unknown): CandidateProof | null {
	if (value === null) return null
	const {
		operation,
		revision,
		datasetId,
		actionModelDigest,
		iamGeneration,
		trustedVersion,
		generatedVersion,
		kernelHealthy,
		generatedHealthy,
		registrationEnabled,
	} = object(value)
	if (kernelHealthy !== true || generatedHealthy !== true || registrationEnabled !== true) {
		throw refuse('candidate health or registration refused')
	}
	return {
		operation: text(operation),
		revision: text(revision),
		datasetId: text(datasetId),
		actionModelDigest: text(actionModelDigest),
		iamGeneration: text(iamGeneration),
		trustedVersion: text(trustedVersion),
		generatedVersion: text(generatedVersion),
		kernelHealthy: true,
		generatedHealthy: true,
		registrationEnabled: true,
	}
}

export function parseRecord(value: unknown): RolloutRecord {
	const { intent, completed, pending, datasetId, bootstrap, generated, trusted, proxy, proof, selectedVersion, retainPredecessor, probeRoute } =
		object(value)
	const {
		accountId,
		proxyName,
		scope,
		operation,
		revision,
		fingerprint,
		trustedName,
		generatedName,
		datasetName,
		expectedProxyVersion,
		logicalDatasetId,
	} = object(
		intent,
	)
	if (
		typeof completed !== 'number' || !Number.isInteger(completed) || completed < 0 || completed > 8
		|| typeof pending !== 'boolean' || retainPredecessor !== true
	) throw refuse('invalid persisted rollout state')
	const parsed: RolloutRecord = {
		intent: {
			...(logicalDatasetId === undefined ? {} : { logicalDatasetId: text(logicalDatasetId) }),
			accountId: text(accountId),
			proxyName: text(proxyName),
			scope: text(scope),
			operation: text(operation),
			revision: text(revision),
			fingerprint: text(fingerprint),
			trustedName: text(trustedName),
			generatedName: text(generatedName),
			datasetName: text(datasetName),
			expectedProxyVersion: text(expectedProxyVersion),
		},
		completed,
		pending,
		datasetId: datasetId === null ? null : text(datasetId),
		bootstrap: parseReceipt(bootstrap),
		generated: parseReceipt(generated),
		trusted: parseReceipt(trusted),
		proxy: parseReceipt(proxy),
		proof: parseProof(proof),
		selectedVersion: selectedVersion === null ? null : text(selectedVersion),
		retainPredecessor: true,
		...(probeRoute === undefined ? {} : { probeRoute: nativeProbeRoutingReceipt(probeRoute) }),
	}
	if (
		(parsed.proof !== null && parsed.proof.operation !== parsed.intent.operation)
		|| (parsed.probeRoute !== undefined && parsed.probeRoute.operation !== parsed.intent.operation)
		|| (parsed.completed >= 1 && parsed.datasetId === null) || (parsed.completed >= 3 && parsed.bootstrap === null)
		|| (parsed.completed >= 4 && parsed.generated === null) || (parsed.completed >= 5 && parsed.trusted === null)
		|| (parsed.completed >= 6 && parsed.proof === null) || (parsed.completed >= 7 && parsed.proxy === null)
		|| (parsed.completed >= 8 && (parsed.selectedVersion === null || parsed.selectedVersion !== parsed.proxy?.version))
	) throw refuse('persisted rollout lacks effect proof')
	return parsed
}

/** Install the schema through operator migrations in a private control D1, never in a candidate dataset. */
export function createD1RuntimeRolloutCustody(db: D1Database): RuntimeRolloutReadableCustody {
	async function load(intent: Pick<RolloutIntent, 'scope' | 'operation'>): Promise<RolloutRecord | null> {
		const raw: unknown = await db.prepare('SELECT record FROM runtime_rollouts WHERE scope = ? AND operation = ?')
			.bind(intent.scope, intent.operation).first()
		if (raw === null) return null
		const { record: stored } = object(raw)
		if (typeof stored !== 'string' || stored.length > 100_000) throw refuse('invalid persisted rollout record')
		const parsed = parseRecord(JSON.parse(stored))
		if (parsed.intent.scope !== intent.scope || parsed.intent.operation !== intent.operation) throw refuse('persisted rollout identity mismatch')
		for (const name of [parsed.intent.trustedName, parsed.intent.generatedName, parsed.intent.datasetName]) {
			const { scope, operation, revision } = nativeObject(
				await db.prepare('SELECT scope, operation, revision FROM runtime_rollout_resources WHERE identity = ?')
					.bind(`${parsed.intent.accountId}/${name}`).first<unknown>(),
				['scope', 'operation', 'revision'],
			)
			if (scope !== intent.scope || operation !== intent.operation || revision !== parsed.intent.revision) {
				throw refuse('candidate resource owner mismatch')
			}
		}
		return parsed
	}
	return {
		inspect: async (scope, operation, revision) => {
			const parsed = await load({ scope, operation })
			if (parsed !== null && parsed.intent.revision !== revision) throw refuse('rollout identity mismatch')
			return parsed
		},
		claim: async (intent) => {
			if (!intent.scope.startsWith(`${intent.accountId}/`)) throw refuse('proxy owner account does not match rollout scope')
			try {
				const owner = await db.prepare(`INSERT INTO runtime_proxy_owners(account_id, proxy_name, scope) VALUES (?, ?, ?)
ON CONFLICT(account_id, proxy_name) DO UPDATE SET scope = excluded.scope`)
					.bind(intent.accountId, intent.proxyName, intent.scope).run()
				if (!owner.success) throw refuse('proxy ownership persistence failed')
			} catch {
				throw refuse('stable proxy belongs to another scope or ownership outcome unknown')
			}
			const existing = await load(intent)
			if (existing !== null) {
				if (canonical(existing.intent) !== canonical(intent)) throw refuse('operation already has different immutable input')
				return existing
			}
			const unresolved: unknown = await db.prepare("SELECT revision FROM runtime_rollouts WHERE scope = ? AND json_extract(record, '$.pending') = 1")
				.bind(intent.scope).first()
			if (unresolved !== null) throw refuse('scope has an unresolved remote effect; reconciliation required')
			const record: RolloutRecord = {
				intent,
				completed: 0,
				pending: false,
				datasetId: null,
				bootstrap: null,
				generated: null,
				trusted: null,
				proxy: null,
				proof: null,
				selectedVersion: null,
				retainPredecessor: true,
			}
			const statements = [
				db.prepare('INSERT INTO runtime_rollouts(scope, operation, revision, record) VALUES (?, ?, ?, ?)')
					.bind(intent.scope, intent.operation, intent.revision, canonical(record)),
			]
			for (const name of [intent.trustedName, intent.generatedName, intent.datasetName]) {
				statements.push(
					db.prepare('INSERT INTO runtime_rollout_resources(identity, scope, operation, revision) VALUES (?, ?, ?, ?)').bind(
						`${intent.accountId}/${name}`,
						intent.scope,
						intent.operation,
						intent.revision,
					),
				)
			}
			try {
				const results = await db.batch(statements)
				if (results.some((result) => !result.success)) throw refuse('custody transaction failed')
			} catch {
				const raced = await load(intent)
				if (raced !== null) {
					if (canonical(raced.intent) !== canonical(intent)) throw refuse('operation already has different immutable input')
					return raced
				}
				throw refuse('candidate identity is already owned or custody unavailable')
			}
			return record
		},
		compareAndSet: async (previous, next) => {
			if (canonical(previous.intent) !== canonical(next.intent)) throw refuse('rollout intent is immutable')
			const result = await db.prepare(`UPDATE runtime_rollouts SET record = ? WHERE scope = ? AND operation = ? AND revision = ? AND record = ?
AND NOT EXISTS (SELECT 1 FROM runtime_rollouts AS other WHERE other.scope = ? AND other.operation <> ? AND json_extract(other.record, '$.pending') = 1)`)
				.bind(
					canonical(next),
					previous.intent.scope,
					previous.intent.operation,
					previous.intent.revision,
					canonical(previous),
					previous.intent.scope,
					previous.intent.operation,
				)
				.run()
			return result.success && result.meta.changes === 1
		},
	}
}

export function validateProof(
	proof: CandidateProof,
	operation: string,
	registration: CandidateRegistration,
	datasetId: string,
	trusted: WorkerReceipt,
	generated: WorkerReceipt,
): void {
	if (
		canonical(proof) !== canonical({
			operation,
			revision: registration.revision,
			datasetId,
			actionModelDigest: registration.actionModelDigest,
			iamGeneration: registration.iamGeneration,
			trustedVersion: trusted.version,
			generatedVersion: generated.version,
			kernelHealthy: true,
			generatedHealthy: true,
			registrationEnabled: true,
		})
	) throw refuse('candidate health proof does not match registered identity')
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	let abort: () => void = () => {}
	const cancelled = new Promise<never>((_, reject) => {
		abort = () => reject(refuse('candidate probe timed out or cancelled'))
		if (signal.aborted) abort()
		else signal.addEventListener('abort', abort, { once: true })
	})
	try {
		return await Promise.race([work, cancelled])
	} finally {
		signal.removeEventListener('abort', abort)
	}
}

export type { NativeSerializedProxyActivationInput, NativeSerializedProxyActivator } from './runtime-rollout-contract'

export type NativeRuntimeDeploymentOptions =
	& {
		readonly accountId: string
		readonly apiToken: string
		readonly transport?: NativeHTTPTransport
	}
	& (
		| { readonly verifier: PrivateCandidateVerifier; readonly routeCandidate?: NonNullable<NativeRuntimeDeployment['routeCandidate']> }
		| { readonly verifier?: undefined; readonly routeCandidate: NonNullable<NativeRuntimeDeployment['routeCandidate']> }
	)
	& (
		| { readonly activateSerialized: NativeSerializedProxyActivator; readonly proxyGuard?: ProxySelectionGuard }
		| { readonly activateSerialized?: undefined; readonly proxyGuard: ProxySelectionGuard }
	)

function createNativeRuntimeHTTP(options: { readonly accountId: string; readonly apiToken: string; readonly transport?: NativeHTTPTransport }) {
	const transport = options.transport ?? fetch
	const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}`
	async function request(path: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
		const url = path.startsWith('/zones') ? `https://api.cloudflare.com/client/v4${path}` : `${base}${path}`
		const response = await transport(url, {
			...init,
			signal,
			redirect: 'error',
			headers: { Authorization: `Bearer ${options.apiToken}`, ...init.headers },
		})
		if (!response.ok) throw refuse(`native API refused (${response.status})`)
		return response
	}
	async function api(path: string, signal: AbortSignal, init: RequestInit = {}): Promise<unknown> {
		const response = await request(path, signal, init)
		const { success, result } = object(await response.json())
		if (success !== true) throw refuse('native API returned failure')
		return result
	}
	const script = (name: string): string => `/workers/scripts/${encodeURIComponent(name)}`
	async function accountZones(signal: AbortSignal): Promise<readonly string[]> {
		const zones: string[] = []
		let pages = 1
		for (let page = 1; page <= pages; page++) {
			const response = await request(`/zones?account.id=${encodeURIComponent(options.accountId)}&per_page=50&page=${page}`, signal)
			const { success, result, result_info: resultInfo } = object(await response.json())
			const { total_pages: totalPages, page: reportedPage } = object(resultInfo)
			if (
				success !== true || !Array.isArray(result) || typeof totalPages !== 'number' || !Number.isInteger(totalPages)
				|| totalPages < 1 || totalPages > 256 || reportedPage !== page
			) throw refuse('account zone inventory cannot be proved')
			pages = totalPages
			for (const raw of result) {
				const { account, id } = object(raw)
				const { id: accountId } = object(account)
				if (accountId !== options.accountId) throw refuse('zone inventory account mismatch')
				zones.push(text(id))
			}
		}
		return zones
	}
	async function assertFreshWorker(name: string, signal: AbortSignal): Promise<void> {
		const response = await transport(`${base}${script(name)}/settings`, {
			signal,
			redirect: 'error',
			headers: { Authorization: `Bearer ${options.apiToken}` },
		})
		if (response.status !== 404) throw refuse('candidate Worker name is occupied or absence cannot be proved')
		const { success, errors } = object(await response.json())
		if (
			success !== false || !Array.isArray(errors) || !errors.some((error) => {
				const { code } = object(error)
				return code === 10007
			})
		) {
			throw refuse('candidate absence cannot be proved')
		}
	}
	async function verifySource(item: NativeWorkerArtifact, version: string, signal: AbortSignal): Promise<void> {
		const response = await request(`${script(item.name)}/content/v2?version=${encodeURIComponent(version)}`, signal)
		if (!response.headers.get('content-type')?.startsWith('multipart/form-data') || response.headers.get('cf-entrypoint') !== item.module) {
			throw refuse('version module read-back mismatch')
		}
		const form = await response.formData()
		const source = form.get(item.module)
		if (
			!(source instanceof Blob) || [...form.keys()].length !== 1
			|| await nativeDigest(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await source.arrayBuffer())) !== item.digest
		) {
			throw refuse('version source hash read-back mismatch')
		}
	}
	const json = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
	async function active(name: string, signal: AbortSignal): Promise<string> {
		const { deployments } = object(await api(`${script(name)}/deployments`, signal))
		if (!Array.isArray(deployments)) throw refuse('invalid deployment read-back')
		const { versions } = object(deployments[0])
		if (!Array.isArray(versions) || versions.length !== 1) throw refuse('proxy has split or unknown traffic')
		const { percentage, version_id: versionId } = object(versions[0])
		if (percentage !== 100) throw refuse('deployment has split traffic')
		return text(versionId)
	}
	async function activate(name: string, version: string, signal: AbortSignal): Promise<void> {
		await api(`${script(name)}/deployments`, signal, json({ strategy: 'percentage', versions: [{ version_id: version, percentage: 100 }] }))
		if (await active(name, signal) !== version) throw refuse('deployment activation read-back mismatch')
	}
	function uploadForm(item: NativeWorkerArtifact, bindings: readonly NativeWorkerBinding[]): FormData {
		const form = new FormData()
		form.set(
			'metadata',
			JSON.stringify({
				main_module: item.module,
				compatibility_date: item.compatibilityDate,
				compatibility_flags: item.compatibilityFlags,
				bindings,
				annotations: { 'workers/tag': item.digest },
			}),
		)
		form.set(item.module, new Blob([item.source], { type: 'application/javascript+module' }), item.module)
		return form
	}
	async function verifyVersion(
		item: NativeWorkerArtifact,
		version: string,
		bindings: readonly NativeWorkerBinding[],
		signal: AbortSignal,
	): Promise<void> {
		const { resources, id, annotations } = object(await api(`${script(item.name)}/versions/${encodeURIComponent(version)}`, signal))
		const { script_runtime: scriptRuntime, bindings: remoteBindings } = object(resources)
		const { 'workers/tag': digest } = object(annotations)
		if (id !== version || digest !== item.digest) {
			throw refuse('version identity read-back mismatch')
		}
		await verifySource(item, version, signal)
		const { compatibility_date: compatibilityDate, compatibility_flags: compatibilityFlags } = object(scriptRuntime)
		if (
			compatibilityDate !== item.compatibilityDate || canonical(compatibilityFlags ?? []) !== canonical(item.compatibilityFlags)
		) {
			throw refuse('runtime configuration read-back mismatch')
		}
		if (!Array.isArray(remoteBindings) || remoteBindings.length !== bindings.length) throw refuse('version binding read-back mismatch')
		const parsedBindings = remoteBindings.map(value => {
			const { name, type, service, entrypoint, id, text } = object(value)
			return { name, type, service, entrypoint, id, text }
		})
		for (const binding of bindings) {
			const found = parsedBindings.filter((candidate) => candidate.name === binding.name)
			if (found.length !== 1 || found[0]?.type !== binding.type) throw refuse('version binding read-back mismatch')
			for (const key of ['service', 'entrypoint', 'id', 'text'] satisfies Array<keyof NativeWorkerBinding>) {
				if (binding.type !== 'secret_text' && (found[0]?.[key] ?? undefined) !== binding[key]) {
					throw refuse('version binding target read-back mismatch')
				}
			}
		}
	}
	async function assertPrivate(name: string, signal: AbortSignal): Promise<void> {
		const { enabled, previews_enabled: previewsEnabled } = object(await api(`${script(name)}/subdomain`, signal))
		if (enabled !== false || previewsEnabled !== false) throw refuse('candidate is not private')
		const domains = await api(`/workers/domains?service=${encodeURIComponent(name)}`, signal)
		if (!Array.isArray(domains) || domains.length !== 0) throw refuse('candidate has a public custom domain')
		for (const zone of await accountZones(signal)) {
			const routes = await api(`/zones/${encodeURIComponent(zone)}/workers/routes`, signal)
			if (
				!Array.isArray(routes) || routes.some((route) => {
					const { script } = object(route)
					return script === name
				})
			) throw refuse('candidate has public routes')
		}
	}
	async function createPrivateWorker(item: NativeWorkerArtifact, signal: AbortSignal): Promise<string> {
		await assertFreshWorker(item.name, signal)
		// The first upload auto-deploys; only provider-owned, binding-free deny code may run before privacy is established.
		const source = 'export default { fetch() { return new Response(null, { status: 503 }) } }'
		const deny: NativeWorkerArtifact = {
			...item,
			module: 'index.js',
			source,
			digest: await nativeDigest(source),
			services: [],
			variables: {},
			databaseName: null,
			priorVersion: null,
		}
		await api(script(item.name), signal, { method: 'PUT', body: uploadForm(deny, []) })
		await api(`${script(item.name)}/subdomain`, signal, json({ enabled: false, previews_enabled: false }))
		await assertPrivate(item.name, signal)
		const version = await active(item.name, signal)
		await verifyVersion(deny, version, [], signal)
		return version
	}
	async function routerArtifact(input: NativeProbeRoutingInput): Promise<NativeWorkerArtifact> {
		return {
			role: 'probe-router',
			name: input.routerName,
			module: 'index.js',
			source: NATIVE_PRIVATE_PROBE_ROUTER_SOURCE,
			digest: await nativeDigest(NATIVE_PRIVATE_PROBE_ROUTER_SOURCE),
			compatibilityDate: '2026-10-01',
			compatibilityFlags: [],
			services: [{ binding: 'APP', service: input.candidate.trusted.name }],
			variables: {},
			databaseName: null,
			priorVersion: input.expectedPriorVersion,
		}
	}
	function routerBindings(input: NativeProbeRoutingInput, key?: string): NativeWorkerBinding[] {
		return [
			{ name: 'APP', type: 'service', service: input.candidate.trusted.name },
			{ name: 'FABRIKA_PROBE_KEY', type: 'secret_text', ...(key === undefined ? {} : { text: key }) },
			{ name: 'ROUTER_NAME', type: 'plain_text', text: input.routerName },
			{ name: 'ROUTER_VERSION', type: 'version_metadata' },
		]
	}
	return {
		active,
		activate,
		async uploadProbeRouter(input: NativeProbeRoutingInput, key: string, signal: AbortSignal): Promise<NativeProbeRouterUpload> {
			const item = await routerArtifact(input)
			const predecessorVersion = input.expectedPriorVersion === null ? await createPrivateWorker(item, signal) : input.expectedPriorVersion
			if (input.expectedPriorVersion !== null) {
				if (await active(item.name, signal) !== input.expectedPriorVersion) throw refuse('probe router predecessor changed')
				await assertPrivate(item.name, signal)
			}
			const bindings = routerBindings(input, key)
			const { id } = object(await api(`${script(item.name)}/versions`, signal, { method: 'POST', body: uploadForm(item, bindings) }))
			const version = text(id)
			await verifyVersion(item, version, bindings, signal)
			await assertPrivate(item.name, signal)
			return { router: { name: item.name, version, digest: item.digest }, predecessorVersion }
		},
		async activateProbeRouter(input: NativeProbeRoutingInput, receipt: NativeProbeRouterUpload, signal: AbortSignal): Promise<void> {
			if (await active(input.routerName, signal) !== receipt.predecessorVersion) throw refuse('probe router predecessor changed')
			await activate(input.routerName, receipt.router.version, signal)
		},
		async assertProbeRouter(input: NativeProbeRoutingInput, receipt: WorkerReceipt, signal: AbortSignal): Promise<void> {
			const item = await routerArtifact(input)
			if (receipt.name !== item.name || receipt.digest !== item.digest || await active(item.name, signal) !== receipt.version) {
				throw refuse('probe router version changed')
			}
			await verifyVersion(item, receipt.version, routerBindings(input), signal)
			await assertPrivate(item.name, signal)
			if (
				await active(input.candidate.trusted.name, signal) !== input.candidate.trusted.version
				|| await active(input.candidate.generated.name, signal) !== input.candidate.generated.version
			) throw refuse('probe target version changed')
		},
		createDataset: async (name: string, signal: AbortSignal) => {
			const existing = await api(`/d1/database?name=${encodeURIComponent(name)}`, signal)
			if (!Array.isArray(existing) || existing.length !== 0) throw refuse('fresh candidate D1 name already exists; adoption refused')
			const { name: createdName, uuid } = object(await api('/d1/database', signal, json({ name })))
			if (createdName !== name) throw refuse('D1 creation identity mismatch')
			const id = text(uuid)
			const { uuid: verifiedId, name: verifiedName } = object(await api(`/d1/database/${encodeURIComponent(id)}`, signal))
			if (verifiedId !== id || verifiedName !== name) throw refuse('D1 read-back mismatch')
			return id
		},
		initializeDataset: async (id: string, migrations: readonly string[], signal: AbortSignal) => {
			for (const sql of migrations) {
				const result = await api(`/d1/database/${encodeURIComponent(id)}/query`, signal, json({ sql, params: [] }))
				if (
					!Array.isArray(result) || result.length === 0 || result.some((item) => {
						const { success } = object(item)
						return success !== true
					})
				) throw refuse('D1 migration failed')
			}
		},
		deployCandidate: async (
			item: NativeWorkerArtifact,
			datasetId: string,
			secrets: Readonly<Record<string, string>>,
			signal: AbortSignal,
			candidate?: NativeTrustedCandidateDeployment,
		) => {
			if (item.role === 'probe-router') throw refuse('probe routers require serialized routing custody')
			if (
				item.versionMetadataBinding !== undefined && (item.versionMetadataBinding !== 'FABRIKA_VERSION'
					|| (item.role !== 'trusted' && item.role !== 'generated') || item.services.some(service => service.binding === item.versionMetadataBinding)
					|| Object.hasOwn(item.variables, item.versionMetadataBinding) || Object.hasOwn(secrets, item.versionMetadataBinding))
			) throw refuse('unsupported runtime metadata binding')
			if (
				item.databaseIdBinding !== undefined && (item.databaseIdBinding !== 'FABRIKA_DATABASE_ID' || item.role !== 'trusted'
					|| item.databaseName === null || item.services.some(service => service.binding === item.databaseIdBinding)
					|| Object.hasOwn(item.variables, item.databaseIdBinding) || Object.hasOwn(secrets, item.databaseIdBinding))
			) throw refuse('unsupported database identity binding')
			let installedIdentity: string | undefined
			if (item.candidateIdentityBinding !== undefined) {
				if (
					item.candidateIdentityBinding !== 'FABRIKA_CANDIDATE_IDENTITY_JSON' || item.role !== 'trusted' || candidate === undefined
					|| item.versionMetadataBinding !== 'FABRIKA_VERSION' || item.databaseIdBinding !== 'FABRIKA_DATABASE_ID'
					|| item.services.some(service => service.binding === item.candidateIdentityBinding)
					|| Object.hasOwn(item.variables, item.candidateIdentityBinding)
					|| Object.hasOwn(secrets, item.candidateIdentityBinding)
				) throw refuse('unsupported installed candidate identity binding')
				const { operation, registration: rawRegistration, bootstrap: rawBootstrap, generated: rawGenerated } = nativeObject(candidate, [
					'operation',
					'registration',
					'bootstrap',
					'generated',
				])
				const registration = nativeCandidateRegistration(rawRegistration)
				const bootstrap = nativeWorkerReceipt(rawBootstrap)
				const generated = nativeWorkerReceipt(rawGenerated)
				if (
					bootstrap.name !== item.name || bootstrap.version !== item.priorVersion || bootstrap.digest !== registration.bootstrapDigest
					|| registration.datasetName !== item.databaseName
				) throw refuse('installed candidate predecessor differs from compiler custody')
				installedIdentity = JSON.stringify(
					nativeInstalledCandidateIdentity({ operation, registration, datasetId, generated, trusted: { name: item.name, digest: item.digest } }),
				)
				if (new TextEncoder().encode(installedIdentity).byteLength > 16_384) throw refuse('installed candidate identity exceeds bounds')
			}
			if (await nativeDigest(item.source) !== item.digest) throw refuse('artifact digest mismatch')
			if (
				item.role === 'generated'
				&& (item.databaseName !== null || Object.keys(item.variables).length !== 0 || item.services.length !== 1 || item.services[0]?.binding !== 'DATA'
					|| item.services[0]?.entrypoint !== 'Data')
			) throw refuse('generated artifact has excess authority')
			if (item.role === 'bootstrap' && (item.databaseName === null || item.services.length !== 0 || Object.keys(item.variables).length !== 0)) {
				throw refuse('bootstrap artifact has application authority')
			}
			if (item.role === 'trusted' && (item.priorVersion === null || await active(item.name, signal) !== item.priorVersion)) {
				throw refuse('trusted bootstrap predecessor changed')
			}
			const bindings: NativeWorkerBinding[] = item.services.map((service) => ({
				name: service.binding,
				type: 'service',
				service: service.service,
				...(service.entrypoint === undefined ? {} : { entrypoint: service.entrypoint }),
			}))
			if (item.versionMetadataBinding !== undefined) bindings.push({ name: item.versionMetadataBinding, type: 'version_metadata' })
			if (item.databaseName !== null) bindings.push({ name: 'DB', type: 'd1', id: datasetId })
			if (item.databaseIdBinding !== undefined) bindings.push({ name: item.databaseIdBinding, type: 'plain_text', text: datasetId })
			if (item.candidateIdentityBinding !== undefined && installedIdentity !== undefined) {
				bindings.push({ name: item.candidateIdentityBinding, type: 'plain_text', text: installedIdentity })
			}
			for (const [name, value] of Object.entries(item.variables)) bindings.push({ name, type: 'plain_text', text: nativeVariableText(value) })
			if (item.role !== 'trusted' && Object.keys(secrets).length > 0) throw refuse('secrets belong only to full trusted candidate')
			for (const [name, value] of Object.entries(secrets)) bindings.push({ name, type: 'secret_text', text: value })
			if (item.role === 'proxy') {
				if (item.priorVersion === null) throw refuse('proxy predecessor is required')
				const { resources, annotations } = object(await api(`${script(item.name)}/versions/${encodeURIComponent(item.priorVersion)}`, signal))
				const { bindings: previousBindings, script_runtime: scriptRuntime } = object(resources)
				const { 'workers/tag': digest } = object(annotations)
				if (!Array.isArray(previousBindings) || digest !== item.digest) {
					throw refuse('proxy code must remain unchanged')
				}
				await verifySource(item, item.priorVersion, signal)
				const { compatibility_date: compatibilityDate, compatibility_flags: compatibilityFlags } = object(scriptRuntime)
				if (
					compatibilityDate !== item.compatibilityDate
					|| canonical(compatibilityFlags ?? []) !== canonical(item.compatibilityFlags)
				) throw refuse('proxy runtime configuration must remain unchanged')
				const withoutApp = (values: readonly unknown[]) =>
					values.map(object).filter(({ name }) => name !== 'APP').sort((a, b) => {
						const { name: left } = a
						const { name: right } = b
						return text(left).localeCompare(text(right))
					})
				if (canonical(withoutApp(previousBindings)) !== canonical(withoutApp(bindings))) {
					throw refuse('proxy IAM and gate configuration must remain unchanged')
				}
			}
			if (item.role === 'bootstrap' || item.role === 'generated') await createPrivateWorker(item, signal)
			else if (item.role === 'trusted') await assertPrivate(item.name, signal)
			const { id } = object(await api(`${script(item.name)}/versions`, signal, { method: 'POST', body: uploadForm(item, bindings) }))
			const version = text(id)
			await verifyVersion(item, version, bindings, signal)
			if (item.role !== 'proxy') {
				await assertPrivate(item.name, signal)
				await activate(item.name, version, signal)
			}
			return { name: item.name, version, digest: item.digest }
		},
	}
}

export function createNativeProbeRouterDeployment(options: {
	readonly accountId: string
	readonly apiToken: string
	readonly key: string
	readonly transport?: NativeHTTPTransport
}): NativeProbeRouterDeployment {
	const http = createNativeRuntimeHTTP(options)
	return {
		assertProxyVersion: async (name, version, signal) => {
			if (await http.active(name, signal) !== version) throw refuse('proxy version changed during routed verification')
		},
		upload: (input, signal) => http.uploadProbeRouter(input, options.key, signal),
		activate: (input, receipt, signal) => http.activateProbeRouter(input, receipt, signal),
		assertActive: (input, receipt, signal) => http.assertProbeRouter(input, receipt, signal),
	}
}

export function createNativeRuntimeDeployment(options: NativeRuntimeDeploymentOptions): NativeRuntimeDeployment {
	const http = createNativeRuntimeHTTP(options)
	return {
		createDataset: http.createDataset,
		initializeDataset: http.initializeDataset,
		deployCandidate: http.deployCandidate,
		...(options.routeCandidate === undefined ? {} : { routeCandidate: options.routeCandidate }),
		verifyCandidate: async (input, signal) => {
			if (options.verifier === undefined) throw refuse('ordered private routing context is required')
			const bounded = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
			if (
				await http.active(input.trusted.name, bounded) !== input.trusted.version
				|| await http.active(input.generated.name, bounded) !== input.generated.version
			) throw refuse('candidate deployment changed before probe')
			const proof = parseProof(await abortable(options.verifier.verifyCandidate({ ...input, maxCalls: 32 }, bounded), bounded))
			if (proof === null) throw refuse('missing private candidate proof')
			if (bounded.aborted) throw refuse('candidate probe timed out')
			validateProof(proof, input.operation, input.registration, input.datasetId, input.trusted, input.generated)
			return proof
		},
		selectProxy: async (input, signal) => {
			if (options.activateSerialized !== undefined) {
				if (
					input.proof.operation !== input.operation || input.proof.kernelHealthy !== true || input.proof.generatedHealthy !== true
					|| input.proof.registrationEnabled !== true
					|| input.proof.trustedVersion !== input.trusted.version || input.proof.generatedVersion !== input.generated.version
				) throw refuse('selection proof does not match candidate versions')
				signal.throwIfAborted()
				const selected = text(await options.activateSerialized({ ...input, accountId: options.accountId }, signal))
				if (signal.aborted || selected !== input.candidate.version) throw refuse('proxy selection has no positive read-back proof')
				return selected
			}
			return options.proxyGuard.select(
				{ accountId: options.accountId, proxyName: input.candidate.name },
				input.scope,
				input.expectedPriorVersion,
				input.proof,
				async () => {
					if (
						input.proof.operation !== input.operation || input.proof.kernelHealthy !== true || input.proof.generatedHealthy !== true
						|| input.proof.registrationEnabled !== true
						|| input.proof.trustedVersion !== input.trusted.version || input.proof.generatedVersion !== input.generated.version
					) throw refuse('selection proof does not match candidate versions')
					if (
						await http.active(input.trusted.name, signal) !== input.trusted.version
						|| await http.active(input.generated.name, signal) !== input.generated.version
					) throw refuse('candidate changed after probe')
					if (await http.active(input.candidate.name, signal) !== input.expectedPriorVersion) throw refuse('proxy predecessor changed')
					await http.activate(input.candidate.name, input.candidate.version, signal)
					return input.candidate.version
				},
			)
		},
	}
}
