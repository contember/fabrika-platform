import { isStructuralError } from '@fabrika/app'
import type { AuthContext } from '@fabrika/auth'
import { API_KEY_PREFIX } from '@fabrika/auth-core'
import type {
	AdoptDeploymentNamespaceRequest,
	CreateDeploymentNamespaceRequest,
	DeploymentNamespaceClaimsDto,
	DeploymentNamespaceDetailDto,
	DeploymentNamespaceDto,
	DeploymentNamespaceHostDto,
	DeploymentNamespaceListResponse,
	DeploymentNamespacePresentationDto,
	PlanDeploymentNamespaceRequest,
	PlanDeploymentNamespaceResponse,
	ReleaseNamespaceClaimsResponse,
	RemoveDeploymentNamespaceResponse,
	RepublishAllNamespacesResponse,
	UpdateDeploymentNamespaceRequest,
} from '@fabrika/control-contract'
import type { DeployLocks, JobQueue } from '@fabrika/platform'
import {
	type ControlProvider,
	isLeaseLoss,
	PROVIDER_NAMESPACE_IMMUTABLE,
	PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED,
	type ProviderApprovedAccess,
	type ProviderClaimedResource,
	type ProviderDeploymentNamespace,
	type ProviderEnvelope,
	type ProviderNamespaceCapabilities,
	type ProviderNamespaceChange,
	type ProviderNamespaceDevSandbox,
	ProviderNamespaceError,
	type ProviderNamespaceHost,
	type ProviderNamespaceMember,
	type ProviderNamespaceMemberRouting,
	type ProviderNamespaceMutationInput,
	type ProviderNamespacePresentation,
	type ProviderNamespaceRepublishInput,
	type ProviderNamespaceUpdatePlan,
	type ProviderNamespaceUpdates,
} from '@fabrika/provider-contract'
import type { InstallationBrand } from '@fabrika/proxy-core/brand'
import { approvedProviderAccess } from '../approval/snapshot'
import {
	type AppEnvRow,
	type ClaimReleaseFence,
	type ControlRepositories,
	crossOriginsField,
	type DeploymentNamespaceRow,
	type DeploymentNamespaceState,
	type DevSandboxRow,
	isUnconfirmedNamespaceUpdate,
	mcpField,
	NamespaceResourceClaimConflictError,
	type NamespaceResourceClaimRow,
	type ReleasedClaimSet,
} from '../db'
import { devSandboxHost, openDevSandboxProxySecret, requireVault, sandboxHostKey, workspacePublication } from '../dev/sandbox-keys'
import type { InstallationBrandSource } from '../installation-brand'
import { acquireEachLease, acquireLease, exclusively, type Lease, type LeaseClock, namespaceLeaseKey, runLeaseKey } from '../lease'
import { ingestOrigin } from '../operations-catalog'
import type { ProxySecrets } from '../proxy-secret'
import type { ControlJobMessage, NamespaceJobMessage, NamespaceJobMutation } from '../run-lifecycle'
import type { Vault } from '../vault'
import { auditCommitted, committedAuditWarning } from './committed-audit'
import { fail } from './domain'
import { parseStoredEnvelope } from './provider-envelope'

/** Repairs the durable-checkpoint/queue-send crash gap; the namespace lease makes duplicate deliveries harmless. */
export async function enqueueUnsettledNamespaces(
	registry: Pick<ControlRepositories['registry'], 'listDeploymentNamespaces'>,
	queue: JobQueue<ControlJobMessage>,
): Promise<void> {
	for (const namespace of await registry.listDeploymentNamespaces()) {
		if (namespace.state === 'provisioning') await queue.send({ kind: 'namespace', namespaceId: namespace.id, mutation: 'reconcile' })
	}
}

/**
 * Republish one deployment namespace's proxy manifest from the registry.
 *
 * The proxy is the only enforcement point (ADR-0022), so its manifest — not the registry — is the live
 * authorization state; every registry change the manifest routes on has to reach it.
 */
export type NamespaceProxyChanged = (namespaceId: string, options?: { readonly brand?: InstallationBrand | null }) => Promise<void>

export interface NamespaceUseCaseContext {
	readonly repositories: ControlRepositories
	readonly provider: ControlProvider
	readonly signal: AbortSignal
	readonly auth: AuthContext
	readonly queue: JobQueue<ControlJobMessage>
	readonly namespaceProxyChanged?: NamespaceProxyChanged
	/** The installation's client logo (ADR-0066), which `republishAll` reads once for every namespace. */
	readonly brand?: InstallationBrandSource
}

/**
 * Push the registry's current routing to each named namespace proxy.
 *
 * EVERY id is attempted before anything is reported: a move touches two proxies, and stopping at the
 * first failure would leave the second silently stale — the exact shape of the bug this hook exists for.
 * A failure leaves the registry change in place (the row is already the truth) and names only the
 * namespaces; the cause is redacted before it reaches the log.
 */
export async function syncChangedNamespaceProxies(
	hook: NamespaceProxyChanged | undefined,
	namespaceIds: Iterable<string>,
): Promise<void> {
	if (hook === undefined) return
	const failed: string[] = []
	for (const namespaceId of new Set(namespaceIds)) {
		try {
			await hook(namespaceId)
		} catch (cause) {
			// A busy namespace queued a reconcile, which publishes the change after the holder: not a failure.
			if (cause instanceof NamespaceProxyBusyError) continue
			failed.push(namespaceId)
			const described = cause instanceof Error ? cause.message : 'unknown error'
			console.error(`namespace proxy sync failed for ${namespaceId}: ${redactNamespaceErrorText(described)}`)
		}
	}
	if (failed.length > 0) {
		fail(502, `the proxy manifest did not publish for deployment namespace ${failed.join(', ')} — reconcile the namespace`)
	}
}

function toNamespaceDto(row: DeploymentNamespaceRow): DeploymentNamespaceDto {
	return {
		id: row.id,
		env: row.env,
		provider: row.provider,
		exclusiveAppId: row.exclusive_app_id,
		target: parseStoredEnvelope(row.provider_target_json, `target for namespace ${row.id}`),
		state: row.state,
		...decodeNamespaceError(row.last_error),
		...(row.update_target_json === null
			? {}
			: { unconfirmedTarget: parseStoredEnvelope(row.update_target_json, `unconfirmed update target for namespace ${row.id}`) }),
		createdAt: row.created_at,
	}
}

// ── The operator-visible failure (backlog 72) ─────────────────────────────────

const ERROR_MESSAGE_MAX_LENGTH = 300
const ERROR_CODE_MAX_LENGTH = 64
const ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/
const STORED_ERROR_PATTERN = /^([A-Za-z][A-Za-z0-9_.-]*): ([\s\S]+)$/
/** The code for a failure that was not a typed provider one — the class is unknown, not absent. */
const INTERNAL_ERROR_CODE = 'internal'

/**
 * `last_error` carries `<code>: <message>` in ONE column. The code charset excludes the separator and
 * every space, so the parse below is unambiguous, and a row written before the codes existed decodes as
 * a message with no code rather than as a mis-split one.
 */
export function encodeNamespaceError(code: string, message: string): string {
	return `${code}: ${message}`
}

export function decodeNamespaceError(stored: string | null): { lastError: string | null; lastErrorCode: string | null } {
	if (stored === null) return { lastError: null, lastErrorCode: null }
	const match = STORED_ERROR_PATTERN.exec(stored)
	const code = match?.[1]
	const message = match?.[2]
	if (code === undefined || message === undefined) return { lastError: stored, lastErrorCode: null }
	return { lastError: message, lastErrorCode: code }
}

/**
 * Make a provider failure safe to store and to log. Redaction, NOT deletion: the sentence an operator
 * needs and a value that must never be persisted arrive in the same string, and discarding both is what
 * made three different live failures indistinguishable (backlog 72).
 *
 * Five hazards, each seen in this repository: userinfo in a clone URL (`x-access-token:<token>@`), the
 * signed query string of an upload URL, a `px_` credential, a signed token, and an environment
 * assignment quoted back at us (`CLOUDFLARE_API_TOKEN=…`).
 *
 * `cap` bounds the result for the ROW, which is a column an operator reads; the LOG takes it uncapped,
 * because truncating the cause is the failure mode this whole projection exists to end.
 */
