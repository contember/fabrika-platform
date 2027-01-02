import type { AppEnvironment, ApplicationObjects, AppSchema, ContractArtifact, ManagedEnvironment } from '@fabrika/auth-core'
import type { InstallationBrand } from '@fabrika/proxy-core/brand'
import type { JsonValue, ProviderEnvelope } from './json'

/** Events whose persistence and presentation belong to the control plane. */
export interface ProviderRunEvents {
	log(line: string): void
	/** Atomically persist the external operation id and, when supplied, its credential-free checkpoint. */
	externalId(id: string, state?: JsonValue): Promise<void>
	/** Replace the credential-free checkpoint while this run remains active. */
	checkpoint(state: JsonValue): Promise<void>
	/**
	 * A step boundary: Control checks its lease and reads the run's cancellation request. Rejects with a
	 * `ProviderInvocationAbort` after aborting the run's signal. A long step calls it at its own boundaries.
	 */
	boundary(): Promise<void>
}

/**
 * Complete platform-owned runtime state, parsed by Control (`parseManagedEnvironment`). A provider writes each entry as
 * a secret when it is a `credential`, removes one whose value is null, and removes the stale ones `staleManagedVariables` names.
 */
export type ProviderManagedEnvironment = ManagedEnvironment

/** Provider-neutral coordinates for obtaining one app revision. */
export interface ProviderSource {
	readonly repoUrl: string
	readonly ref: string
	readonly workerDir?: string
	readonly buildCommand?: string
	readonly configPath?: string
}

/** App data needed by a control provider. */
export interface ProviderApp {
	readonly id: string
	readonly source: ProviderSource
}

/** One provider-owned placement boundary shared by zero or more app environments. */
export interface ProviderDeploymentNamespace {
	readonly id: string
	readonly env: string
	readonly exclusiveAppId?: string
	readonly target: ProviderEnvelope
}

export { FRAMEWORK_RELEASE_PATTERN } from '@fabrika/auth-core'

/**
 * The access Control approved for one application environment (ADR-0050): the contract the proxy enforces and the
 * IAM vocabulary compiled from it. A provider publishes a contract application's endpoint table and reconciles its
 * IAM schema from this, never from the artifact or a runner's report.
 */
export interface ProviderApprovedAccess {
	/** The contract in this platform release's model, upcast from the application's own release's artifact (ADR-0062). */
	readonly contract: ContractArtifact
	/**
	 * The digest the application's own framework release computes for its contract, which it compares with
	 * `FABRIKA_CONTRACT_DIGEST` at startup. It is `contractDigest(contract)` only when the application is on this
	 * release's artifact format, so a provider never derives it from `contract`.
	 */
	readonly contractDigest: string
	readonly schema: AppSchema
	/**
	 * The `@fabrika/check` release whose reader read the application (`FRAMEWORK_RELEASE_PATTERN`): the newest patch of
	 * the framework minor it pins (ADR-0062). Its build checks with that release.
	 */
	readonly checker: string
	/**
	 * The `@fabrika/app` release the application's `bun.lock` pins (`FRAMEWORK_RELEASE_PATTERN`), which a release gate
	 * reads: `checker` is this platform's patch of that minor, newer than a prerelease pin. Absent in an access Control
	 * approved before it recorded the pin.
	 */
	readonly framework?: string
	/**
	 * The approved snapshot's storage: `postgres` when the application keeps its data in Postgres instead of its
	 * provider's default. Absent otherwise.
	 */
	readonly storage?: 'postgres'
	/**
	 * With `postgres`: the name of the application secret that holds the provisioning URL (`database.provisioningSecret`),
	 * read statically from the config Control approved. The deploy reads the URL from that secret only, so no variable of
	 * that name may exist, and the build never receives one. Absent otherwise.
	 */
	readonly provisioningSecret?: string
}

/**
 * `dev`: the environment follows a workspace through a platform-owned launcher, which its provider starts instead of the
 * serving entry (ADR-0043). The kind is Control's registry, never the application's.
 */
export type ProviderEnvironmentKind = 'standard' | 'dev'

/** Persisted deploy data for one app environment. */
export interface ProviderEnvironment {
	readonly appId: string
	readonly env: string
	/** Absent means `standard`. */
	readonly kind?: ProviderEnvironmentKind
	readonly domain?: string
	/** Canonical externally reachable HTTP(S) origin; independent of provider domain routing. */
	readonly publicOrigin?: string
	/**
	 * The exact origins whose pages may call the environment's cross-origin endpoints, as the operator listed them in
	 * Control's registry (ADR-0022 "Cross-origin endpoints"). Absent when it lists none. A provider writes them into the
	 * application's proxy manifest entry as `crossOrigins`.
	 */
	readonly crossOrigins?: readonly string[]
	/**
	 * The clients the environment serves the tools of its approved contract to at `/mcp`, as the installation's
	 * administrator set it (ADR-0109): `cli`, a person's agent signed in on the command line. Absent, it serves none.
	 */
	readonly mcp?: 'cli'
	/**
	 * The origin of the environment's active Operations ingest DSN, never the DSN: a contract application's proxy admits
	 * it in `connect-src`. Control sets it on a deploy; absent while the environment has no active ingest.
	 */
	readonly operationsOrigin?: string
	readonly namespace?: ProviderDeploymentNamespace
	readonly target: ProviderEnvelope
	readonly artifact: ProviderEnvelope
	/**
	 * The environment's approved contract, from Control's `approvedSnapshot`. Absent when nothing is approved: then a
	 * provider publishes no endpoint table and reconciles no IAM schema, whatever the artifact claims (ADR-0050).
	 * Control refuses a non-dry deploy without it.
	 */
	readonly access?: ProviderApprovedAccess
}

/** Raw registration data passed to provider-owned validation and normalization. */
export interface ProviderRegistrationInput {
	readonly app: ProviderApp
	readonly environment: ProviderEnvironment
}

/** A deployment of the provider in Control's registry, with the target it is stored with. */
export interface ProviderRegisteredDeployment {
	readonly appId: string
	readonly env: string
	readonly target: ProviderEnvelope
}

/** Canonical registration returned after provider-owned validation and normalization. */
export type ProviderRegistration = ProviderRegistrationInput

/** Provider-neutral input for resolving one requested source ref to an immutable Git object id. */
export interface ProviderSourceResolutionInput {
	readonly runId: string
	readonly app: ProviderApp
	readonly environment: ProviderEnvironment
	/** An immutable commit already recorded by the trigger, which resolution must verify exactly. */
	readonly expectedCommitSha?: string
	readonly sourceBinding?: ProviderSourceBinding
	readonly signal: AbortSignal
}

/** The build descriptor of a deploy's commit: its repository path and its text. */
export interface ProviderSourceDescriptorInput {
	readonly environment: ProviderEnvironment
	readonly path: string
	readonly contents: string
}

/** The exact source revision a provider resolved before starting deploy work. */
export interface ProviderSourceResolution {
	readonly commitSha: string
}

/**
 * Credential-free selector of the GitHub connection and installation that read a private source
 * (ADR-0029). Absent means a public source; an installation id alone never selects a credential.
 */
export interface ProviderSourceBinding {
	readonly connectionId: string
	readonly installationId: number
}

/** How private GitHub sources reach a provider (ADR-0029): one keyed connection's App and installation. */
export interface ProviderSourceCapabilities {
	readonly binding: 'connection'
	/**
	 * `refused`: the provider reads no repository anonymously, because its egress addresses share GitHub's anonymous rate
	 * limit with other tenants. Control then registers and deploys a repository only through its owner's connection.
	 * Absent means a repository without a connection is read anonymously.
	 */
	readonly anonymous?: 'refused'
}

/** One control-plane deploy invocation. */
export interface ProviderDeployInput {
	readonly runId: string
	readonly app: ProviderApp
	readonly environment: ProviderEnvironment
	readonly secrets: Readonly<Record<string, string>>
	readonly vars: Readonly<Record<string, string>>
	/** Platform-owned runtime configuration, separate from operator-managed application vars. */
	readonly managedEnvironment: ProviderManagedEnvironment
	/**
	 * The object that serves the environment's ordinary traffic and the objects its ops channel reaches, as Control records
	 * them (ADR-0070 §9). A provider whose application runs in no object ignores it; absent, the provider's defaults.
	 */
	readonly applicationObjects?: ApplicationObjects
	/**
	 * The location a relocation moved the environment's files bucket to, as Control records it (ADR-0070 §12): the deploy
	 * binds the bucket `filesRelocation.bucketName` names for it. Absent, the bucket the environment was created with. A
	 * provider without `filesRelocation` ignores it.
	 */
	readonly filesLocation?: string
	/**
	 * Set on a deploy of a restore or an import after which the application verifies a whole database read back in long
	 * requests (ADR-0070 §9). A provider that bounds a request's CPU time may raise the bound for this version alone.
	 */
	readonly verifiesDump?: true
	/**
	 * The jurisdiction the environment's objects were created in, as Control records it from `objectJurisdiction`
	 * (ADR-0113): the deploy keeps reaching them there. Absent, none.
	 */
	readonly objectJurisdiction?: string
	/**
	 * Set on a deploy of a move into a jurisdiction, or back out of one (ADR-0113 §5): the jurisdiction the replaced version
	 * keeps the environment's objects in, `none` outside any. Such a deploy alone may reach other objects than that version.
	 */
	readonly objectsMovedFrom?: string
	/**
	 * Present when the deploy brings migration files with a `dataLoss` statement of any kind, which may change stored data, and that the version running does not hold
	 * (ADR-0050): the provider backs up the application's database, and waits until the backup is stored, before any
	 * version that can run them starts. A backup that fails or does not finish fails the run with nothing deployed. Where
	 * the database is backed up continuously, the provider checks instead that it can be restored to the present moment.
	 * Control hands it only to a provider without `dataOperations`, whose migration phase backs up itself (ADR-0070 §8),
	 * and never to a dry run or a dev bootstrap.
	 */
	readonly backupBeforeMigrations?: { readonly migrations: readonly string[] }
	/**
	 * Present on the rollback deploy of a failed migration (ADR-0069 §3): what still runs the failed version is replaced as
	 * soon as the deploy succeeds, where the provider would otherwise let it finish first (a Durable Object's deferred code
	 * update). A provider whose deploy already replaces every instance ignores it. Present too on a files bucket
	 * relocation's own deploy (ADR-0070 §12), whose old version must stop binding the old bucket. Absent on every other
	 * deploy.
	 */
	readonly rollback?: true
	readonly dryRun: boolean
	readonly sourceBinding?: ProviderSourceBinding
	/**
	 * Present on a dev bootstrap: the provider deploys into this workspace's sandbox, which `devSandboxes.ensure` created
	 * before the run, and serves it at `origin`. Absent on every other deploy.
	 */
	readonly devSandbox?: {
		readonly workspaceId: string
		readonly sandboxId: string
		readonly origin: string
		/** See `ProviderDevSandboxInput.sandboxKey`. */
		readonly sandboxKey: string
	}
	/** Optional short-lived, run-scoped Operations artifact destination. */
	readonly artifactUpload?: {
		readonly url: string
		readonly bearer: string
		readonly appId: string
		readonly environment: string
		readonly serviceKey: string
		readonly release: string
		readonly runId: string
	}
	readonly signal: AbortSignal
	readonly events: ProviderRunEvents
}

/**
 * A terminal provider operation result. `succeeded` means the version is live: Control then writes the environment's
 * approved IAM schema itself (ADR-0011), so a provider never calls IAM for an application.
 */
export interface ProviderTerminalOutcome {
	readonly state: 'succeeded' | 'failed'
	readonly exitCode?: number
	/** Whether provider-local release artifacts reached Operations. */
	readonly artifactState?: 'complete' | 'incomplete' | 'not_applicable'
	/**
	 * A failed run that changed neither data nor any Worker or service: it stopped before its first migration or deploy.
	 * Absent means unknown, and Control then assumes the run may have changed something.
	 */
	readonly untouched?: boolean
	/**
	 * Only on a succeeded `rollback` deploy: the provider confirmed that nothing runs the failed version any more
	 * (Cloudflare: the deployment with the immediate code update was accepted). Absent means unconfirmed, and Control
	 * waits for the deferred update.
	 */
	readonly replacedRunning?: true
	/**
	 * The longest a running instance of the replaced version keeps answering after the deploy, in seconds (Cloudflare: the
	 * deferred Durable Object code update's `max_delay` the runner deployed with). Absent means the runner did not report
	 * it, and Control assumes `APPLICATION_CODE_UPDATE_DELAY_S`.
	 */
	readonly codeUpdateDelaySeconds?: number
}

/**
 * How long a running instance of an application's replaced version may keep answering after a deploy, in seconds: the
 * deferred Durable Object code update the Cloudflare provider pins for every application Worker, which is also
 * Cloudflare's default. Control waits this long, plus a margin, for a new version when a deploy reports no delay.
 * Invariant: a relocation's `confirm`, a resumed operation and `reconcile` assume this value; persist the reported delay before raising it.
 */
export const APPLICATION_CODE_UPDATE_DELAY_S = 300

/** Running means external settlement is unresolved, including an ambiguous submission response. */
export type ProviderDeployOutcome = ProviderTerminalOutcome | { readonly state: 'running' }

/** Settled does not imply rollback: when activation won before cancellation, `outcome` is `succeeded`. */
export type ProviderCancelOutcome = { readonly state: 'pending' } | { readonly state: 'settled'; readonly outcome?: 'succeeded' | 'failed' }

/** Losing invocation ownership must never be interpreted as permission to cancel external work. */
export class ProviderInvocationAbort extends Error {
	constructor(readonly kind: 'lease_lost' | 'cancel_requested') {
		super(kind === 'lease_lost' ? 'provider invocation lost its lease' : 'provider cancellation requested')
		this.name = 'ProviderInvocationAbort'
	}
}

export const isLeaseLoss = (reason: unknown): boolean => reason instanceof ProviderInvocationAbort && reason.kind === 'lease_lost'

/** A signal that aborts with `signal`'s reason only when the lease is lost, never on a cancel. */
export const followLeaseLoss = (signal: AbortSignal): AbortSignal => {
	const controller = new AbortController()
	const follow = (): void => {
		if (isLeaseLoss(signal.reason)) controller.abort(signal.reason)
	}
	if (signal.aborted) follow()
	else signal.addEventListener('abort', follow, { once: true })
	return controller.signal
}

/** Resolve after `ms`, or reject with the signal's reason once it aborts. */
export const abortableWait = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		signal.throwIfAborted()
		const abort = (): void => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', abort)
			resolve()
		}, ms)
		signal.addEventListener('abort', abort, { once: true })
	})

/** A platform-owned run that can be cancelled or reconciled. */
export interface ProviderRunReference {
	readonly runId: string
	readonly externalId: string
	readonly environment: ProviderEnvironment
	/** Credential-free provider-owned checkpoint recorded by the run's last owner. */
	readonly providerState?: JsonValue
	/** When the run started (`started_at`, else `created_at`), in epoch milliseconds; bounds how long a provider polls. */
	readonly startedAtMs?: number
}

export interface ProviderCancelInput extends ProviderRunReference {
	readonly signal: AbortSignal
}

export interface ProviderReconcileInput extends ProviderRunReference {
	readonly signal: AbortSignal
	/** See `ProviderDeployInput.rollback`: a successor settling the rollback deploy replaces the failed version too. */
	readonly rollback?: true
	/** Append a line to the run's log. */
	log?(line: string): Promise<void>
}

/** The latest state reported while reconciling a platform-owned run. */
export interface ProviderReconcileOutcome {
	readonly state: 'running' | 'succeeded' | 'failed'
	readonly exitCode?: number
	/** See `ProviderTerminalOutcome.artifactState`. */
	readonly artifactState?: 'complete' | 'incomplete' | 'not_applicable'
	/** The settled run was a preview: core projects it as a dry run. */
	readonly dryRun?: boolean
	/** See `ProviderTerminalOutcome.untouched`. */
	readonly untouched?: boolean
}