export function redactNamespaceErrorText(text: string, options: { cap?: boolean } = {}): string {
	const redacted = text
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1')
		.replace(/(https?:\/\/[^\s?#]*)\?\S*/gi, '$1?***')
		.replace(new RegExp(`${API_KEY_PREFIX}[A-Za-z0-9_-]+`, 'g'), `${API_KEY_PREFIX}***`)
		.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***')
		.replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '***')
		.replace(/\b([A-Z][A-Z0-9_]{2,})=\S+/g, '$1=***')
	if (options.cap === false || redacted.length <= ERROR_MESSAGE_MAX_LENGTH) return redacted
	return `${redacted.slice(0, ERROR_MESSAGE_MAX_LENGTH)}…`
}

/** A provider code has to survive the round trip above; a malformed one is a provider bug, not a class. */
const namespaceErrorCode = (code: string): string =>
	code.length <= ERROR_CODE_MAX_LENGTH && ERROR_CODE_PATTERN.test(code) ? code : INTERNAL_ERROR_CODE

/**
 * Recognize the typed failure STRUCTURALLY as well as by identity. A duplicated
 * `@fabrika/provider-contract` in one installation's module graph would make `instanceof` false for a
 * genuine provider error and silently turn every failure back into `internal` — the exact blindness
 * backlog 72 is about.
 */
function asProviderNamespaceError(cause: unknown): ProviderNamespaceError | null {
	if (cause instanceof ProviderNamespaceError) return cause
	if (!(cause instanceof Error) || cause.name !== 'ProviderNamespaceError') return null
	const code = Reflect.get(cause, 'code')
	if (typeof code !== 'string') return null
	const detail = Reflect.get(cause, 'detail')
	return new ProviderNamespaceError(cause.message, code, Reflect.get(cause, 'retryable') === true, typeof detail === 'string' ? detail : undefined)
}

/**
 * What the row records and what the log records. The row gets a stable class and a bounded, redacted
 * message; the log gets the same text UNCAPPED and, for an untyped cause, everything the cause said.
 * Neither is ever the error OBJECT: a cause can carry a clone URL with an embedded token.
 */
function namespaceFailure(cause: unknown, mutation: NamespaceJobMutation | 'update' | 'claim check'): { code: string; message: string; log: string } {
	const generic = `namespace ${mutation} failed`
	const typed = asProviderNamespaceError(cause)
	if (typed !== null) {
		const detail = typed.detail === undefined || typed.detail.trim() === '' ? '' : ` — ${typed.detail}`
		const full = `${typed.message}${detail}`
		// Redaction can empty a message that was nothing but a credential; the encoding still has to be total.
		const message = redactNamespaceErrorText(full) || generic
		return {
			code: namespaceErrorCode(typed.code),
			message,
			log: `${redactNamespaceErrorText(full, { cap: false })}${typed.retryable ? ' (retryable)' : ''}`,
		}
	}
	const described = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)
	return { code: INTERNAL_ERROR_CODE, message: generic, log: redactNamespaceErrorText(described, { cap: false }) }
}

/**
 * Control's OWN namespace invariants, coded here so a broken checkpoint is never reported under a
 * provider's vocabulary. The class is contract-level, so a provider passes it through untouched.
 */
const namespaceCheckpointInvariant = (message: string): ProviderNamespaceError => new ProviderNamespaceError(message, 'checkpointInvariant', false)

/** A target that names a resource an application environment of the namespace already claims is never recorded. */
const namespaceResourceClaimConflict = (cause: NamespaceResourceClaimConflictError): ProviderNamespaceError =>
	new ProviderNamespaceError(
		`resource ${cause.resourceKey} of namespace ${cause.namespaceId} is claimed by an application environment, so the namespace cannot take it;`
			+ ' the target that names it is not recorded',
		'resourceClaimConflict',
		false,
	)

function namespacePresentation(c: NamespaceUseCaseContext, row: DeploymentNamespaceRow): ProviderNamespacePresentation | null {
	const operator = c.provider.namespaces?.operator
	if (operator === undefined) return null
	try {
		return operator.present(toProviderNamespace(row))
	} catch (cause) {
		fail(400, cause instanceof Error ? cause.message : 'invalid namespace presentation')
	}
}

/** Projected field by field: the hosts are answered joined with what takes them, not raw beside them. */
function toPresentationDto(presentation: ProviderNamespacePresentation): DeploymentNamespacePresentationDto {
	return {
		preset: presentation.preset,
		title: presentation.title,
		facts: presentation.facts,
		instructions: presentation.instructions,
	}
}

function toNamespaceDetail(c: NamespaceUseCaseContext, row: DeploymentNamespaceRow): DeploymentNamespaceDetailDto {
	const presentation = namespacePresentation(c, row)
	return { ...toNamespaceDto(row), presentation: presentation === null ? null : toPresentationDto(presentation) }
}

/**
 * What the namespace can serve, and what already sits on it.
 *
 * The provider names the hosts because only it knows how they come to exist; control marks the taken
 * ones because only it knows the registrations. The join is by DOMAIN, which is exactly what the proxy
 * manifest routes on, so a host reads `free` here precisely when it is available to the next `--domain`.
 */
async function namespaceHosts(
	c: NamespaceUseCaseContext,
	row: DeploymentNamespaceRow,
	hosts: readonly ProviderNamespaceHost[] | undefined,
): Promise<readonly DeploymentNamespaceHostDto[] | undefined> {
	if (hosts === undefined || hosts.length === 0) return undefined
	const takenBy = new Map<string, { appId: string; environment: string }>()
	for (const environment of await c.repositories.registry.listAppEnvsByNamespace(row.id)) {
		const domain = environment.domain
		if (domain === null || domain === '') continue
		takenBy.set(domain.toLowerCase(), { appId: environment.app_id, environment: environment.env })
	}
	return hosts.map((entry) => {
		const taken = takenBy.get(entry.host.toLowerCase())
		return { host: entry.host, port: entry.port, ...(taken === undefined ? {} : { takenBy: taken }) }
	})
}

export function toProviderNamespace(row: DeploymentNamespaceRow): ProviderDeploymentNamespace {
	return {
		id: row.id,
		env: row.env,
		...(row.exclusive_app_id === null ? {} : { exclusiveAppId: row.exclusive_app_id }),
		target: parseStoredEnvelope(row.provider_target_json, `target for namespace ${row.id}`),
	}
}

function sameCoordinates(actual: ProviderDeploymentNamespace, expected: ProviderDeploymentNamespace, providerId: string): boolean {
	return actual.id === expected.id
		&& actual.env === expected.env
		&& actual.exclusiveAppId === expected.exclusiveAppId
		&& actual.target.provider === providerId
}

function normalizeNamespace(
	capabilities: ProviderNamespaceCapabilities,
	providerId: string,
	namespace: ProviderDeploymentNamespace,
): ProviderDeploymentNamespace {
	try {
		const normalized = capabilities.normalize(namespace)
		if (!sameCoordinates(normalized, namespace, providerId)) fail(400, 'provider returned a namespace for different coordinates')
		return normalized
	} catch (cause) {
		if (isStructuralError(cause)) throw cause
		fail(400, cause instanceof Error ? cause.message : 'invalid deployment namespace')
	}
}

function namespaceResourceClaims(capabilities: ProviderNamespaceCapabilities, namespace: ProviderDeploymentNamespace): readonly string[] {
	try {
		return capabilities.namespaceResourceClaims(namespace)
	} catch (cause) {
		fail(400, cause instanceof Error ? cause.message : 'invalid namespace resource claims')
	}
}

async function namespaceCandidate(
	c: NamespaceUseCaseContext,
	id: string,
	input: CreateDeploymentNamespaceRequest | AdoptDeploymentNamespaceRequest,
): Promise<ProviderDeploymentNamespace> {
	const capabilities = c.provider.namespaces
	if (capabilities === undefined) fail(409, `provider ${c.provider.id} does not support deployment namespaces`)
	if (input.exclusiveAppId !== undefined && input.exclusiveAppId !== null && await c.repositories.registry.getApp(input.exclusiveAppId) === null) {
		fail(404, 'exclusive app not found')
	}
	return normalizeNamespace(capabilities, c.provider.id, {
		id,
		env: input.env,
		...(input.exclusiveAppId === undefined || input.exclusiveAppId === null ? {} : { exclusiveAppId: input.exclusiveAppId }),
		target: input.target,
	})
}

/** What one namespace job did. EVERY value is a HANDLED message — the consumer acks and never retries. */
export interface NamespaceJobResult {
	readonly namespaceId: string
	readonly status: 'ready' | 'failed' | 'skipped' | 'deferred'
}

export interface NamespaceJobDeps {
	readonly repositories: ControlRepositories
	readonly provider: ControlProvider
	readonly lock: DeployLocks
	readonly leaseClock?: LeaseClock
	/** Absent without a vault; then no member carries a proxy secret, and the provider refuses a contract member. */
	readonly proxySecrets?: ProxySecrets
	/** Control's vault, where a dev member's sandbox credentials are opened; absent, a namespace with a dev member fails. */
	readonly vault?: () => Promise<Vault>
	/** The installation's client logo (ADR-0066); absent without IAM's provisioning key, and the proxy draws the mark. */
	readonly brand?: InstallationBrandSource
}

/**
 * Read once per mutation. The logo is presentation, so a failed read publishes fabrika's mark and is logged, never
 * thrown: an IAM that does not answer must hold up no namespace and no deploy. The next publish draws it again.
 */
async function installationBrand(deps: Pick<NamespaceJobDeps, 'brand'>, namespaceId: string): Promise<InstallationBrand | null> {
	if (deps.brand === undefined) return null
	try {
		return await deps.brand.read()
	} catch (cause) {
		const described = cause instanceof Error ? cause.message : 'unknown error'
		console.warn(
			`namespace ${namespaceId}: IAM did not answer with the installation's logo, so the proxy publishes fabrika's mark: ${
				redactNamespaceErrorText(described)
			}`,
		)
		return null
	}
}

/**
 * Persist one namespace row as the holder of its lease; a write the fence refused ends the lease. Only a
 * job's `claim` moves a `pending` row: any other write keeps an operator's requeue for the queued job.
 *
 * A write that records a target the provider produced passes the capabilities in `acquire`: the resources that target
 * names are claimed for the namespace with it, because a member deploy refuses a namespace whose claims are missing.
 * A key another owner holds fails the write and leaves the stored target as it was.
 */
async function writeNamespace(
	repositories: ControlRepositories,
	lease: Lease,
	row: DeploymentNamespaceRow,
	namespace: ProviderDeploymentNamespace,
	state: DeploymentNamespaceState,
	options: { lastError?: string; claim?: true; acquire?: ProviderNamespaceCapabilities; alsoHeld?: Lease } = {},
): Promise<void> {
	const resourceKeys = options.acquire?.namespaceResourceClaims(namespace) ?? []
	let written: boolean
	try {
		written = await repositories.registry.writeDeploymentNamespace({
			id: row.id,
			createdAt: row.created_at,
			fence: lease.fence(),
			...(options.alsoHeld === undefined ? {} : { alsoHeld: { key: options.alsoHeld.key, fence: options.alsoHeld.fence() } }),
			providerTargetJson: JSON.stringify(namespace.target),
			state,
			lastError: options.lastError ?? null,
			claim: options.claim === true,
			resourceKeys,
		})
	} catch (cause) {
		if (cause instanceof NamespaceResourceClaimConflictError) throw namespaceResourceClaimConflict(cause)
		throw cause
	}
	lease.assertWritten(written)
}

/**
 * Every app environment the namespace's entry point routes, read under its lease, with the secret its proxy sends and
 * its approved access: the proxy table of a contract application comes from `approvedSnapshot`, never from its artifact (ADR-0050).
 * A `dev` member is routed only through its workspace sandboxes, each from its own published bootstrap run, and never on
 * its base domain: the environment-level publication of a bootstrap names no upstream. The provider gets the namespace's
 * sandbox host key only while a sandbox is recorded.
 */
async function namespaceMembers(
	deps: Pick<NamespaceJobDeps, 'repositories' | 'proxySecrets' | 'vault'>,
	namespaceId: string,
): Promise<{ readonly members: ProviderNamespaceMember[]; readonly sandboxKey?: string }> {
	const members: ProviderNamespaceMember[] = []
	let sandboxed = false
	for (const row of await deps.repositories.registry.listAppEnvsByNamespace(namespaceId)) {
		const sandboxes = row.kind === 'dev'
			? (await deps.repositories.devSandboxes.listByEnvironment(row.app_id, row.env)).filter((sandbox) =>
				sandbox.state === 'creating' || sandbox.state === 'ready'
			)
			: []
		const operationsOrigin = ingestOrigin(await deps.repositories.operationsCatalog.getActiveIngestConfig(row.app_id, row.env))
		const base = {
			appId: row.app_id,
			env: row.env,
			...(row.domain === null ? {} : { domain: row.domain }),
			...crossOriginsField(row),
			...mcpField(row),
			artifact: parseStoredEnvelope(row.provider_artifact_json, `artifact for ${row.app_id}/${row.env}`),
			...(operationsOrigin === undefined ? {} : { operationsOrigin }),
			...suspendedField(row),
		}
		if (row.kind === 'dev') {
			if (sandboxes.length > 0) sandboxed = true
			members.push({ ...base, devSandboxes: sandboxes.length === 0 ? [] : await memberSandboxes(deps, row, sandboxes) })
			continue
		}
		const proxySecret = await deps.proxySecrets?.forAppEnv(row.app_id, row.env)
		members.push({ ...base, ...(proxySecret === undefined ? {} : { proxySecret }), ...approvedProviderAccess(row) })
	}
	return sandboxed ? { members, sandboxKey: await sandboxHostKey(deps, namespaceId) } : { members }
}

/** A suspended environment stays in the manifest, so its hosts stay claimed, and its entry answers 503. */
function suspendedField(row: AppEnvRow): { readonly suspended?: true } {
	return row.suspended_at === null ? {} : { suspended: true }
}

/**
 * The ready sandboxes of a dev member that have published a bootstrap run; the others have no proxy table yet. A sandbox
 * whose secret or publication cannot be read is not routed, and the rest of the namespace still is.
 */
async function memberSandboxes(
	deps: Pick<NamespaceJobDeps, 'repositories' | 'vault'>,
	row: SandboxedEnvironment,
	rows: readonly DevSandboxRow[],
): Promise<ProviderNamespaceDevSandbox[]> {
	const vault = await requireVault(deps)
	const sandboxes: ProviderNamespaceDevSandbox[] = []
	for (const routed of await routedSandboxes(deps.repositories, row, rows)) {
		try {
			sandboxes.push({
				workspaceId: routed.sandbox.workspace_id,
				host: routed.host,
				upstreamHost: routed.upstreamHost,
				proxySecret: await openDevSandboxProxySecret(vault, routed.sandbox),
				access: routed.access,
			})
		} catch {
			unroutedSandbox(routed.sandbox)
		}
	}
	return sandboxes
}

type SandboxedEnvironment = { readonly app_id: string; readonly env: string; readonly domain: string | null }

/** The sandboxes `memberSandboxes` routes, before any secret is opened. */
async function routedSandboxes(
	repositories: Pick<ControlRepositories, 'runs'>,
	row: SandboxedEnvironment,
	rows: readonly DevSandboxRow[],
): Promise<{ readonly sandbox: DevSandboxRow; readonly host: string; readonly upstreamHost: string; readonly access: ProviderApprovedAccess }[]> {
	const domain = row.domain
	if (domain === null || domain === '') return []
	const routed: { sandbox: DevSandboxRow; host: string; upstreamHost: string; access: ProviderApprovedAccess }[] = []
	for (const sandbox of rows) {
		const upstreamHost = sandbox.upstream_host
		if (sandbox.state !== 'ready' || upstreamHost === null) continue
		try {
			const publication = await workspacePublication(repositories, sandbox)
			if (publication === null) continue
			routed.push({ sandbox, host: devSandboxHost(domain, sandbox.workspace_id), upstreamHost, access: publication.access })
		} catch {
			unroutedSandbox(sandbox)
		}
	}
	return routed
}

const unroutedSandbox = (sandbox: DevSandboxRow): void =>
	console.error(`dev sandbox of workspace ${sandbox.workspace_id}: its proxy secret or published snapshot cannot be read, so it is not routed`)

/**
 * A namespace's entry point routes each host to one member, so the member a write or a publication changes may not be
 * routed on a host a sibling is routed on. The provider's rule decides which hosts those are; a sibling the entry point
 * cannot route already stops the namespace's republish, and is not this member's to refuse.
 */
export async function assertNamespaceHostsFree(
	c: { readonly provider: ControlProvider; readonly repositories: ControlRepositories },
	namespaceId: string | null,
	candidate: ProviderNamespaceMemberRouting,
): Promise<void> {
	const memberHosts = c.provider.namespaces?.memberHosts
	if (namespaceId === null || memberHosts === undefined) return
	let hosts: ReadonlySet<string>
	try {
		hosts = new Set(memberHosts(candidate))
	} catch (cause) {
		fail(400, cause instanceof Error ? cause.message : 'invalid namespace member')
	}
	if (hosts.size === 0) return
	for (const row of await c.repositories.registry.listAppEnvsByNamespace(namespaceId)) {
		if (row.app_id === candidate.appId && row.env === candidate.env) continue
		let artifact: ProviderEnvelope
		try {
			artifact = parseStoredEnvelope(row.provider_artifact_json, `artifact for ${row.app_id}/${row.env}`)
		} catch {
			continue
		}
		const routing = await namespaceMemberRouting(c.repositories, row, artifact)
		let taken: string | undefined
		try {
			taken = memberHosts(routing).find((host) => hosts.has(host))
		} catch {
			continue
		}
		if (taken !== undefined) fail(409, `host ${taken} is already routed to ${row.app_id}/${row.env} in deployment namespace ${namespaceId}`)
	}
}

/** What a republish routes one environment of the namespace on, with `artifact`, read from the registry alone: no secret is opened. */
export async function namespaceMemberRouting(
	repositories: Pick<ControlRepositories, 'runs' | 'devSandboxes'>,
	row: AppEnvRow,
	artifact: ProviderEnvelope,
): Promise<ProviderNamespaceMemberRouting> {
	const base = { appId: row.app_id, env: row.env, ...(row.domain === null ? {} : { domain: row.domain }), artifact }
	if (row.kind !== 'dev') return { ...base, ...approvedProviderAccess(row) }
	const sandboxes = await routedSandboxes(repositories, row, await repositories.devSandboxes.listByEnvironment(row.app_id, row.env))
	return { ...base, devSandboxes: sandboxes.map(({ sandbox, host }) => ({ workspaceId: sandbox.workspace_id, host })) }
}

/**
 * Run one queued namespace mutation.
 *
 * The state guard is what makes redelivery safe: a namespace that already settled (`ready`/`failed`),
 * belongs to another provider, or no longer exists is a NO-OP, while one left `provisioning` by a
 * crashed worker is RESUMED — the provider's checkpoints exist precisely so a re-run picks up where it
 * stopped instead of repeating the work.
 *
 * The lease serializes two workers against one namespace; `control` runs more than one container, so
 * the sequential in-process consumer is not on its own enough.
 */
export async function runNamespaceJob(deps: NamespaceJobDeps, message: NamespaceJobMessage): Promise<NamespaceJobResult> {
	const skipped: NamespaceJobResult = { namespaceId: message.namespaceId, status: 'skipped' }
	const runnable = (row: DeploymentNamespaceRow | null): row is DeploymentNamespaceRow =>
		row !== null && row.provider === deps.provider.id && (row.state === 'pending' || row.state === 'provisioning')
	if (!runnable(await deps.repositories.registry.getDeploymentNamespace(message.namespaceId))) return skipped
	const lease = await acquireLease(deps.lock, namespaceLeaseKey(message.namespaceId), deps.leaseClock)
	if (lease === null) return { namespaceId: message.namespaceId, status: 'deferred' }
	try {
		// Re-read UNDER the lease, as `executeDeploy` re-verifies its run: the first read raced whoever held
		// it, so both the guard and the target handed to the provider have to come from after the acquire.
		const row = await deps.repositories.registry.getDeploymentNamespace(message.namespaceId)
		lease.assertHeld()
		if (!runnable(row)) return skipped
		return { namespaceId: row.id, status: await mutateNamespace(deps, row, message.mutation, lease) }
	} finally {
		await lease.release()
	}
}

/**
 * Whether a stored namespace or environment of this provider lives in the resource. One broken record must not stop every
 * other namespace, so a target that cannot be read holds only what its text names.
 */
export function holdsResource(
	provider: ControlProvider,
	row: { readonly provider: string; readonly provider_target_json: string },
	resource: string,
): boolean {
	if (row.provider !== provider.id) return false
	let target: ProviderEnvelope
	try {
		target = parseStoredEnvelope(row.provider_target_json, 'a stored provider target')
	} catch {
		return row.provider_target_json.includes(JSON.stringify(resource))
	}
	return provider.namespaces?.operator?.adoption?.resourceOf(target) === resource
}

/**
 * Two namespaces over one provider resource would rebuild one proxy in turn. A creation learns its resource only in its
 * job: the provider finds again what a removed namespace of the same id left, which another one may hold since. So a
 * resource found now (`stored` does not name it) must have no other holder, and of two that both name it already, the
 * later one stops.
 */
async function assertResourceNotHeld(
	deps: NamespaceJobDeps,
	row: DeploymentNamespaceRow,
	stored: ProviderDeploymentNamespace,
	next: ProviderDeploymentNamespace,
): Promise<void> {
	const adoption = deps.provider.namespaces?.operator?.adoption
	const resource = adoption?.resourceOf(next.target)
	if (adoption === undefined || resource === undefined) return
	const found = adoption.resourceOf(stored.target) !== resource
	const holder = (await deps.repositories.registry.listDeploymentNamespaces()).find((other) =>
		other.id !== row.id
		&& (found || other.created_at < row.created_at || (other.created_at === row.created_at && other.id < row.id))
		&& holdsResource(deps.provider, other, resource)
	)
	if (holder === undefined) return
	throw new ProviderNamespaceError(
		`deployment namespace ${holder.id} holds ${resource} already; move the applications of this one to a namespace under another id, then remove it`,
		'resourceClaimConflict',
		false,
	)
}

/**
 * Runs `claim`, from the check of who holds a provider resource to the write that records it, as the only one of every
 * namespace. A holder that died frees it after `LEASE_TTL_MS`, so the refusal is retryable.
 */
const claimingResource = <T>(locks: DeployLocks, signal: AbortSignal, claim: (lease: Lease) => Promise<T>): Promise<T> =>
	exclusively(
		locks,
		'namespace-resource',
		signal,
		() => new ProviderNamespaceError('another deployment namespace is recording its resource', RESOURCE_CLAIM_BUSY, true),
		claim,
	)
const RESOURCE_CLAIM_BUSY = 'resourceClaimBusy'

/** Checks that no other namespace holds the resource `next` names, and runs `write` before another one can record it. */
async function recordResource(
	deps: NamespaceJobDeps,
	row: DeploymentNamespaceRow,
	stored: ProviderDeploymentNamespace,
	next: ProviderDeploymentNamespace,
	signal: AbortSignal,
	write: (claim?: Lease) => Promise<void>,
): Promise<void> {
	if (deps.provider.namespaces?.operator?.adoption?.resourceOf(next.target) === undefined) return write()
	await claimingResource(deps.repositories.registry.namespaceLocks(), signal, async (lease) => {
		await assertResourceNotHeld(deps, row, stored, next)
		await write(lease)
	})
}

type NamespaceMutationStatus = 'ready' | 'failed' | 'skipped'

/**
 * The provider mutation itself. It has exactly ONE caller — the job above — so a provider refusal is a
 * HANDLED outcome recorded on the row, not a thrown 502: retrying an unrecoverable provider error just
 * burns the retry budget, and the row already carries what an operator reads.
 */
async function mutateNamespace(
	deps: NamespaceJobDeps,
	row: DeploymentNamespaceRow,
	mutation: NamespaceJobMutation,
	lease: Lease,
): Promise<NamespaceMutationStatus> {
	const capabilities = deps.provider.namespaces
	if (capabilities === undefined) return 'skipped'
	let current = toProviderNamespace(row)
	await writeNamespace(deps.repositories, lease, row, current, 'provisioning', { claim: true })
	const { members, sandboxKey } = await namespaceMembers(deps, row.id)
	const providerInput: ProviderNamespaceMutationInput = {
		namespace: current,
		members,
		...(sandboxKey === undefined ? {} : { sandboxKey }),
		// The signal belongs to the JOB, never to a request — a caller that hangs up must not cancel this.
		signal: lease.signal,
		events: {
			checkpoint: async (namespace) => {
				if (!sameCoordinates(namespace, current, deps.provider.id)) {
					throw namespaceCheckpointInvariant('provider checkpoint changed namespace coordinates')
				}
				// `current` is always the stored target: the failure write below records it again.
				await recordResource(
					deps,
					row,
					current,
					namespace,
					lease.signal,
					(alsoHeld) =>
						writeNamespace(deps.repositories, lease, row, namespace, 'provisioning', {
							acquire: capabilities,
							...(alsoHeld === undefined ? {} : { alsoHeld }),
						}),
				)
				current = namespace
			},
			boundary: async () => lease.assertHeld(),
		},
	}
	try {
		await recordResource(deps, row, current, current, lease.signal, async () => {})
		const input = { ...providerInput, brand: await installationBrand(deps, row.id) }
		const result = mutation === 'provision' ? await capabilities.provision(input) : await capabilities.reconcile(input)
		if (!sameCoordinates(result, current, deps.provider.id)) throw new Error('provider result changed namespace coordinates')
		await recordResource(
			deps,
			row,
			current,
			result,
			lease.signal,
			(alsoHeld) =>
				writeNamespace(deps.repositories, lease, row, result, 'ready', {
					acquire: capabilities,
					...(alsoHeld === undefined ? {} : { alsoHeld }),
				}),
		)
		current = result
		return 'ready'
	} catch (cause) {
		lease.assertHeld()
		const failure = namespaceFailure(cause, mutation)
		console.error(`namespace ${mutation} failed for ${row.id}: ${failure.code}: ${failure.log}`)
		const state = asProviderNamespaceError(cause)?.retryable === true ? 'provisioning' : 'failed'
		await writeNamespace(deps.repositories, lease, row, current, state, { lastError: encodeNamespaceError(failure.code, failure.message) })
		return 'failed'
	}
}

export interface NamespaceRepublishDeps extends NamespaceJobDeps {
	/** Where an unsettled rebuild is handed to a namespace `reconcile` job. */
	readonly queue: Pick<JobQueue<ControlJobMessage>, 'send'>
}

export interface NamespaceRepublishOptions {
	readonly wait: ProviderNamespaceRepublishInput['wait']
	readonly signal?: AbortSignal
	/** The caller's own step boundary, e.g. a deploy's cancellation read. */
	readonly boundary?: () => Promise<void>
	/** The logo a caller already read for several namespaces; absent, this republish reads it. */
	readonly brand?: InstallationBrand | null
	/** Progress lines while the provider republishes, e.g. into a deploy's log: the wait may take minutes. */
	readonly log?: (line: string) => void
}

/** A republish that found the namespace's lease held: the reconcile it queued publishes the change after the holder. */
export class NamespaceProxyBusyError extends Error {
	override readonly name = 'NamespaceProxyBusyError'
}

/** How often a waiting republish says it still waits. */
const REPUBLISH_PROGRESS_MS = 15_000

/**
 * Rebuild one namespace's entry point from the registry (ADR-0044). The namespace stays `provisioning`
 * until the rebuild is live; one that ends any other way is handed to a `reconcile` job. A provider
 * without the capability has nothing to republish.
 */
export async function republishNamespace(deps: NamespaceRepublishDeps, namespaceId: string, options: NamespaceRepublishOptions): Promise<void> {
	if (deps.provider.namespaces?.republish === undefined) return
	const lease = await acquireLease(deps.lock, namespaceLeaseKey(namespaceId), deps.leaseClock)
	if (lease === null) {
		// The holder may have read the members before this change; a queued reconcile publishes it after.
		await deps.repositories.registry.requeueDeploymentNamespace(namespaceId)
		await deps.queue.send({ kind: 'namespace', namespaceId, mutation: 'reconcile' })
		throw new NamespaceProxyBusyError(`Namespace ${namespaceId} proxy is busy; a reconcile is queued`)
	}
	try {
		await republishUnderLease(deps, lease, namespaceId, options)
	} finally {
		await lease.release()
	}
}

/** `republishNamespace` for a caller that already holds the namespace lease. */
export async function republishUnderLease(
	deps: NamespaceRepublishDeps,
	lease: Lease,
	namespaceId: string,
	options: NamespaceRepublishOptions,
): Promise<void> {
	const capabilities = deps.provider.namespaces
	if (capabilities?.republish === undefined) return
	const row = await deps.repositories.registry.getDeploymentNamespace(namespaceId)
	lease.assertHeld()
	if (row === null) throw new Error(`deployment namespace ${namespaceId} not found`)
	if (row.provider !== deps.provider.id) throw new Error(`Namespace ${namespaceId} is not ready`)
	if (isUnconfirmedNamespaceUpdate(row)) {
		// Rebuilding now would write `provisioning` over the mark; the update's clearing write replays this.
		await deps.repositories.registry.requeueDeploymentNamespace(namespaceId)
		throw new Error(`${unconfirmedUpdateRefusal(namespaceId)}; the proxy republishes once it completes`)
	}
	if (row.state === 'failed') throw new Error(namespaceNotReady(row))
	let current = toProviderNamespace(row)
	const { members, sandboxKey } = await namespaceMembers(deps, row.id)
	await writeNamespace(deps.repositories, lease, row, current, 'provisioning')
	const reconcileLater = (): Promise<void> => deps.queue.send({ kind: 'namespace', namespaceId, mutation: 'reconcile' })
	let settled: boolean
	const started = Date.now()
	const seconds = (): number => Math.round((Date.now() - started) / 1000)
	options.log?.(`republishing the namespace proxy for ${members.length} applications; this waits for the provider`)
	const progress = options.log === undefined
		? undefined
		: setInterval(() => options.log?.(`still waiting for the namespace proxy to republish (${seconds()} s)`), REPUBLISH_PROGRESS_MS)
	try {
		const result = await capabilities.republish({
			namespace: current,
			members,
			...(sandboxKey === undefined ? {} : { sandboxKey }),
			brand: options.brand === undefined ? await installationBrand(deps, row.id) : options.brand,
			wait: options.wait,
			signal: options.signal === undefined ? lease.signal : AbortSignal.any([lease.signal, options.signal]),
			events: {
				checkpoint: async (namespace) => {
					if (!sameCoordinates(namespace, current, deps.provider.id)) {
						throw namespaceCheckpointInvariant('provider checkpoint changed namespace coordinates')
					}
					await writeNamespace(deps.repositories, lease, row, namespace, 'provisioning', { acquire: capabilities })
					current = namespace
				},
				boundary: async () => {
					lease.assertHeld()
					await options.boundary?.()
				},
			},
		})
		if (!sameCoordinates(result.namespace, current, deps.provider.id)) throw new Error('provider result changed namespace coordinates')
		settled = result.settled
		clearInterval(progress)
		options.log?.(`the namespace proxy ${settled ? 'republished' : 'is still republishing; a reconcile job finishes it'} after ${seconds()} s`)
		// Inside the try: a final write refused (a claimed resource, a lost lease) is handed to a reconcile like any failure.
		await writeNamespace(deps.repositories, lease, row, result.namespace, settled ? 'ready' : 'provisioning', { acquire: capabilities })
	} catch (cause) {
		await reconcileLater().catch(() => console.error(`namespace ${namespaceId}: the reconcile job could not be queued`))
		throw cause
	} finally {
		clearInterval(progress)
	}
	if (!settled) await reconcileLater()
}

/**
 * The TRIGGER is durable in the same order a deploy's is: the row is persisted first, the queue is
 * touched second, so a queue that is momentarily unavailable leaves a namespace an operator can
 * reconcile rather than one that was never recorded.
 */
async function enqueueNamespaceJob(c: NamespaceUseCaseContext, row: DeploymentNamespaceRow, mutation: NamespaceJobMutation): Promise<void> {
	await c.queue.send({ kind: 'namespace', namespaceId: row.id, mutation })
}

async function auditMutation(
	c: Pick<NamespaceUseCaseContext, 'auth'>,
	action:
		| 'namespace.create'
		| 'namespace.adopt'
		| 'namespace.reconcile'
		| 'namespace.republish'
		| 'namespace.update'
		| 'namespace.remove'
		| 'namespace.claims.release',
	row: DeploymentNamespaceRow,
	extra: Readonly<Record<string, unknown>> = {},
): Promise<void> {
	await c.auth.audit({
		action,
		resourceType: 'deployment_namespace',
		resourceId: row.id,
		metadata: { env: row.env, provider: row.provider, exclusiveAppId: row.exclusive_app_id, state: row.state, ...extra },
	})
}

/**
 * Publish the installation's current client logo (ADR-0066) to the proxy of every namespace: what the console runs after
 * the logo changes in IAM, whose proxy pages show it only once their manifest is published again.
 *
 * The logo is read ONCE, and here a failed read is the answer, because the change it was asked to publish would not
 * reach a proxy. A ready namespace republishes with it, all of them at once; one whose lease a deploy holds is not a
 * failure, because the republish queued a reconcile that publishes after the deploy. One mid-change may have read the
 * logo before it changed, so it goes back to `pending` and gets a reconcile, which reads it again under the lease (as
 * `namespaces.reconcile` does: a reconcile sent to a row its running job then marks `ready` would be skipped). A
 * failed namespace publishes nothing until it is repaired, and reads the logo then. Every namespace is attempted, and
 * each one that publishes is audited, before a failure is reported; the answer names the ones that will show the logo.
 */
export async function republishAllNamespacesUseCase(c: NamespaceUseCaseContext): Promise<RepublishAllNamespacesResponse> {
	const hook = c.namespaceProxyChanged
	if (hook === undefined) return { namespaceIds: [] }
	let brand: InstallationBrand | null = null
	if (c.brand !== undefined) {
		try {
			brand = await c.brand.read()
		} catch {
			fail(502, "IAM did not answer with the installation's logo, so no proxy was republished; try again")
		}
	}
	const rows = (await c.repositories.registry.listDeploymentNamespaces()).filter((row) => row.provider === c.provider.id)
	const failed = new Set<string>()
	await Promise.all(
		rows.filter((row) => row.state === 'ready').map(async (row) => {
			try {
				await hook(row.id, { brand })
			} catch (cause) {
				if (cause instanceof NamespaceProxyBusyError) return
				failed.add(row.id)
				const described = cause instanceof Error ? cause.message : 'unknown error'
				console.error(`namespace proxy sync failed for ${row.id}: ${redactNamespaceErrorText(described)}`)
				return
			}
			await auditMutation(c, 'namespace.republish', row)
		}),
	)
	for (const row of rows.filter((candidate) => candidate.state === 'provisioning')) {
		// State only, as `namespaces.reconcile` requeues: the running job leaves the row `pending`, so the reconcile runs
		// after it. A row that moved on meanwhile is skipped; one an update marked replays the request when it completes.
		const queued = await c.repositories.registry.requeueDeploymentNamespace(row.id)
		if (queued === null || isUnconfirmedNamespaceUpdate(queued)) continue
		await enqueueNamespaceJob(c, queued, 'reconcile')
		await auditMutation(c, 'namespace.reconcile', queued)
	}
	if (failed.size > 0) fail(502, `the proxy manifest did not publish for deployment namespace ${[...failed].join(', ')}: reconcile the namespace`)
	return { namespaceIds: rows.filter((row) => row.state === 'provisioning' || row.state === 'ready').map((row) => row.id) }
}

/** Whether the namespace's proxy can serve MCP tools (ADR-0109): what `apps.environments.setMcp` asks before it writes. */
function servesTools(provider: ControlProvider, row: DeploymentNamespaceRow): boolean {
	const { namespaces } = provider
	if (namespaces?.assertServesTools === undefined) return false
	try {
		namespaces.assertServesTools(toProviderNamespace(row))
		return true
	} catch (cause) {
		if (cause instanceof ProviderNamespaceError) return false
		throw cause
	}
}

export async function listNamespacesUseCase(c: NamespaceUseCaseContext): Promise<DeploymentNamespaceListResponse> {
	const rows = await c.repositories.registry.listDeploymentNamespaces()
	const operator = c.provider.namespaces?.operator
	return {
		items: rows.filter((row) => row.provider === c.provider.id).map((row) => ({ ...toNamespaceDto(row), servesTools: servesTools(c.provider, row) })),
		operator: operator === undefined
			? null
			: { presets: operator.presets, ...(operator.publicAccess === undefined ? {} : { publicAccess: operator.publicAccess }) },
	}
}

export async function getNamespaceUseCase(c: NamespaceUseCaseContext, id: string): Promise<DeploymentNamespaceDetailDto> {
	const row = await c.repositories.registry.getDeploymentNamespace(id)
	if (row === null) fail(404, 'deployment namespace not found')
	if (row.provider !== c.provider.id) fail(409, `deployment namespace belongs to provider ${row.provider}`)
	// The one read that answers "what can I pass as `--domain`", so it is the one that pays for the join.
	const presentation = namespacePresentation(c, row)
	const hosts = await namespaceHosts(c, row, presentation?.hosts)
	return {
		...toNamespaceDto(row),
		presentation: presentation === null ? null : toPresentationDto(presentation),
		...(hosts === undefined ? {} : { hosts }),
		claims: await environmentClaims(c, row.id),
	}
}

/** The claims the namespace's application environments hold, one entry per environment; the namespace's own are left out. */
async function environmentClaims(c: NamespaceUseCaseContext, namespaceId: string): Promise<DeploymentNamespaceClaimsDto[]> {
	const byOwner = new Map<string, { appId: string; env: string; resourceKeys: string[] }>()
	for (const claim of await c.repositories.registry.listNamespaceResourceClaims(namespaceId)) {
		if (claim.owner_app_id === null || claim.owner_env === null) continue
		const key = `${claim.owner_app_id}/${claim.owner_env}`
		const entry = byOwner.get(key) ?? { appId: claim.owner_app_id, env: claim.owner_env, resourceKeys: [] }
		entry.resourceKeys.push(claim.resource_key)
		byOwner.set(key, entry)
	}
	return [...byOwner.values()].sort((a, b) => a.appId.localeCompare(b.appId) || a.env.localeCompare(b.env))
}

/** `adopt` plans the takeover of that existing provider resource instead of a new one. */
export async function planNamespaceUseCase(
	c: Pick<NamespaceUseCaseContext, 'repositories' | 'provider'>,
	input: PlanDeploymentNamespaceRequest,
	adopt?: string,
): Promise<PlanDeploymentNamespaceResponse> {
	const capabilities = c.provider.namespaces
	const operator = capabilities?.operator
	if (capabilities === undefined || operator === undefined) fail(409, `provider ${c.provider.id} does not support namespace planning`)
	const { adoption } = operator
	if (adopt !== undefined && adoption === undefined) fail(409, `provider ${c.provider.id} takes over no existing resource as a namespace`)
	if (input.exclusiveAppId !== undefined && await c.repositories.registry.getApp(input.exclusiveAppId) === null) fail(404, 'exclusive app not found')
	try {
		const planned = adopt === undefined || adoption === undefined ? operator.plan(input) : adoption.plan(input, adopt)
		if (
			planned.namespace.id !== input.id
			|| planned.namespace.env !== input.env
			|| planned.namespace.exclusiveAppId !== input.exclusiveAppId
			|| planned.namespace.target.provider !== c.provider.id
		) fail(400, 'provider returned a namespace plan for different coordinates')
		const normalized = normalizeNamespace(capabilities, c.provider.id, planned.namespace)
		return { namespace: normalized, presentation: operator.present(normalized) }
	} catch (cause) {
		if (isStructuralError(cause)) throw cause
		fail(400, cause instanceof Error ? cause.message : 'invalid namespace plan')
	}
}

export async function createNamespaceUseCase(
	c: NamespaceUseCaseContext,
	input: CreateDeploymentNamespaceRequest,
): Promise<DeploymentNamespaceDetailDto> {
	const candidate = await namespaceCandidate(c, input.id, input)
	if (await c.repositories.registry.getDeploymentNamespace(candidate.id) !== null) fail(409, 'deployment namespace already exists')
	const capabilities = c.provider.namespaces
	if (capabilities === undefined) fail(409, `provider ${c.provider.id} does not support deployment namespaces`)
	// The row lands `pending` (the insert's default) and the provider mutation runs behind the queue —
	// it takes minutes, and the caller used to receive a gateway timeout instead of a result (backlog 74).
	const created = await c.repositories.registry.createDeploymentNamespaceWithResourceClaims({
		id: candidate.id,
		env: candidate.env,
		exclusiveAppId: candidate.exclusiveAppId ?? null,
		provider: c.provider.id,
		providerTargetJson: JSON.stringify(candidate.target),
	}, namespaceResourceClaims(capabilities, candidate))
	await enqueueNamespaceJob(c, created, 'provision')
	await auditMutation(c, 'namespace.create', created)
	return toNamespaceDetail(c, created)
}

export async function adoptNamespaceUseCase(
	c: NamespaceUseCaseContext,
	id: string,
	input: AdoptDeploymentNamespaceRequest,
): Promise<DeploymentNamespaceDetailDto> {
	const candidate = await namespaceCandidate(c, id, input)
	if (await c.repositories.registry.getDeploymentNamespace(id) !== null) fail(409, 'deployment namespace already exists')
	const capabilities = c.provider.namespaces
	if (capabilities === undefined) fail(409, `provider ${c.provider.id} does not support deployment namespaces`)
	const record = (held?: Lease) =>
		c.repositories.registry.createDeploymentNamespaceWithResourceClaims(
			{
				id,
				env: candidate.env,
				exclusiveAppId: candidate.exclusiveAppId ?? null,
				provider: c.provider.id,
				providerTargetJson: JSON.stringify(candidate.target),
			},
			namespaceResourceClaims(capabilities, candidate),
			held === undefined ? undefined : { key: held.key, fence: held.fence() },
		)
	const resource = capabilities.operator?.adoption?.resourceOf(candidate.target)
	const created = resource === undefined
		? await record()
		: await claimingResource(c.repositories.registry.namespaceLocks(), c.signal, async (lease) => {
			const holder = (await c.repositories.registry.listDeploymentNamespaces()).find((other) => holdsResource(c.provider, other, resource))
			if (holder !== undefined) fail(409, 'the resource is in use here already, so it was not taken over')
			return record(lease)
		}).catch((cause: unknown) => {
			if (cause instanceof ProviderNamespaceError && cause.code === RESOURCE_CLAIM_BUSY) {
				fail(409, `${cause.message}, so nothing was taken over; try again`)
			}
			throw cause
		})
	await enqueueNamespaceJob(c, created, 'reconcile')
	await auditMutation(c, 'namespace.adopt', created)
	return toNamespaceDetail(c, created)
}

export async function reconcileNamespaceUseCase(c: NamespaceUseCaseContext, id: string): Promise<DeploymentNamespaceDetailDto> {
	const row = await c.repositories.registry.getDeploymentNamespace(id)
	if (row === null) fail(404, 'deployment namespace not found')
	if (row.provider !== c.provider.id) fail(409, `deployment namespace belongs to provider ${row.provider}`)
	// Re-applying the stored target would fight a live change it does not describe yet.
	refuseUnconfirmedUpdate(row)
	const capabilities = c.provider.namespaces
	if (capabilities === undefined) fail(409, `provider ${c.provider.id} does not support deployment namespaces`)
	try {
		await c.repositories.registry.acquireNamespaceResourceClaims({
			namespaceId: row.id,
			ownerAppId: null,
			ownerEnv: null,
			resourceKeys: namespaceResourceClaims(capabilities, toProviderNamespace(row)),
		})
	} catch (cause) {
		if (cause instanceof NamespaceResourceClaimConflictError) fail(409, cause.message)
		throw cause
	}
	// Republish BEFORE the requeue below, which takes the namespace out of `ready` — this is the operator's
	// repair verb for a manifest a registry change could not reach. A republish that fails must NOT skip the
	// queueing that follows, or the one verb an operator has stops working exactly when the proxy is down.
	let republishFailed = false
	if (row.state === 'ready') {
		try {
			await syncChangedNamespaceProxies(c.namespaceProxyChanged, [row.id])
		} catch {
			// `syncChangedNamespaceProxies` already logged the redacted cause.
			republishFailed = true
		}
	}
	// The namespace goes back to `pending`, state only: rewriting `provider_target_json` would roll back a
	// checkpoint a running job just wrote. That job keeps `pending` (only a claim moves it), so the queued
	// reconcile runs after it with fresh members; it also re-arms a namespace whose job was abandoned.
	const queued = await c.repositories.registry.requeueDeploymentNamespace(row.id)
	const current = queued ?? await c.repositories.registry.getDeploymentNamespace(row.id)
	if (current === null) fail(404, 'deployment namespace not found')
	// An update marked the row after the read above: the requeue recorded the request for that update to replay.
	if (isUnconfirmedNamespaceUpdate(current)) {
		fail(409, `${unconfirmedUpdateRefusal(row.id)}; the reconcile is recorded and runs once the update completes`)
	}
	await enqueueNamespaceJob(c, current, 'reconcile')
	await auditMutation(c, 'namespace.reconcile', current)
	if (republishFailed) {
		fail(502, `deployment namespace ${row.id}: the provider reconcile is queued, but the proxy manifest did not publish — retry the republish`)
	}
	return toNamespaceDetail(c, current)
}

const RETRY_UPDATE_ADVICE = 'retry namespaces.update with the planned target in unconfirmedTarget'

/** Why a marked namespace refuses a deploy, a republish, a reconcile or a removal, and the one way out. */
/**
 * Why a namespace takes no deploy or republish now, with its last recorded failure: a refusal that only said "not ready"
 * left the operator to find the cause. A settling one retries on its own; a failed one needs the operator's reconcile.
 */
export function namespaceNotReady(row: DeploymentNamespaceRow): string {
	const { lastError, lastErrorCode } = decodeNamespaceError(row.last_error)
	const cause = lastError === null ? '' : ` — last error: ${lastErrorCode === null ? '' : `${lastErrorCode}: `}${lastError}`
	const next = row.state === 'failed'
		? `repair it with \`fabrika control namespaces reconcile --namespace=${row.id}\``
		: 'it settles on its own; deploy again once it is ready'
	return `deployment namespace "${row.id}" is not ready (${row.state}${cause}); ${next}`
}

export function unconfirmedUpdateRefusal(namespaceId: string): string {
	return `deployment namespace ${namespaceId} has an unconfirmed update — ${RETRY_UPDATE_ADVICE}`
}

function refuseUnconfirmedUpdate(row: DeploymentNamespaceRow): void {
	if (isUnconfirmedNamespaceUpdate(row)) fail(409, unconfirmedUpdateRefusal(row.id))
}

/** A ready namespace, or one an earlier update left unconfirmed, which only a retried update clears. */
function isUpdatable(row: DeploymentNamespaceRow): boolean {
	return row.state === 'ready' || isUnconfirmedNamespaceUpdate(row)
}

/**
 * The plan field of a proxy source re-pin (ADR-0045): an explicit operator action, never reconciliation's. It moves only
 * the stored target, so it is also how a namespace FAILED by its old pin gets out — the reconcile it queues rebuilds the
 * proxy from the new one.
 */
const PROXY_SOURCE_CHANGE = 'proxySource'

const isRepin = (plan: ProviderNamespaceUpdatePlan): boolean => plan.change?.field === PROXY_SOURCE_CHANGE

function mayUpdate(row: DeploymentNamespaceRow, plan: ProviderNamespaceUpdatePlan): boolean {
	return isUpdatable(row) || (row.state === 'failed' && isRepin(plan))
}

/** The row moved after the update marked it; what the live service holds is unknown to this request. */
function rowMovedUnderUpdate(id: string): never {
	console.error(`namespace update for ${id}: the row changed under the update's lease`)
	fail(409, `deployment namespace ${id} changed while its update was running — read it, then ${RETRY_UPDATE_ADVICE}`)
}

/**
 * Removal keeps the provider's project and database (ADR-0034), and creating the same id again adopts
 * them by their ownership marker, so a fixed field changes only under a new id.
 */
const IMMUTABLE_CHANGE_PATH = 'namespaces.remove keeps the provider project and its database, and namespaces.create under the same id '
	+ 'reuses them, so the supported path is a new namespace: namespaces.create under a new id with the new target, move each '
	+ 'application environment and its data to it, then namespaces.remove this one'

function planNamespaceUpdate(
	c: Pick<NamespaceUseCaseContext, 'provider'>,
	updates: ProviderNamespaceUpdates,
	current: ProviderDeploymentNamespace,
	input: UpdateDeploymentNamespaceRequest,
): ProviderNamespaceUpdatePlan {
	let plan: ProviderNamespaceUpdatePlan
	try {
		plan = updates.plan(current, input.target)
	} catch (cause) {
		const typed = asProviderNamespaceError(cause)
		if (typed?.code === PROVIDER_NAMESPACE_IMMUTABLE) {
			const reason = redactNamespaceErrorText(typed.message) || 'the requested change cannot be applied in place'
			fail(409, `${reason}. ${IMMUTABLE_CHANGE_PATH}`)
		}
		fail(400, cause instanceof Error ? redactNamespaceErrorText(cause.message) : 'invalid namespace target')
	}
	if (!sameCoordinates(plan.namespace, current, c.provider.id)) fail(400, 'provider returned a namespace for different coordinates')
	return plan
}

/**
 * Move a settled namespace to a new target in place (backlog 79), synchronously: the provider accepts only
 * what it can change in place, and that is one platform call plus its read-back, not a provisioning run.
 *
 * Under the namespace lease the row is first MARKED as an unconfirmed update, so a crash, an abort or an
 * ambiguous provider answer leaves a namespace that says "retry this" rather than a stored target that
 * silently disagrees with the live service. Success stores the new target and `ready` in one guarded
 * write; a definite failure restores the row as it was.
 */
export async function updateNamespaceUseCase(
	c: NamespaceUseCaseContext,
	id: string,
	input: UpdateDeploymentNamespaceRequest,
	approved?: ApprovedNamespaceUpdate,
): Promise<DeploymentNamespaceDetailDto> {
	const { row, capabilities, updates, plan } = await plannedNamespaceUpdate(c, id, input)
	if (
		approved !== undefined
		&& (row.created_at !== approved.createdAt || isUnconfirmedNamespaceUpdate(row) || JSON.stringify(plan.change) !== JSON.stringify(approved.change))
	) {
		fail(409, `deployment namespace ${id} changed after the request was approved; ask again`)
	}
	if (plan.change === null && row.state === 'ready') return toNamespaceDetail(c, row)

	const lease = await acquireLease(c.repositories.registry.namespaceLocks(), namespaceLeaseKey(row.id))
	if (lease === null) fail(409, `deployment namespace ${row.id} is being changed by another operation; retry when it finishes`)
	try {
		return await updateUnderLease(c, capabilities, updates, lease, row, plan, approved)
	} catch (cause) {
		if (isLeaseLoss(cause)) fail(409, `deployment namespace ${row.id} lost its lease during the update — read it, then ${RETRY_UPDATE_ADVICE}`)
		throw cause
	} finally {
		await lease.release()
	}
}

/** The namespace and the one change a person saw when they approved a request: nothing else is applied. */
export interface ApprovedNamespaceUpdate {
	readonly createdAt: number
	readonly change: ProviderNamespaceChange
	/** The applications in it, by id. */
	readonly members: readonly string[]
}

/** The applications whose environments a namespace holds, by id. */
export async function namespaceAppIds(registry: ControlRepositories['registry'], namespaceId: string): Promise<string[]> {
	return [...new Set((await registry.listAppEnvsByNamespace(namespaceId)).map((member) => member.app_id))].sort()
}

/** What an update would change now, or its refusal; it writes nothing. */
export async function plannedNamespaceUpdate(
	c: Pick<NamespaceUseCaseContext, 'repositories' | 'provider'>,
	id: string,
	input: UpdateDeploymentNamespaceRequest,
): Promise<{
	readonly row: DeploymentNamespaceRow
	readonly capabilities: ProviderNamespaceCapabilities
	readonly updates: ProviderNamespaceUpdates
	readonly plan: ProviderNamespaceUpdatePlan
}> {
	const row = await c.repositories.registry.getDeploymentNamespace(id)
	if (row === null) fail(404, 'deployment namespace not found')
	if (row.provider !== c.provider.id) fail(409, `deployment namespace belongs to provider ${row.provider}`)
	const capabilities = c.provider.namespaces
	if (capabilities === undefined) fail(409, `provider ${c.provider.id} does not support deployment namespaces`)
	const updates = capabilities.updates
	if (updates === undefined) fail(409, `provider ${c.provider.id} does not support namespace updates`)
	const refusal = `deployment namespace is ${row.state}; only a ready namespace, or one whose last update is unconfirmed, can be updated`
		+ ' — a failed one can re-pin its proxy source'
	if (!isUpdatable(row) && row.state !== 'failed') fail(409, refusal)
	const plan = planNamespaceUpdate(c, updates, toProviderNamespace(row), input)
	if (!mayUpdate(row, plan)) fail(409, refusal)
	return { row, capabilities, updates, plan }
}

async function updateUnderLease(
	c: NamespaceUseCaseContext,
	capabilities: ProviderNamespaceCapabilities,
	updates: ProviderNamespaceUpdates,
	lease: Lease,
	read: DeploymentNamespaceRow,
	plan: ProviderNamespaceUpdatePlan,
	approved: ApprovedNamespaceUpdate | undefined,
): Promise<DeploymentNamespaceDetailDto> {
	const registry = c.repositories.registry
	// Re-read UNDER the lease: the plan was made from a read that raced whoever held it.
	const before = await registry.getDeploymentNamespace(read.id)
	lease.assertHeld()
	if (
		before === null || before.created_at !== read.created_at || !mayUpdate(before, plan) || before.provider_target_json !== read.provider_target_json
	) {
		fail(409, `deployment namespace ${read.id} changed while it was being updated; read it and retry`)
	}
	if (
		approved !== undefined
		&& (isUnconfirmedNamespaceUpdate(before) || JSON.stringify(await namespaceAppIds(registry, before.id)) !== JSON.stringify(approved.members))
	) {
		fail(409, `deployment namespace ${read.id} changed after the request was approved; ask again`)
	}
	const transition = (
		from: DeploymentNamespaceRow,
		to: { state: DeploymentNamespaceState; providerTargetJson: string; lastError: string | null; updateTargetJson: string | null },
		resourceKeys: readonly string[] = [],
	): Promise<DeploymentNamespaceRow | null> =>
		registry.transitionDeploymentNamespace({
			id: before.id,
			createdAt: before.created_at,
			fence: lease.fence(),
			from: { state: from.state, lastError: from.last_error },
			to,
			resourceKeys,
		})
	const plannedTargetJson = JSON.stringify(plan.namespace.target)
	// The planned target goes down WITH the mark, so a client that never saw this request can still finish it.
	const claimed = await transition(before, {
		state: 'failed',
		providerTargetJson: before.provider_target_json,
		lastError: encodeNamespaceError(PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED, `an update started and is not confirmed — ${RETRY_UPDATE_ADVICE}`),
		updateTargetJson: plannedTargetJson,
	})
	if (claimed === null) fail(409, `deployment namespace ${before.id} changed while it was being updated; read it and retry`)

	const current = toProviderNamespace(before)
	let updated: ProviderDeploymentNamespace
	try {
		updated = await updates.apply({
			namespace: current,
			next: plan.namespace,
			...(before.update_target_json === null
				? {}
				: {
					unconfirmed: { ...current, target: parseStoredEnvelope(before.update_target_json, `unconfirmed update target for namespace ${before.id}`) },
				}),
			signal: AbortSignal.any([lease.signal, c.signal]),
		})
	} catch (cause) {
		const failure = namespaceFailure(cause, 'update')
		console.error(`namespace update failed for ${before.id}: ${failure.code}: ${failure.log}`)
		if (asProviderNamespaceError(cause)?.code === PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED) {
			// Advice first, so the cap on the stored message can never cut it off.
			const message = redactNamespaceErrorText(`${RETRY_UPDATE_ADVICE}: ${failure.message}`)
			const marked = await transition(claimed, {
				state: 'failed',
				providerTargetJson: claimed.provider_target_json,
				lastError: encodeNamespaceError(failure.code, message),
				updateTargetJson: plannedTargetJson,
			})
			if (marked === null) rowMovedUnderUpdate(before.id)
			fail(502, `deployment namespace ${before.id}: ${message}`)
		}
		const restored = await transition(claimed, {
			state: before.state,
			providerTargetJson: before.provider_target_json,
			lastError: before.last_error,
			updateTargetJson: before.update_target_json,
		})
		if (restored === null) rowMovedUnderUpdate(before.id)
		await replayRequestedRepair(c, restored)
		fail(502, `deployment namespace ${before.id} update failed: ${failure.code}: ${failure.message}`)
	}
	// The live change is made; a result for other coordinates leaves the mark in place.
	if (!sameCoordinates(updated, current, c.provider.id)) fail(502, `provider returned a namespace for different coordinates — ${RETRY_UPDATE_ADVICE}`)
	// A re-pin is stored, not built: `pending` queues the reconcile that rebuilds the proxy from the new pin.
	let stored: DeploymentNamespaceRow | null
	try {
		stored = await transition(claimed, {
			state: isRepin(plan) ? 'pending' : 'ready',
			providerTargetJson: JSON.stringify(updated.target),
			lastError: null,
			updateTargetJson: null,
		}, namespaceResourceClaims(capabilities, updated))
	} catch (cause) {
		if (!(cause instanceof NamespaceResourceClaimConflictError)) throw cause
		// The mark stays: the live change is made, and only a retry after the key is freed records it.
		fail(409, `${namespaceResourceClaimConflict(cause).message} — ${RETRY_UPDATE_ADVICE} once the resource is free`)
	}
	if (stored === null) rowMovedUnderUpdate(before.id)
	await replayRequestedRepair(c, stored)
	await auditMutation(c, 'namespace.update', stored, plan.change === null ? {} : { ...plan.change })
	return toNamespaceDetail(c, stored)
}

/** A clearing write that found a repair requested under the mark left the row `pending`; queue that repair. */
async function replayRequestedRepair(c: NamespaceUseCaseContext, row: DeploymentNamespaceRow): Promise<void> {
	if (row.state === 'pending') await enqueueNamespaceJob(c, row, 'reconcile')
}

/**
 * Free a namespace id (backlog 73). The narrow case only: no app environment may be registered here, and
 * a namespace a worker is settling is left to finish. It removes the ROW and releases its reservations —
 * it deletes NO provider resource, because fabrika holds `OWNER` on the projects it creates (ADR-0034)
 * and deleting one is a destructive act on live state. The removed row is returned whole so the operator
 * can see the provider target and presentation naming what is now unowned.
 */
export async function removeNamespaceUseCase(c: NamespaceUseCaseContext, id: string): Promise<RemoveDeploymentNamespaceResponse> {
	const row = await c.repositories.registry.getDeploymentNamespace(id)
	if (row === null) fail(404, 'deployment namespace not found')
	if (row.provider !== c.provider.id) fail(409, `deployment namespace belongs to provider ${row.provider}`)
	await refuseNamespaceRemoval(c, row)
	// Answer from the row the DELETE returned, not from the read above: the statement is the moment the
	// namespace ceased to exist, and its `RETURNING *` is the only description of it that is certainly true.
	const deleted = await c.repositories.registry.deleteDeploymentNamespaceWithResourceClaims(id)
	if (deleted === null) {
		// The same guard is in the statement, so a namespace claimed between the check above and the write
		// keeps its claims. Re-read to answer with the reason rather than with a bare conflict.
		await refuseNamespaceRemoval(c, await c.repositories.registry.getDeploymentNamespace(id))
		fail(409, 'deployment namespace changed while it was being removed')
	}
	const removed = toRemovedDetail(c, deleted)
	// The provider target is credential-free by contract (ADR-0014) and it is what names the resources this
	// removal stopped tracking — an audit row without it cannot answer "what did we orphan, and where".
	await auditMutation(c, 'namespace.remove', deleted, { target: removed.target })
	return { removed }
}

/**
 * Release one app environment's resource claims in a namespace, only when the provider confirms every claimed resource
 * gone: a freed name over a live service would let the next application adopt it with its old secrets. The operator
 * deletes the resources first; fabrika deletes none (ADR-0034).
 */
export async function releaseNamespaceClaimsUseCase(
	c: NamespaceUseCaseContext,
	input: { readonly namespaceId: string; readonly appId: string; readonly env: string },
): Promise<ReleaseNamespaceClaimsResponse> {
	const row = await c.repositories.registry.getDeploymentNamespace(input.namespaceId)
	if (row === null) fail(404, 'deployment namespace not found')
	if (row.provider !== c.provider.id) fail(409, `deployment namespace belongs to provider ${row.provider}`)
	const owner = `app env ${input.appId}/${input.env}`
	const released = await releaseGoneResourceClaims(c, owner, [{ appId: input.appId, env: input.env }], {
		namespaceId: row.id,
		write: async (fence) => {
			if (fence.claims.length === 0) fail(404, `${owner} holds no resource claim in deployment namespace ${row.id}`)
			const rows = await c.repositories.registry.releaseNamespaceResourceClaimsFenced(fence)
			return rows.length === 0 ? null : rows
		},
	})
	if (released === null) fail(409, `${owner} changed while its claims were released; nothing was released, retry`)
	return {
		released: released.released.flatMap((entry) => entry.released),
		...committedAuditWarning('The release', released.auditFailures),
	}
}

/** An app environment whose run lease a claim release takes. */
export interface ResourceClaimOwner {
	readonly appId: string
	readonly env: string
}

/** The keys one owner held in one namespace: each confirmed gone at the provider, then released. */
export interface ReleasedResourceClaims extends ResourceClaimOwner {
	readonly namespaceId: string
	readonly released: readonly string[]
}

/** What one claim release committed, and the log references of its audit entries that failed. */
export interface CommittedClaimRelease {
	readonly released: readonly ReleasedResourceClaims[]
	readonly auditFailures: readonly string[]
}

interface ClaimReleaseOptions {
	/** Only the claims in this namespace. */
	readonly namespaceId?: string
	/** The delete that released them, recorded on the audit row. */
	readonly via?: 'app.env.delete' | 'app.delete'
	/** The one write that releases the fence's claims (a delete included): the rows it released, or null when it did not apply. */
	readonly write: (fence: ClaimReleaseFence) => Promise<readonly NamespaceResourceClaimRow[] | null>
	/**
	 * The run leases of `leased`, already held by the caller (a delete that asked the provider to remove the environments
	 * first, `removeFromProvider`): used instead of taking them, and left to the caller to release.
	 */
	readonly runLeases?: readonly Lease[]
}

/** A run that has not ended may still create what the environment's claims name, so none is released meanwhile. */
export async function assertNoRunInFlight(c: Pick<NamespaceUseCaseContext, 'repositories'>, { appId, env }: ResourceClaimOwner): Promise<void> {
	const inFlight = await c.repositories.runs.listRuns({ appId, env, statuses: ['pending', 'running', 'awaiting_approval'], limit: 1 })
	if (inFlight.length > 0) {
		fail(409, `app env ${appId}/${env} has a run that is pending, running or waiting for approval; let it end or refuse it before releasing its claims`)
	}
}

/**
 * Under the run leases of `leased` (no run in flight) and then their namespaces' leases, ask the provider whether each
 * claim those environments hold still exists, and hand `write` the fence of the ones confirmed gone: all of them, or a
 * 409 naming what still exists. Audits what `write` released, each entry attempted on its own; null when `write` did not
 * apply.
 */
export async function releaseGoneResourceClaims(
	c: Pick<NamespaceUseCaseContext, 'repositories' | 'provider' | 'signal' | 'auth'>,
	subject: string,
	leased: readonly ResourceClaimOwner[],
	options: ClaimReleaseOptions,
): Promise<CommittedClaimRelease | null> {
	const check = c.provider.namespaces?.claimedResources
	if (check === undefined) fail(409, `provider ${c.provider.id} cannot confirm that a claimed resource is gone, so it releases no claim`)
	const registry = c.repositories.registry
	const named = leased.map((owner) => `app env ${owner.appId}/${owner.env}`)
	// A run inside its provider deploy has released the namespace lease and may still create the services the claims
	// name, so the environments' run leases come first (lock order app/env → namespace), and no run may be in flight.
	const keys = leased.map((owner) => runLeaseKey(owner.appId, owner.env))
	const given = options.runLeases
	if (given !== undefined && (given.length !== new Set(keys).size || !given.every((lease) => keys.includes(lease.key)))) {
		throw new Error('the run leases handed to a claim release are not those of its environments')
	}
	const runLeases = given ?? await acquireEachLease(registry.namespaceLocks(), keys)
	if (runLeases === null) fail(409, `another operation holds ${oneOf(named)}; retry when it finishes`)
	try {
		for (const owner of leased) {
			await assertNoRunInFlight(c, owner)
		}
		const namespaceIds = new Set<string>()
		for (const owner of leased) {
			for (const claim of await registry.listNamespaceResourceClaimsForApp(owner.appId, owner.env)) {
				if (options.namespaceId === undefined || claim.namespace_id === options.namespaceId) namespaceIds.add(claim.namespace_id)
			}
		}
		return await releaseUnderNamespaceLeases(c, check, subject, leased, [...namespaceIds].sort(), runLeases, options)
	} catch (cause) {
		if (isLeaseLoss(cause)) fail(409, `${subject} lost a lease while its claims were checked; nothing was released, retry`)
		throw cause
	} finally {
		if (given === undefined) await Promise.all(runLeases.map((lease) => lease.release()))
	}
}

async function releaseUnderNamespaceLeases(
	c: Pick<NamespaceUseCaseContext, 'repositories' | 'provider' | 'signal' | 'auth'>,
	check: NonNullable<ProviderNamespaceCapabilities['claimedResources']>,
	subject: string,
	leased: readonly ResourceClaimOwner[],
	namespaceIds: readonly string[],
	runLeases: readonly Lease[],
	options: ClaimReleaseOptions,
): Promise<CommittedClaimRelease | null> {
	const registry = c.repositories.registry
	const namespaceLeases = await acquireEachLease(registry.namespaceLocks(), namespaceIds.map(namespaceLeaseKey))
	if (namespaceLeases === null) {
		fail(409, `${oneOf(namespaceIds.map((id) => `deployment namespace ${id}`))} is being changed by another operation; retry when it finishes`)
	}
	try {
		const leases = [...runLeases, ...namespaceLeases]
		// A lease lost during the read-back stops it: what it read may no longer hold once another holder runs.
		const signal = AbortSignal.any([c.signal, ...leases.map((lease) => lease.signal)])
		const owned = (claim: NamespaceResourceClaimRow) => leased.some((owner) => claim.owner_app_id === owner.appId && claim.owner_env === owner.env)
		const rows = new Map<string, DeploymentNamespaceRow>()
		const sets: ReleasedClaimSet[] = []
		const live: string[] = []
		let liveCount = 0
		for (const namespaceId of namespaceIds) {
			const row = await registry.getDeploymentNamespace(namespaceId)
			if (row === null) continue
			const claims = (await registry.listNamespaceResourceClaims(row.id)).filter(owned)
			if (claims.length === 0) continue
			if (row.provider !== c.provider.id) fail(409, `deployment namespace ${row.id} belongs to provider ${row.provider}`)
			const keys = claims.map((claim) => claim.resource_key)
			let observed: readonly ProviderClaimedResource[]
			try {
				observed = await check({ namespace: toProviderNamespace(row), resourceKeys: keys, signal })
			} catch (cause) {
				for (const lease of leases) lease.assertHeld()
				fail(502, `provider ${c.provider.id} could not confirm that the claimed resources are gone: ${namespaceFailure(cause, 'claim check').message}`)
			}
			const gone = new Set(observed.filter((resource) => !resource.exists).map((resource) => resource.resourceKey))
			const remaining = keys.filter((key) => !gone.has(key))
			if (remaining.length > 0) live.push(`${remaining.join(', ')} in deployment namespace ${row.id}`)
			liveCount += remaining.length
			rows.set(row.id, row)
			for (const owner of leased) {
				const ownerKeys = claims.filter((claim) => claim.owner_app_id === owner.appId && claim.owner_env === owner.env).map((claim) => claim.resource_key)
				if (ownerKeys.length > 0) sets.push({ namespaceId: row.id, ownerAppId: owner.appId, ownerEnv: owner.env, resourceKeys: ownerKeys })
			}
		}
		if (live.length > 0) {
			fail(409, `${subject} still has ${live.join(', ')}; delete ${liveCount === 1 ? 'it' : 'them'} at the provider first, fabrika deletes none`)
		}
		const fence = (): ClaimReleaseFence => {
			for (const lease of leases) lease.assertHeld()
			const held = (lease: Lease) => ({ key: lease.key, holder: lease.fence().holder })
			return { runLeases: runLeases.map(held), namespaceLeases: namespaceLeases.map(held), nowMs: Date.now(), claims: sets }
		}
		const written = await options.write(fence())
		if (written === null) return null
		return await auditReleased(c, rows, written, options.via)
	} finally {
		await Promise.all(namespaceLeases.map((lease) => lease.release()))
	}
}

/** One audit row per namespace and owner of what a write released, as it committed; a failed one stops no other. */
async function auditReleased(
	c: Pick<NamespaceUseCaseContext, 'auth'>,
	namespaces: ReadonlyMap<string, DeploymentNamespaceRow>,
	written: readonly NamespaceResourceClaimRow[],
	via: 'app.env.delete' | 'app.delete' | undefined,
): Promise<CommittedClaimRelease> {
	const grouped = new Map<string, { namespaceId: string; appId: string; env: string; released: string[] }>()
	for (const claim of written) {
		if (claim.owner_app_id === null || claim.owner_env === null) continue
		const key = `${claim.namespace_id}\n${claim.owner_app_id}\n${claim.owner_env}`
		const entry = grouped.get(key) ?? { namespaceId: claim.namespace_id, appId: claim.owner_app_id, env: claim.owner_env, released: [] }
		entry.released.push(claim.resource_key)
		grouped.set(key, entry)
	}
	const released = [...grouped.values()].map((entry) => ({ ...entry, released: entry.released.sort() }))
	const auditFailures: string[] = []
	for (const entry of released) {
		const row = namespaces.get(entry.namespaceId)
		if (row === undefined) continue
		const failed = await auditCommitted('namespace.claims.release', () =>
			auditMutation(c, 'namespace.claims.release', row, {
				appId: entry.appId,
				env: entry.env,
				released: entry.released,
				...(via === undefined ? {} : { via }),
			}))
		if (failed !== null) auditFailures.push(failed)
	}
	return { released, auditFailures }
}

/** `a`, or `one of a, b`: what a refusal names when any one of several held it. */
function oneOf(names: readonly string[]): string {
	return names.length === 1 ? (names[0] ?? '') : `one of ${names.join(', ')}`
}

async function refuseNamespaceRemoval(c: NamespaceUseCaseContext, row: DeploymentNamespaceRow | null): Promise<void> {
	if (row === null) fail(404, 'deployment namespace not found')
	if (row.state === 'provisioning') fail(409, 'deployment namespace provisioning is in progress')
	if (isUnconfirmedNamespaceUpdate(row)) {
		fail(409, `${unconfirmedUpdateRefusal(row.id)} before removing it`)
	}
	const environments = await c.repositories.registry.listAppEnvsByNamespace(row.id)
	if (environments.length > 0) {
		const apps = [...new Set(environments.map((environment) => environment.app_id))].sort()
		fail(409, `deployment namespace is registered to ${apps.join(', ')}`)
	}
}

/** A namespace that failed early may hold a target its provider cannot present; that must not block removal. */
function toRemovedDetail(c: NamespaceUseCaseContext, row: DeploymentNamespaceRow): DeploymentNamespaceDetailDto {
	try {
		return toNamespaceDetail(c, row)
	} catch {
		return { ...toNamespaceDto(row), presentation: null }
	}
}