/** Write one secret value to provider-managed storage. */
export interface ProviderSecretPutInput {
	readonly environment: ProviderEnvironment
	readonly name: string
	readonly value: string
}

/** Remove one secret value from provider-managed storage. */
export interface ProviderSecretDeleteInput {
	readonly environment: ProviderEnvironment
	readonly name: string
}

/** Opaque reference persisted by core instead of the provider-managed secret value. */
export interface ProviderSecretPutResult {
	readonly valueRef: string
}

/** Optional edit-time secret storage owned by a provider. */
export interface ProviderManagedSecrets {
	put(input: ProviderSecretPutInput): Promise<ProviderSecretPutResult>
	delete(input: ProviderSecretDeleteInput): Promise<void>
	/**
	 * The provider's own version of the value it holds under the name, which moves on every write of it; null when it holds
	 * none. Never the value or a digest of it. Absent, an approval request of a provider-kept secret is refused, since an
	 * interrupted execution could not be told apart from one that landed (ADR-0083 §8).
	 */
	version?(input: ProviderSecretDeleteInput): Promise<string | null>
}

/** Managed credentials, by framework variable, for the version an environment runs. Carries keys: never log one. */
export interface ProviderManagedCredentialsInput {
	readonly environment: ProviderEnvironment
	readonly values: Readonly<Record<string, string>>
	readonly signal: AbortSignal
}

/**
 * Writes managed credentials to the version an environment runs, without a deploy: Control's maintenance pass hands it
 * a workload key it re-issued before the one the version holds expires. A write lands whole or throws, and repeating one
 * is harmless. The running version may take the values up later (on Cloudflare, once the object restarts on the new
 * version), so Control keeps the replaced key valid meanwhile.
 */
export interface ProviderManagedCredentials {
	write(input: ProviderManagedCredentialsInput): Promise<void>
}

/** The environment a suspension switch acts on, and the signal that bounds its calls. */
export interface ProviderSuspensionInput {
	readonly environment: ProviderEnvironment
	readonly signal: AbortSignal
}

/** What the provider confirmed of a switch it set: the version that serves every request now, with the switch as set. */
export interface ProviderSuspensionConfirmation {
	readonly version: string
}

/**
 * Takes an environment offline where neither a namespace proxy nor its object's maintenance can: a switch the
 * environment's own runtime reads (on Cloudflare, `FABRIKA_SUSPENDED` on the Worker of an environment on Postgres through
 * Hyperdrive, ADR-0065 §10). Control records the suspension, then sets the switch, and reports the environment offline
 * only on the provider's confirmation; a deploy of a suspended environment writes the switch again
 * (`FABRIKA_SUSPENDED` among the managed variables).
 */
export interface ProviderSuspension {
	/** Whether an environment at this approved access is taken offline by this switch rather than its object's maintenance. */
	covers(access: ProviderApprovedAccess): boolean
	/** Why this switch cannot take an environment it covers offline (its application's release), or null when it can. */
	refusal(access: ProviderApprovedAccess): string | null
	/**
	 * Sets the switch on the version the environment runs and confirms that a version holding it serves every new request
	 * and runs every job; throws, naming what it could not confirm, otherwise. Repeating it is harmless.
	 */
	set(input: ProviderSuspensionInput & { readonly suspended: boolean }): Promise<ProviderSuspensionConfirmation>
	/** Whether the version that serves the environment holds the switch: false when none exists; throws when the provider cannot tell. */
	read(input: ProviderSuspensionInput): Promise<boolean>
}

/** One way a service of an environment is reachable past the environment's proxy, in words an operator acts on. */
export interface ProviderExposureFinding {
	/** The service as the provider names it (a Zerops hostname). */
	readonly service: string
	readonly reason: string
}

/**
 * The read-back a deploy runs before it activates a version (ADR-0043), for an environment between deploys: something
 * outside a run (an operator, another token) may expose a service the last deploy verified. Mutation-free; empty when
 * nothing is exposed; a service the environment declares but the provider has not created yet is no finding. Control's
 * maintenance pass calls it under the environment's deploy lease and alerts the application's Operations on a change.
 */
export interface ProviderExposure {
	check(input: { readonly environment: ProviderEnvironment; readonly signal: AbortSignal }): Promise<readonly ProviderExposureFinding[]>
}

/**
 * A namespace lifecycle failure an operator can act on.
 *
 * `code` is a STABLE identifier — a platform error code, or one this provider defines for a lifecycle
 * invariant — so core can record and a console can render the CLASS of a failure instead of matching
 * prose. `message` is the provider's own summary; `detail` carries the upstream's words VERBATIM.
 * Neither is safe to persist as-is: core redacts both before they reach a row or a log, because only
 * core knows what a credential looks like in this installation.
 */
export class ProviderNamespaceError extends Error {
	constructor(message: string, readonly code: string, readonly retryable: boolean, readonly detail?: string) {
		super(message)
		this.name = 'ProviderNamespaceError'
	}
}

/**
 * A provider-managed secret write the provider refuses on the app's own terms — a value naming a
 * service the app does not own, say. `message` carries the secret's name and the offending host,
 * never the value, so core may hand it to the caller as a 4xx.
 */
export class ProviderSecretError extends Error {
	constructor(message: string, readonly code: string) {
		super(message)
		this.name = 'ProviderSecretError'
	}
}

/** Persist a canonical namespace target immediately after one external mutation succeeds. */
export interface ProviderNamespaceEvents {
	checkpoint(namespace: ProviderDeploymentNamespace): Promise<void>
	/** A step boundary: Control checks the namespace lease and, for a deploy, the run's cancellation request. */
	boundary(): Promise<void>
}

/** One app environment assigned to a namespace, as its proxy routes it. */
export interface ProviderNamespaceMember {
	readonly appId: string
	readonly env: string
	readonly domain?: string
	/** See `ProviderEnvironment.crossOrigins`: the namespace proxy's entry for this member lists them. */
	readonly crossOrigins?: readonly string[]
	/** See `ProviderEnvironment.mcp`: the namespace proxy's entry for this member serves the tools. */
	readonly mcp?: 'cli'
	readonly artifact: ProviderEnvelope
	/**
	 * The secret the namespace proxy authenticates itself to this application environment with (ADR-0022 rule 5).
	 * Control generates it once and keeps it in its vault; absent when Control has no vault.
	 */
	readonly proxySecret?: string
	/**
	 * The origin of this environment's active Operations ingest DSN, never the DSN itself: a contract application's
	 * proxy admits it in `connect-src`, as the framework does. Absent while the environment has no active ingest.
	 */
	readonly operationsOrigin?: string
	/** See `ProviderEnvironment.access`: the proxy table of a contract application comes only from here. */
	readonly access?: ProviderApprovedAccess
	/**
	 * Present for a dev member, which is routed ONLY through these entries (none while it has no sandbox), never through
	 * its own `domain` and `access`.
	 */
	readonly devSandboxes?: readonly ProviderNamespaceDevSandbox[]
	/**
	 * Control took the environment offline: the entry point answers 503 on every host it routes the member on, its
	 * sandboxes' included, and sends nothing to it. Absent while the environment serves.
	 */
	readonly suspended?: true
}

/** One workspace sandbox of a `dev` member, which the namespace proxy routes as its own entry. */
export interface ProviderNamespaceDevSandbox {
	readonly workspaceId: string
	/** The public host the proxy answers the workspace on (`<workspaceId>.<domain>`). */
	readonly host: string
	/** See `ProviderDevSandbox.upstreamHost`. */
	readonly upstreamHost: string
	/** See `ProviderNamespaceMember.proxySecret`: sealed per workspace. */
	readonly proxySecret?: string
	/** The access of the workspace's own published bootstrap run. */
	readonly access: ProviderApprovedAccess
}

/** What decides the hosts a namespace entry point routes one member on: `ProviderNamespaceMember` without its secrets. */
export interface ProviderNamespaceMemberRouting {
	readonly appId: string
	readonly env: string
	readonly domain?: string
	readonly artifact: ProviderEnvelope
	readonly access?: ProviderApprovedAccess
	readonly devSandboxes?: readonly Pick<ProviderNamespaceDevSandbox, 'workspaceId' | 'host'>[]
}

/** One idempotent namespace lifecycle invocation. */
export interface ProviderNamespaceMutationInput {
	readonly namespace: ProviderDeploymentNamespace
	/** Every app environment assigned to the namespace, read under its lease. */
	readonly members: readonly ProviderNamespaceMember[]
	/**
	 * The installation's client logo for the pages the namespace's proxy answers with (ADR-0066), read from IAM for this
	 * mutation; absent or null shows the fabrika mark. A provider passes it only to a proxy that can parse it.
	 */
	readonly brand?: InstallationBrand | null
	/**
	 * Present when a member is a `dev` environment: the namespace's sandbox host is provisioned with it as its API key, and
	 * see `ProviderDevSandboxInput.sandboxKey`. Absent, the provider provisions no sandbox host.
	 */
	readonly sandboxKey?: string
	readonly signal: AbortSignal
	readonly events: ProviderNamespaceEvents
}

/** `settled` is false while the rebuild is still in flight; core then hands it to a `reconcile` job. */
export interface ProviderNamespaceRepublishResult {
	readonly namespace: ProviderDeploymentNamespace
	readonly settled: boolean
}

/** Rebuild a ready namespace's entry point from its current members. */
export interface ProviderNamespaceRepublishInput extends ProviderNamespaceMutationInput {
	/** `started`: return once the rebuild is submitted. `active`: return once it is live. */
	readonly wait: 'started' | 'active'
}

/**
 * The `code` of a `ProviderNamespaceError` an update plan throws when the requested target changes
 * something the provider cannot move in place. Core answers it as a conflict that names the supported path.
 */
export const PROVIDER_NAMESPACE_IMMUTABLE = 'namespaceImmutable'

/**
 * The `code` of a `ProviderNamespaceError` an update apply throws when the live change MAY have been made
 * and is not confirmed. Any other failure means nothing changed. Applying the same plan again must converge.
 */
export const PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED = 'namespaceUpdateUnconfirmed'

/**
 * The `code` of a `ProviderNamespaceError` a `devSandboxes` call throws when the namespace's sandbox host has no room
 * to create or wake one more sandbox. Nothing changed; it succeeds once another sandbox is parked or removed.
 */
export const PROVIDER_DEV_CAPACITY = 'devCapacity'

/**
 * The `code` of a `ProviderNamespaceError` a `devSandboxes` call throws when the namespace has no sandbox host yet.
 * Nothing changed; it succeeds once a namespace mutation handed the sandbox host key has created the host.
 */
export const PROVIDER_DEV_HOST_PENDING = 'devHostPending'

/** What a registration's artifact creates at the provider, as names a person reads: never a value or a credential. */
export interface ProviderArtifactSummary {
	/** Each service the registration creates, by its name and the provider's type. */
	readonly services: readonly { readonly name: string; readonly type: string }[]
	/** The digest of the application contract the artifact was built from, when it was. */
	readonly contractDigest?: string
}

/** One provider-described change, safe to audit: names and values only, never a credential. */
export interface ProviderNamespaceChange {
	readonly field: string
	readonly from: string | null
	readonly to: string
}

/** The validated result of merging a requested target over the stored one. `change` is null for a no-op. */
export interface ProviderNamespaceUpdatePlan {
	readonly namespace: ProviderDeploymentNamespace
	readonly change: ProviderNamespaceChange | null
}

/** Apply one plan. `next` is the planned namespace, with the same coordinates as `namespace`. */
export interface ProviderNamespaceUpdateInput {
	readonly namespace: ProviderDeploymentNamespace
	readonly next: ProviderDeploymentNamespace
	/** The namespace an earlier, unconfirmed update planned; the live resources may already match it. */
	readonly unconfirmed?: ProviderDeploymentNamespace
	readonly signal: AbortSignal
}

/** In-place change of a settled namespace. */
export interface ProviderNamespaceUpdates {
	/**
	 * Merge `requested` — whose payload may name only what changes — over the stored `namespace` and
	 * validate the result. Pure. A change that cannot be made in place throws `PROVIDER_NAMESPACE_IMMUTABLE`.
	 */
	plan(namespace: ProviderDeploymentNamespace, requested: ProviderEnvelope): ProviderNamespaceUpdatePlan
	/** Move the live resources to `next` and return the target core stores. */
	apply(input: ProviderNamespaceUpdateInput): Promise<ProviderDeploymentNamespace>
}

/** One registration whose provider coordinates do not exist until namespace services are prepared. */
export interface ProviderRegistrationPreparationInput {
	readonly registration: ProviderRegistration
	readonly signal: AbortSignal
}

/** One provider-defined operator choice. Core does not interpret its id or description. */
export interface ProviderNamespacePreset {
	readonly id: string
	readonly label: string
	readonly description: string
	readonly requiresExclusiveApp: boolean
}

/** One provider-defined way a namespace is reached from outside. Core does not interpret its id. */
export interface ProviderNamespacePublicAccessChoice {
	readonly id: string
	readonly label: string
	readonly description: string
}

/** The ways of public access an operator chooses from for a new namespace, which cannot change later. */
export interface ProviderNamespacePublicAccess {
	/** `plan` takes the chosen id as `options.publicAccess`. */
	readonly choices: readonly ProviderNamespacePublicAccessChoice[]
	/** The choice the installation itself is reached by, the default for a new namespace; null when the provider cannot tell. */
	readonly installation: string | null
}

/** Provider-neutral coordinates plus opaque provider options for a namespace preview. */
export interface ProviderNamespacePlanInput {
	readonly id: string
	readonly env: string
	readonly preset: string
	readonly exclusiveAppId?: string
	readonly options?: JsonValue
}

/** One safe, human-readable provider fact. Values must never contain credentials. */
export interface ProviderNamespaceFact {
	readonly label: string
	readonly value: string
	/**
	 * Marks a fact that NAMES A LIVE PROVIDER RESOURCE, not a policy choice. Core deletes no provider
	 * resource, so removal has to tell the operator what it stopped tracking — and only the provider
	 * knows which of its facts is a real thing with an id. Absent means "not a resource"; a fact is
	 * marked only when its value identifies something that outlives the namespace row.
	 */
	readonly resource?: true
}

/**
 * One public host this namespace's own entry point answers on, with the listener port that publishes it.
 *
 * Only the provider knows how a host comes to exist — Zerops generates one per published HTTP port — and
 * core knows which of them an application environment already claims, so the provider names them and core
 * marks them. A namespace whose domains are bound out of band names none: the provider cannot see them.
 */
export interface ProviderNamespaceHost {
	readonly host: string
	readonly port: number
}

/** Provider-owned operator copy for a planned or persisted namespace. */
export interface ProviderNamespacePresentation {
	readonly preset: string
	readonly title: string
	readonly facts: readonly ProviderNamespaceFact[]
	readonly instructions: readonly string[]
	/** The hosts this namespace can serve, so an operator can name one as an environment's domain. */
	readonly hosts?: readonly ProviderNamespaceHost[]
}

/** A mutation-free preview that can be submitted unchanged to namespace creation. */
export interface ProviderNamespacePlan {
	readonly namespace: ProviderDeploymentNamespace
	readonly presentation: ProviderNamespacePresentation
}

/** How a provider takes over an existing resource as a namespace. */
export interface ProviderNamespaceAdoption {
	/** What the takeover does to what the resource holds already, in words for the person who approves it. */
	effect(input: ProviderNamespacePlanInput): string
	/** The plan of a namespace over `resource`, by the provider's own id of it, with the same pinned proxy source as `plan`. Pure. */
	plan(input: ProviderNamespacePlanInput, resource: string): ProviderNamespacePlan
	/** The id of the resource a stored namespace or environment target lives in; absent while it is not known. */
	resourceOf(target: ProviderEnvelope): string | undefined
}

/** Optional operator surface for providers that offer opinionated namespace presets. */
export interface ProviderNamespaceOperator {
	readonly presets: readonly ProviderNamespacePreset[]
	/** Absent means the provider offers no choice of public access. */
	readonly publicAccess?: ProviderNamespacePublicAccess
	plan(input: ProviderNamespacePlanInput): ProviderNamespacePlan
	/** Absent means the provider takes over nothing that exists. */
	readonly adoption?: ProviderNamespaceAdoption
	present(namespace: ProviderDeploymentNamespace): ProviderNamespacePresentation
}

/** The app-owned claims of one namespace whose resources Control is asked to confirm gone. */
export interface ProviderClaimedResourcesInput {
	readonly namespace: ProviderDeploymentNamespace
	readonly resourceKeys: readonly string[]
	readonly signal: AbortSignal
}

/** What the provider observed for one claimed resource. */
export interface ProviderClaimedResource {
	readonly resourceKey: string
	readonly exists: boolean
}

/** Optional placement lifecycle owned by providers that use deployment namespaces. */
export interface ProviderNamespaceCapabilities {
	normalize(namespace: ProviderDeploymentNamespace): ProviderDeploymentNamespace
	/** Namespace-owned resources that must be reserved before provisioning starts. */
	namespaceResourceClaims(namespace: ProviderDeploymentNamespace): readonly string[]
	/** App-owned resources derived from one canonical normalized registration. */
	registrationResourceClaims(registration: ProviderRegistration): readonly string[]
	/**
	 * Materialize app-owned provider resources and return their canonical coordinates.
	 * Core acquires every registration resource claim before invoking this mutation.
	 */
	prepareRegistration?(input: ProviderRegistrationPreparationInput): Promise<ProviderRegistration>
	provision(input: ProviderNamespaceMutationInput): Promise<ProviderDeploymentNamespace>
	reconcile(input: ProviderNamespaceMutationInput): Promise<ProviderDeploymentNamespace>
	/** Absent means the namespace has no entry point that follows its members. */
	republish?(input: ProviderNamespaceRepublishInput): Promise<ProviderNamespaceRepublishResult>
	/**
	 * The hosts the namespace's entry point routes this member on, lower-cased, by the rule its compiler applies; none for
	 * a member it does not route. Throws for a member it cannot route. Absent means no member is routed by host.
	 */
	memberHosts?(member: ProviderNamespaceMemberRouting): readonly string[]
	/**
	 * Throws, naming the remedy, when the namespace's entry point cannot answer 503 for a suspended member: one pinned to a
	 * release whose manifest parser does not read the flag. Absent means no member of the namespace can be suspended.
	 */
	assertSuspendable?(namespace: ProviderDeploymentNamespace): void
	/**
	 * Throws, naming the remedy, when the namespace's entry point cannot serve MCP tools (ADR-0109): one pinned to a release
	 * whose manifest parser does not read them. Absent means no member of the namespace serves tools.
	 */
	assertServesTools?(namespace: ProviderDeploymentNamespace): void
	/**
	 * Read-only: whether each claimed resource still exists, one answer per key. Throws when it cannot tell, so Control
	 * releases a claim only over a resource the provider confirmed gone. Absent means no claim can be released.
	 */
	claimedResources?(input: ProviderClaimedResourcesInput): Promise<readonly ProviderClaimedResource[]>
	/** Absent means the provider changes no namespace in place. */
	readonly updates?: ProviderNamespaceUpdates
	readonly operator?: ProviderNamespaceOperator
}

export interface ProviderAuthoring {
	/** The file NAMES (no `/`) that configure the provider's deploy; a workspace changes none of them, at any depth. */
	readonly protectedFiles: readonly string[]
	/**
	 * Why this provider cannot deploy a workspace's unreviewed commit to an authoring target yet: Control refuses
	 * `deploy_stage` with it, and every other authoring operation stays served. Absent means it can.
	 */
	readonly stageDeployRefusal?: string
}

/** The provider's handle on one workspace sandbox, which Control persists; stable for the workspace's life. */
export interface ProviderDevSandboxRef {
	readonly sandboxId: string
}

/** One running workspace sandbox of a `dev` environment. */
export interface ProviderDevSandbox {
	readonly sandboxId: string
	/** The base image the sandbox was created from. */
	readonly baseDigest: string
	/** The Host the namespace proxy sends to reach the sandbox's application port (e.g. `3000-<id>.<box domain>`). */
	readonly upstreamHost: string
}

/** Create a workspace's sandbox, or return the one it already has. */
export interface ProviderDevSandboxEnsureInput {
	readonly environment: ProviderEnvironment
	readonly workspaceId: string
	/** See `ProviderDevSandboxInput.sandboxKey`. */
	readonly sandboxKey: string
	readonly signal: AbortSignal
}

/** One lifecycle call on an existing workspace sandbox. */
export interface ProviderDevSandboxInput {
	readonly environment: ProviderEnvironment
	readonly sandbox: ProviderDevSandboxRef
	/** The bearer of the namespace's sandbox host API, composed by Control from its vault for this call; never persisted or logged. */
	readonly sandboxKey: string
	readonly signal: AbortSignal
}

/** Remove a workspace's sandbox; with no recorded `sandbox`, the one an unrecorded `ensure` may have created. */
export interface ProviderDevSandboxRemoveInput {
	readonly environment: ProviderEnvironment
	readonly workspaceId: string
	readonly sandbox: ProviderDevSandboxRef | null
	/** See `ProviderDevSandboxInput.sandboxKey`. */
	readonly sandboxKey: string
	readonly signal: AbortSignal
}

/**
 * The per-workspace sandboxes of a `dev` environment outside a run. Every call is idempotent: `ensure` creates at most
 * one sandbox per `workspaceId` and returns it running, `park` and `wake` converge on their state, and `remove` treats a
 * sandbox already gone as removed. A full sandbox host throws `PROVIDER_DEV_CAPACITY`, a namespace without one yet
 * `PROVIDER_DEV_HOST_PENDING`; `remove` there is a no-op, since no sandbox can exist.
 */
export interface ProviderDevSandboxes {
	/**
	 * Mutation-free check that the environment's placement can serve a workspace sandbox. Control calls it before it
	 * records one, because a recorded sandbox reaches every later republish of the namespace. A refusal is a
	 * `ProviderNamespaceError` that is not retryable, whose one-line message the author may read; any other throw is a failure.
	 */
	admit(input: { readonly environment: ProviderEnvironment }): void
	ensure(input: ProviderDevSandboxEnsureInput): Promise<ProviderDevSandbox>
	park(input: ProviderDevSandboxInput): Promise<void>
	wake(input: ProviderDevSandboxInput): Promise<void>
	remove(input: ProviderDevSandboxRemoveInput): Promise<void>
}

/** An object of an environment's files bucket, as a listing names it. */
export interface ProviderFilesObject {
	readonly key: string
	readonly size: number
	readonly etag: string
	/** Uploaded in parts: its etag is not a digest of its bytes, so only reading them proves a copy equal. */
	readonly multipart: boolean
}

/** One object's metadata, which a copy must carry over exactly. */
export interface ProviderFilesObjectHead extends ProviderFilesObject {
	/** The HTTP metadata the store keeps (content type, cache control, disposition, encoding, language, expiry), by lowercase header name. */
	readonly httpMetadata: Readonly<Record<string, string>>
	/** The custom metadata, by lowercase name. */
	readonly customMetadata: Readonly<Record<string, string>>
}

/**
 * A files request the storage refused in a way a retry does not change: an HTTP 4xx other than 408 and 429 (ADR-0070
 * §12). `status` and `code`, the storage's own error code (S3's `AccessDenied`, say), are safe to record; the message
 * names neither a credential nor the answer's body.
 */
export class ProviderFilesRefusedError extends Error {
	constructor(message: string, readonly status: number, readonly code: string | null) {
		super(message)
		this.name = 'ProviderFilesRefusedError'
	}
}

/** Whether an HTTP status is a refusal a retry does not change: a 4xx other than a timeout (408) or a throttle (429). */
export function isRefusalForGood(status: number): boolean {
	return Number.isInteger(status) && status >= 400 && status <= 499 && status !== 408 && status !== 429
}

/**
 * The primitives Control moves an environment's files bucket to the installation's location with (ADR-0070 §12). The
 * provider names, creates and reads buckets; Control owns the operation, the barrier and the pointer. No method logs or
 * throws a credential; every request that carries one follows no redirect. A request the storage refuses for good throws
 * `ProviderFilesRefusedError`; any other error is one a later attempt may not meet.
 */
export interface ProviderFilesRelocation {
	/** The installation's location hint; null when it names none, and no bucket is moved. */
	readonly locationHint: string | null
	/** The jurisdiction the installation keeps its data in (ADR-0113), a location buckets move into; null or absent for none. */
	readonly jurisdiction?: string | null
	/**
	 * Why `copy` cannot take the object, or null when it can: `too_large` above the largest object one copy request takes,
	 * `unaddressable` for a key the provider cannot name in a request. Control asks before anything is frozen.
	 */
	refusal(object: ProviderFilesObject): 'too_large' | 'unaddressable' | null
	/**
	 * The remote name of the environment's files bucket at `location`, or of the one it was created with for `null`; null
	 * when that name is not a valid bucket name.
	 */
	bucketName(target: { readonly appId: string; readonly env: string }, location: string | null): string | null
	/** The bucket's jurisdiction, else its location as the provider reports it, lowercase; null when it does not exist. */
	location(bucket: string, signal: AbortSignal): Promise<string | null>
	/** Create the bucket near `location`, or in it when it is a jurisdiction; an existing bucket of that name is left as it is. */
	create(bucket: string, location: string, signal: AbortSignal): Promise<void>
	/** One page of the bucket's objects in key order, after `after` (exclusive; null from the start). */
	list(
		bucket: string,
		after: string | null,
		signal: AbortSignal,
	): Promise<{ readonly objects: readonly ProviderFilesObject[]; readonly truncated: boolean }>
	/** Copy one object into `target` under the same key, with its bytes and every metadata. */
	copy(source: string, target: string, key: string, signal: AbortSignal): Promise<void>
	/**
	 * `copy` in bounded steps, for an object too large for one call: `null` once it is copied, else a state to record and
	 * hand to the next step. A state is opaque, and `null` starts the copy.
	 */
	copyStep?(source: string, target: string, key: string, state: string | null, signal: AbortSignal): Promise<string | null>
	/** The object's metadata, or null when there is none of that key. */
	head(bucket: string, key: string, signal: AbortSignal): Promise<ProviderFilesObjectHead | null>
	/** The SHA-256 of the object's bytes `[offset, offset + length)`, lowercase hex. */
	digest(bucket: string, key: string, range: { readonly offset: number; readonly length: number }, signal: AbortSignal): Promise<string>
	/**
	 * Write `object`'s maintenance state into `bucket` (ADR-0069 §3) as `inspect` at `generation`, so a version that binds
	 * that bucket again serves nothing.
	 */
	seal(bucket: string, object: string, generation: number, signal: AbortSignal): Promise<void>
	/**
	 * Why the environment cannot move into `jurisdiction` with a way back, or null: its release `framework` cannot reach
	 * objects there, or the installation holds no exception that lets it lie where it is, so a deploy back would be refused.
	 */
	moveRefusal?(input: {
		readonly target: { readonly appId: string; readonly env: string }
		readonly framework: string | undefined
		readonly source: string
	}): 'framework_without_jurisdiction' | 'no_way_back' | null
	/** The bucket the environment's application binds as its files bucket now; null when it binds none. */
	bound(target: { readonly appId: string; readonly env: string }, signal: AbortSignal): Promise<string | null>
}

/**
 * How a dump crosses the environment's files bucket: Control issues a write URL for one key, for an import (ADR-0099), a
 * read URL for one key, for an operator's download of a consistent backup (`data.dump`), and reads back what was
 * written. A URL is a credential; no method logs or throws one, and every request that carries a credential follows no
 * redirect.
 */
export interface ProviderDumpUploads {
	/** A URL that takes one `PUT` of the object `key` in `bucket` until `expiresInSeconds` from now. */
	uploadUrl(bucket: string, key: string, expiresInSeconds: number, signal: AbortSignal): Promise<string>
	/** A URL that answers a `GET` of the object `key` in `bucket` until `expiresInSeconds` from now. */
	downloadUrl(bucket: string, key: string, expiresInSeconds: number, signal: AbortSignal): Promise<string>
	/**
	 * The object's bytes; null when there is none of that key, and `too_large` when it holds more than `maxBytes`, reading
	 * no more than that. A storage error throws.
	 */
	read(bucket: string, key: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | null | 'too_large'>
}

/** What a database export is taken of, and the dump it becomes. */
export interface ProviderDatabaseExportInput {
	readonly target: { readonly appId: string; readonly env: string }
	readonly object: string
	/** The dump's id, a UUID, which also names the job: one job makes one dump. */
	readonly dump: string
	/** The dump holds every write up to it and none after it. */
	readonly bookmark: string
	readonly databaseBytes: number
	readonly contractDigest: string
	/** The environment's files bucket. */
	readonly bucket: string
}

export type ProviderDatabaseExportStatus =
	| { readonly state: 'running' }
	| { readonly state: 'succeeded' }
	/** `code` is safe to record and to show. */
	| { readonly state: 'failed'; readonly code: string }

/**
 * A consistent dump of an object that keeps serving and writing (ADR-0070 §2): the provider reads the database as it was
 * at a bookmark from its own history and leaves the dump, its manifest and its parts' answers in the files bucket. The
 * job runs apart from Control, which asks how it stands. No method logs or throws a credential.
 */
export interface ProviderDatabaseExports {
	/** Idempotent: a job already started is left as it is. */
	start(input: ProviderDatabaseExportInput, signal: AbortSignal): Promise<void>
	/** How the job of `dump` stands; null when it was never started. */
	status(dump: string): Promise<ProviderDatabaseExportStatus | null>
	stop(dump: string): Promise<void>
	/** The key of the parts' answers (`OpsExportPartAck[]`) a succeeded job left beside its dump. */
	partsKey(source: { readonly object: string; readonly dump: string }): string
}

/** Where a data store lives: beside the installation's own services, or in a deployment namespace. */
export type ProviderDataStorePlacement = { readonly kind: 'installation' } | { readonly kind: 'namespace'; readonly namespaceId: string }

/** One resource outside the jurisdiction a person accepted, until the end of the day `until` (UTC). */
export interface ProviderJurisdictionException {
	readonly resource: string
	readonly reason: string
	readonly by: string
	readonly until: string
	readonly state: 'inForce' | 'endsSoon' | 'ended'
	/** Once `ended`, deploys warn and go on; absent when they are refused. */
	readonly endOnlyWarns?: boolean
}

/** One resource of the installation and where the provider says it lies. */
export interface ProviderPlacedResource {
	/** Null for the installation's own. */
	readonly environment: AppEnvironment | null
	/** `<kind>:<remote name>`, as an exception names it; a kind alone when its list could not be read. */
	readonly resource: string
	/** `jurisdiction` null: in none. `reason` is a short message that carries no credential. */
	readonly place: { readonly state: 'read'; readonly jurisdiction: string | null } | { readonly state: 'unreadable'; readonly reason: string }
	/** Null for an unreadable place, and while no jurisdiction is in force. */
	readonly judgement: 'held' | 'excepted' | 'refused' | null
}

/** What the installation states. */
export interface ProviderJurisdictionSetting {
	/** The jurisdiction in force; null when the installation states none, or ended it. */
	readonly jurisdiction: string | null
	readonly exceptions: readonly ProviderJurisdictionException[]
}

export interface ProviderDataJurisdictionReport extends ProviderJurisdictionSetting {
	readonly resources: readonly ProviderPlacedResource[]
}

export interface ProviderDataJurisdiction {
	/** Reads nothing from the provider. */
	setting(now: Date): ProviderJurisdictionSetting
	/** Reads every resource live. What cannot be read is reported so, never as outside. */
	read(input: { readonly now: Date; readonly signal: AbortSignal }): Promise<ProviderDataJurisdictionReport>
	/** The setting's exceptions one environment's deploys may rely on, those of the platform's own stores left out; none while no jurisdiction is in force. */
	exceptions(input: {
		readonly environment: AppEnvironment
		readonly now: Date
		readonly signal: AbortSignal
	}): Promise<readonly ProviderJurisdictionException[]>
}

/** What the provider's own backups hold of one data store, as read now. */
export type ProviderDataStoreBackupState =
	/** The provider backs nothing of this store up (object storage on Zerops). */
	| { readonly state: 'notBackedUp' }
	/** The read failed; `reason` is a short message that carries no credential. */
	| { readonly state: 'unreadable'; readonly reason: string }
	| {
		readonly state: 'read'
		/** The schedule in the operator's words, or null when the provider runs none. */
		readonly schedule: string | null
		/** The retention in the operator's words, or null when the provider does not say. */
		readonly retention: string | null
		/** Whether the provider judges this schedule at all; false for a form it does not read, or no schedule. */
		readonly scheduleJudged: boolean
		/**
		 * The newest backup should be at least this new by now (ISO 8601): the latest run of a judged schedule that has had
		 * time to finish since the store was created. Null when no such run has come yet, or the schedule is not judged.
		 */
		readonly expectedSince: string | null
		readonly count: number
		readonly newest: { readonly at: string; readonly bytes: number | null } | null
		/** The oldest restore point (ISO 8601), or null with no backup. */
		readonly oldestAt: string | null
	}

/** One data store of the installation and what its provider's backups hold of it. */
export interface ProviderDataStoreBackups {
	readonly placement: ProviderDataStorePlacement
	/** The provider's name for the store (a Zerops service hostname). */
	readonly name: string
	readonly kind: 'database' | 'objectStorage'
	readonly backups: ProviderDataStoreBackupState
}

/** The database a backup download is of: one of the installation's own, by name, or an application environment's. */
export type ProviderBackupSubject =
	| { readonly kind: 'installation'; readonly store: string }
	| { readonly kind: 'environment'; readonly environment: ProviderEnvironment }

/** A one-time download of one backup the provider stored. */
export interface ProviderBackupDownload {
	/** A credential while it lives: the provider's single-use, short-lived link. Never logged, stored or put in an error. */
	readonly url: string
	/** The database service the backup is of. */
	readonly store: string
	/** The database is the namespace's, shared by its other applications too, and the backup holds all of them. */
	readonly shared: boolean
	/** The provider's name for the backup. */
	readonly backup: string
	/** When the backup was taken (ISO 8601), or null when its name does not say. */
	readonly takenAt: string | null
	readonly bytes: number | null
	/** The backup was taken by this call. */
	readonly fresh: boolean
	/** The file's form in the operator's words, and how to restore it. */
	readonly format: string
}

/** Why a backup download was refused. Its message names no credential and quotes no response body. */
export class ProviderBackupDownloadError extends Error {
	constructor(
		message: string,
		readonly code: 'unknownStore' | 'noDatabase' | 'noBackup' | 'backupFailed' | 'backupPending' | 'unavailable',
	) {
		super(message)
		this.name = 'ProviderBackupDownloadError'
	}
}

/** A read-only view of the backups the provider takes on its own, of the installation's and each namespace's stores. */
export interface ProviderBackups {
	read(input: {
		readonly namespaces: readonly ProviderDeploymentNamespace[]
		readonly now: Date
		readonly signal: AbortSignal
	}): Promise<readonly ProviderDataStoreBackups[]>
	/**
	 * A one-time download link of the subject's newest backup. With `fresh`, a backup is taken first under a tag derived
	 * from `fresh.id`, and waited for until `fresh.waitUntilMs` (epoch ms); one still running then is `backupPending`.
	 * Absent means the provider hands out no backup.
	 */
	download?(input: {
		readonly subject: ProviderBackupSubject
		readonly fresh: { readonly id: string; readonly waitUntilMs: number } | null
		readonly signal: AbortSignal
	}): Promise<ProviderBackupDownload>
}

/**
 * `ControlProvider.removeEnvironment`'s answer, each item named for a person: `running`, what of the environment still
 * runs and keeps the delete waiting; `none`, the provider wrote nothing of the kind for this environment (Cloudflare: one
 * on SQLite), so its removal deletes nothing and waits for no run; otherwise what it deleted and what it left, with how
 * the operator removes that.
 */
export type ProviderEnvironmentRemoval =
	| { readonly state: 'running'; readonly running: string }
	| { readonly state: 'none' }
	| { readonly state: 'removed'; readonly removed: readonly string[]; readonly kept: readonly string[] }

/**
 * For `validateAccess` of a provider whose namespace proxies are pinned to a commit: refuses a contract with a procedure
 * that needs a live session (ADR-0104) while the pin is not the source this control plane deploys. An older proxy's strict
 * parser refuses the whole manifest over such a row, so publishing it would stop the proxy build of every member of the
 * namespace. A pin's release is not recorded, so every other commit counts as older. `pinned` is undefined where the
 * namespace has no proxy yet. `repins` says whether the provider serves `namespaces update --proxy-source`.
 */
export function assertProxyReadsLiveSessions(
	namespace: string,
	access: ProviderApprovedAccess,
	{ pinned, current, repins }: { readonly pinned: string | undefined; readonly current: string; readonly repins: boolean },
): void {
	const live = access.contract.endpoints.filter((endpoint) => endpoint.session !== undefined).map((endpoint) => `\`${endpoint.id}\``)
	if (live.length === 0 || pinned === undefined || pinned === current) return
	const remedy = repins
		? `re-pin it with \`fabrika control namespaces update --namespace=${namespace} --proxy-source=current\`, then deploy again`
		: 'this provider re-pins no namespace yet, so deploy to a namespace created by this platform release'
	throw new Error(
		`the proxy of deployment namespace \`${namespace}\` is pinned to an older source than this platform's, which may not read ${
			live.join(', ')
		}: they need a live session; ${remedy}`,
	)
}

/**
 * The control-plane capability bundle selected statically by one composition root.
 *
 * Core owns no provider registry. The selected provider validates registration envelopes and owns
 * every provider-specific deploy lifecycle capability.
 */
export interface ControlProvider {
	readonly id: string
	/** Absent means core stores the registration as submitted. */
	normalizeRegistration?(input: ProviderRegistrationInput): ProviderRegistration
	/**
	 * Why an environment of `appId` may not have this normalized target, or null: it names what belongs to another
	 * application. `registered` is every deployment of this provider, `applications` the id of every application, with or
	 * without an environment. Pure. Control asks before it saves an environment
	 * and refuses the save with the answer, so the answer does not say which application. Absent means a target names nothing
	 * two applications could share.
	 */
	targetRefusal?(input: {
		readonly appId: string
		readonly target: ProviderEnvelope
		readonly registered: readonly ProviderRegisteredDeployment[]
		readonly applications: readonly string[]
	}): string | null
	resolveSource?(input: ProviderSourceResolutionInput): Promise<ProviderSourceResolution>
	/**
	 * The environment's artifact with the build descriptor a deploy's commit carries, validated as a registration is; it
	 * throws a refusal that names the refused key. Control calls it from a deploy run whose commit holds a descriptor the
	 * registered artifact does not, deploys with the result, and stores it once the run's publication passed (ADR-0043).
	 * Null when the provider does not re-register this artifact from a commit; absent means it re-registers none.
	 */
	withSourceDescriptor?(input: ProviderSourceDescriptorInput): Promise<ProviderEnvelope | null>
	/**
	 * Mutation-free check of a candidate's compatibility with its placement. Control calls it before publishing the
	 * snapshot, under the namespace lease, on every publication attempt. The candidate is not yet approved access.
	 */
	validateAccess?(input: { readonly environment: ProviderEnvironment; readonly access: ProviderApprovedAccess }): void
	/**
	 * Why the environment's build cannot install from the deployed commit's `bun.lock` (its text), or null when it can or
	 * when that cannot be known. Pure. Control calls it when it reads the run's snapshot, before any provider effect, and
	 * fails the run with the answer. Absent means the provider checks nothing.
	 */
	lockfileRefusal?(input: { readonly environment: ProviderEnvironment; readonly lockfile: string }): string | null
	deploy(input: ProviderDeployInput): Promise<ProviderDeployOutcome>
	cancel?(input: ProviderCancelInput): Promise<ProviderCancelOutcome>
	reconcile?(input: ProviderReconcileInput): Promise<ProviderReconcileOutcome>
	readonly secrets?: ProviderManagedSecrets
	/** Absent means a managed credential reaches an environment only with a deploy. */
	readonly managedCredentials?: ProviderManagedCredentials
	/** Absent means an environment this provider runs is taken offline only by its namespace proxy or its object, if at all. */
	readonly suspension?: ProviderSuspension
	/** Absent means exposure is read back only by a deploy, if at all. */
	readonly exposure?: ProviderExposure
	readonly namespaces?: ProviderNamespaceCapabilities
	/** MCP authoring (ADR-0049): an environment of this provider can be an authoring target. Absent means none can. */
	readonly authoring?: ProviderAuthoring
	/**
	 * Every application environment gets `FABRIKA_PROXY_SECRET`, with or without a namespace proxy: the provider's own
	 * hop to the application carries it (Cloudflare's Worker to its Durable Object, ADR-0065). Absent means only a
	 * namespace proxy's environments get one.
	 */
	readonly applicationHopSecret?: true
	/**
	 * An environment of this provider runs a contract's private services (ADR-0097). Absent means none does, and Control
	 * refuses a contract that declares one before the provider is asked to deploy it.
	 */
	readonly servesServices?: true
	/** Absent means the provider runs no `dev` environment, and Control refuses one. */
	readonly devSandboxes?: ProviderDevSandboxes
	/**
	 * Whether an environment at this approved access runs a hub of live connections (ADR-0105), so its deploy gets
	 * `FABRIKA_LIVE_KEYS`. The release gate is the provider's. Absent means no environment of this provider does: a
	 * contract that declares `realtime` deploys all the same, and its pages refresh by the clock.
	 */
	liveHub?(access: ProviderApprovedAccess): boolean
	/**
	 * Whether an environment at this approved access is served the ops channel through which Control reaches its object
	 * (ADR-0069), so its deploy gets `FABRIKA_OPS_KEY_DIGESTS`. The release gate is the provider's, so core keeps no
	 * release logic. Absent means no environment of this provider is.
	 */
	opsChannel?(access: ProviderApprovedAccess): boolean
	/**
	 * Whether the object at this approved access, served the ops channel, also holds the maintenance barrier (`state`,
	 * `migrate`) and serves Control's data operations: the daily backups, a deploy's migration phase and the side restore
	 * (ADR-0069 §3, ADR-0070). A release can serve the channel without them. Absent means no environment of this
	 * provider is.
	 */
	dataOperations?(access: ProviderApprovedAccess): boolean
	/**
	 * Whether the object at this approved access, serving the data operations, records a migration bookmark before it
	 * migrates and answers a failed migration itself, so a deploy migrates it without a read-only window or a backup
	 * (ADR-0069 §3). Absent means no environment of this provider does.
	 */
	migrationBookmark?(access: ProviderApprovedAccess): boolean
	/**
	 * What the provider still holds of the environment, its running code or anything that stores data, named for the run's
	 * log; null only when it confirmed that there is nothing. It throws when it cannot tell. Control asks right before it
	 * would refuse a first deploy that migrates stored data without a restore point (ADR-0050), and only null lets that
	 * deploy run. Absent means the provider cannot confirm it, and the deploy is refused.
	 */
	environmentRemains?(input: { readonly environment: ProviderEnvironment; readonly signal: AbortSignal }): Promise<string | null>
	/**
	 * The jurisdiction the environment's objects are in, or that its first deploy creates them in; null for none. It throws
	 * when it cannot tell. Control asks before a deploy until an answer names one, records it, and hands it to every later
	 * deploy as `ProviderDeployInput.objectJurisdiction`. Absent means the provider's installation states no jurisdiction.
	 */
	objectJurisdiction?(input: { readonly environment: ProviderEnvironment; readonly signal: AbortSignal }): Promise<string | null>
	/**
	 * Deletes what the provider wrote for the environment that holds no data and carries a credential the environment's
	 * code reaches its operator's database with (Cloudflare: the Hyperdrive config of an environment on Postgres), and
	 * names what stays the operator's. Control calls it when an environment is deleted, after the delete's admission
	 * checks (protection, dev sandboxes, an exclusive namespace) and under the environments' run leases, and before the
	 * registry delete, so a refusal or failure here leaves the environment registered and the delete can be retried. The
	 * registry delete may still refuse after it (a resource claim it cannot release, the environment changed meanwhile);
	 * that refusal names what this call removed, and a retry converges, since the call is idempotent: what is already
	 * gone is not an error. `running` refuses the delete (409) while the environment's code still runs and binds what
	 * would be deleted; a throw (it cannot tell, or the delete failed) refuses it with 502. With `check`, it deletes
	 * nothing and answers only `running`, `none`, or `removed` with no lines: Control asks every environment of a delete
	 * so first, so one that still runs refuses the delete before another's is removed, and one that answers `none` is
	 * neither asked again nor held back by a run still marked running. Absent means the provider writes nothing of the
	 * kind.
	 */
	removeEnvironment?(
		input: { readonly environment: ProviderEnvironment; readonly signal: AbortSignal; readonly check?: boolean },
	): Promise<ProviderEnvironmentRemoval>
	/** Where the installation's data lies (ADR-0113). Absent means the provider cannot tell, and the console says so. */
	readonly dataJurisdiction?: ProviderDataJurisdiction
	/** Absent means the provider reports none of its own backups, and the console says so. */
	readonly backups?: ProviderBackups
	/** Absent means no environment of this provider has a files bucket Control can move (ADR-0070 §12). */
	readonly filesRelocation?: ProviderFilesRelocation
	/** Absent means no environment of this provider imports a dump made elsewhere (ADR-0099); it needs `filesRelocation` too. */
	readonly dumpUploads?: ProviderDumpUploads
	/** Absent means a backup of this provider's environments stops their writes, so none runs on a schedule (ADR-0070 §8). */
	readonly databaseExports?: ProviderDatabaseExports
	/** Absent means the provider deploys public sources only. */
	readonly source?: ProviderSourceCapabilities
	/**
	 * The variable names this artifact declares, so core can refuse one it would silently ignore
	 * ([ADR-0035](../../../docs/decisions/0035-the-platform-owns-the-application-iam-issuer.md)).
	 *
	 * OPTIONAL, and `undefined` is the honest answer rather than an empty set: a provider whose artifact
	 * names a config path in the repository cannot know what that config declares, and guessing would
	 * refuse a variable that works. A provider that CAN answer — one whose artifact is the compiled
	 * manifest — constrains what an operator may set.
	 */
	declaredVariables?(input: { readonly artifact: ProviderEnvelope }): readonly string[] | undefined
	/**
	 * The secret names this artifact declares (`pipeline.secrets`), so core can refuse a deploy before any provider step
	 * when one of them has no value on the environment. `undefined`, as for `declaredVariables`, when the artifact does
	 * not hold the declaration: the provider then refuses a missing secret itself, at deploy.
	 */
	declaredSecrets?(input: { readonly artifact: ProviderEnvelope }): readonly string[] | undefined
	/**
	 * What a registration of this artifact creates at the provider, for the page a person approves it on. Pure; `undefined`
	 * when the artifact does not say (it names a config path in the repository) or does not decode. Absent means the
	 * provider describes none.
	 */
	describeArtifact?(input: { readonly artifact: ProviderEnvelope }): ProviderArtifactSummary | undefined
	/**
	 * The repository-relative directory this provider executes the application from, normalized as its execution
	 * normalizes it (`''` for the repository root), or null for a root execution refuses. Control reads the run's
	 * access snapshot there (ADR-0050). Absent means the repository root.
	 */
	applicationRoot?(source: ProviderSource): string | null
	/**
	 * The database an application of this provider runs its migrations on, which Control classifies them for: SQLite in
	 * the application's Durable Object on Cloudflare (ADR-0065). Absent means Postgres.
	 */
	readonly applicationDialect?: 'postgres' | 'sqlite'
}
