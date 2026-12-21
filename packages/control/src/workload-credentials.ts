// The workload credentials of one application environment (ADR-0022 "Principal kinds"). A deploy reconciles them from
// the APPROVED snapshot: one IAM-issued key per job, per webhook and per public procedure of the contract, handed to the
// provider under `workloadKeyVariable`, and one connector key per owner application the contract imports from, handed as
// each import's `FABRIKA_CONNECT_<IMPORT>_KEY`. Each is sealed in the vault. What a key may do is not decided here: IAM resolves
// it to the actions the approved schema declares for the workload — the owner's, for a connector key. A key is never
// logged and never returned over the API.

import {
	type AppEnvironment,
	appEnvironmentId,
	connectVariables,
	type ContractArtifact,
	contractWorkloads,
	MAX_KEY_LIFETIME_SECONDS,
	type OwnWorkloadKind,
	parseAppEnvironmentId,
	WORKLOAD_KINDS,
	workloadKeyVariable,
} from '@fabrika/auth-core'
import type { DeployLocks } from '@fabrika/platform'
import type { HandedWorkloadSlot, WorkloadCredentialRepository, WorkloadCredentialRow, WorkloadKeyRevocation } from './db'
import { iamProvisioningClient, type IamProvisioningOptions } from './iam-provisioning'
import { acquireLease, type LeaseFence, runLeaseKey } from './lease'
import type { Vault, VaultSecretPurpose } from './vault'

export type WorkloadKind = OwnWorkloadKind

/**
 * A recorded key: a job's, a webhook's, a public procedure's (named by its endpoint id), or the connector key at an
 * owner application (`app`, named by the owner).
 */
export type CredentialKind = WorkloadKind | 'app'

/** A key with less than this left is replaced, so a running version never holds one that IAM stops honouring. */
export const WORKLOAD_KEY_ROTATE_BELOW_SECONDS = MAX_KEY_LIFETIME_SECONDS / 2

/**
 * IAM's `workloads.issueKey`, as Control reaches it with the installation's provisioning key. IAM revokes only keys no
 * record can name any more: a key issued by an attempt whose record failed goes with the issuance that keeps the key
 * recorded after it, and a late issuance that names a replaced key revokes nothing recorded since.
 */
export interface WorkloadKeyIssuer {
	issue(input: {
		readonly app: string
		readonly kind: CredentialKind
		readonly name: string
		readonly expiresAt: number
		/** The credential id of the key Control has recorded as active, or null when it has none. */
		readonly keep: string | null
	}, signal: AbortSignal): Promise<{
		readonly key: string
		readonly credentialId: string
		readonly expiresAt: number
	}>
	/**
	 * Revoke the workload's keys, the one a rotation kept included (`workloads.revokeKeys`): those issued no later than
	 * `through`, the last key Control recorded, so a late call cannot revoke a key issued for a record created again since;
	 * every one with null, for a caller that records none.
	 */
	revoke(input: { readonly app: string; readonly kind: CredentialKind; readonly name: string; readonly through: string | null }): Promise<void>
}

export interface WorkloadCredentialsPort {
	/**
	 * The keys `artifact` needs, by framework variable: each recorded key that is still fresh, or a newly issued one. A
	 * record the contract no longer names stays: the running version may still read it until this deploy's provider
	 * succeeds (`retire`). A contract with no job, webhook, public procedure or import needs none.
	 */
	reconcile(appId: string, env: string, artifact: ContractArtifact | null, options: WorkloadKeyReconcileOptions): Promise<HandedWorkloadKeys>
	/**
	 * Once a provider deploy succeeded: drop every record none of `running` names. A dropped import's record goes with its
	 * revocation queued in the same write, then IAM is asked to revoke the pair's keys up to the recorded one (`through`);
	 * one IAM does not confirm stays queued for the maintenance pass, and this throws.
	 */
	retire(appId: string, env: string, running: readonly HandedWorkloadSlot[], fence: () => LeaseFence): Promise<void>
	/**
	 * Without a deploy: re-issue every recorded key of `slots` (the ones the running version reads, under their variables)
	 * with no more than `WORKLOAD_KEY_ROTATE_BELOW_SECONDS` left, and answer each recorded key the running version may not
	 * hold yet, the re-issued ones included. IAM keeps the replaced key valid until its own expiry (`keep`), so the running
	 * version works on until it holds the new one.
	 */
	renew(
		appId: string,
		env: string,
		slots: readonly HandedWorkloadSlot[],
		fence: () => LeaseFence,
		signal: AbortSignal,
	): Promise<readonly PendingWorkloadKey[]>
	/**
	 * Delete every workload-key copy in the vault, sealed at or before `createdBefore`, that no record names, each under
	 * its environment's lease (one a run holds is left to a later pass): a crash between sealing a newly issued key and
	 * recording it, or between dropping a record and its copy, leaves one. Answers how many it deleted.
	 */
	sweepOrphanedCopies(createdBefore: number, locks: DeployLocks): Promise<number>
	/** Revoke each queued revocation: a dropped import's connector keys, a deleted environment's keys. One IAM does not confirm stays queued. */
	retryRevocations(): Promise<{ readonly revoked: number; readonly failed: number }>
	/** Record that the running version holds these keys; a record since replaced by another key is left as it is. */
	confirm(appId: string, env: string, keys: readonly PendingWorkloadKey[]): Promise<void>
}

/** A recorded key the running version may not hold yet. Carries the key: never log one. */
export interface PendingWorkloadKey {
	readonly kind: CredentialKind
	readonly name: string
	readonly credentialId: string
	/** The newest run that handed it, or null when none did (a key the maintenance pass re-issued). */
	readonly handedBy: string | null
	/** The framework variables it travels under. */
	readonly variables: readonly string[]
	readonly key: string
}

/**
 * The keys a deploy hands, by framework variable, when the first of them expires (null when it hands none), and the
 * slots they fill, which the run records before its provider call.
 */
export interface HandedWorkloadKeys {
	readonly variables: Readonly<Record<string, string>>
	readonly expiresAt: number | null
	readonly slots: readonly HandedWorkloadSlot[]
}

/**
 * `additive`: for a deploy of one workspace sandbox of a `dev` environment, whose keys other sandboxes hold too. No record
 * is dropped or revoked. A rotation keeps the replaced key valid (IAM's `keep`) until its own expiry, and a sandbox that
 * holds it is bootstrapped again before then.
 */
export interface KeyReconcileOptions {
	readonly additive?: boolean
	/** The run that hands the keys: a key it issues or reads back while pending is recorded as handed by it. */
	readonly handedBy?: string
}

export interface WorkloadKeyReconcileOptions extends KeyReconcileOptions {
	/** The run's lease: every record write is fenced on it. */
	readonly fence: () => LeaseFence
	/**
	 * The lease's signal: an issuance whose lease is lost never reaches IAM, and one still waiting is abandoned. A key IAM
	 * already issued stays an orphan, which the next issuance that keeps the recorded key revokes.
	 */
	readonly signal: AbortSignal
}

const WORKLOAD_KEY_LABEL_PREFIX = 'platform:workload-key:'

/**
 * The environment a workload key's vault label names (`platform:workload-key:<app>@<env>:<kind>:<name>`), or null when the
 * label names none or more than one: an environment name may contain `:`, and a wrong one would lease another environment.
 */
function workloadKeyEnvironment(label: string): AppEnvironment | null {
	if (!label.startsWith(WORKLOAD_KEY_LABEL_PREFIX)) return null
	const rest = label.slice(WORKLOAD_KEY_LABEL_PREFIX.length)
	const parses: AppEnvironment[] = []
	for (let at = rest.indexOf(':'); at !== -1; at = rest.indexOf(':', at + 1)) {
		const environment = parseAppEnvironmentId(rest.slice(0, at))
		const [kind = '', ...name] = rest.slice(at + 1).split(':')
		if (environment !== null && WORKLOAD_KINDS.some((known) => known === kind) && name.join(':') !== '') {
			parses.push(environment)
		}
	}
	return parses.length === 1 ? parses[0] ?? null : null
}

/** The `{ scope, label }` a workload key is sealed under — the only record of which workload owns its vault row. */
export function workloadKeyPurpose(appId: string, env: string, kind: CredentialKind, name: string): VaultSecretPurpose {
	return { scope: 'platform', label: `${WORKLOAD_KEY_LABEL_PREFIX}${appEnvironmentId(appId, env)}:${kind}:${name}` }
}

/**
 * Every job, webhook and public procedure of the contract, by the variable its key travels under. Two that share one
 * are refused.
 */
export function declaredWorkloads(artifact: ContractArtifact | null): ReadonlyMap<string, { readonly kind: WorkloadKind; readonly name: string }> {
	const workloads = new Map<string, { readonly kind: WorkloadKind; readonly name: string }>()
	if (artifact === null) {
		return workloads
	}
	for (const workload of contractWorkloads(artifact)) {
		const variable = workloadKeyVariable(workload.kind, workload.name)
		const taken = workloads.get(variable)
		if (taken !== undefined) {
			throw new Error(`the ${workload.kind} '${workload.name}' and the ${taken.kind} '${taken.name}' would share the variable ${variable}; rename one`)
		}
		workloads.set(variable, { kind: workload.kind, name: workload.name })
	}
	return workloads
}

/**
 * Every owner application the contract imports from, with the variables of its imports: one connector key per owner,
 * because IAM keeps one active key per workload and the consumer is one workload at the owner.
 */
export function declaredConnectors(artifact: ContractArtifact | null): ReadonlyMap<string, readonly string[]> {
	const owners = new Map<string, string[]>()
	for (const [name, imported] of Object.entries(artifact?.imports ?? {})) {
		owners.set(imported.app, [...(owners.get(imported.app) ?? []), connectVariables(name).key])
	}
	return owners
}

/** One key to keep: where IAM issues it, the record it is kept under, and the variables it is handed as. */
interface CredentialSlot {
	readonly kind: CredentialKind
	/** The recorded name: the workload's, or the owner application's for a connector key. */
	readonly name: string
	readonly iamApp: string
	/** The workload's name at IAM: for a connector key, the consuming application. */
	readonly iamName: string
	readonly variables: readonly string[]
}

function credentialSlots(appId: string, env: string, artifact: ContractArtifact | null): CredentialSlot[] {
	const own = appEnvironmentId(appId, env)
	const workloads = [...declaredWorkloads(artifact)].map(([variable, workload]): CredentialSlot => ({
		kind: workload.kind,
		name: workload.name,
		iamApp: own,
		iamName: workload.name,
		variables: [variable],
	}))
	const connectors = [...declaredConnectors(artifact)].map(([owner, variables]): CredentialSlot => ({
		kind: 'app',
		name: owner,
		iamApp: appEnvironmentId(owner, env),
		iamName: appId,
		variables,
	}))
	return [...workloads, ...connectors]
}

const handedSlot = (slot: CredentialSlot): HandedWorkloadSlot => ({ kind: slot.kind, name: slot.name, variables: slot.variables })

/** The slots a version deployed from `artifact` reads its workload keys from: what its run records as handed. */
export function handedWorkloadSlots(appId: string, env: string, artifact: ContractArtifact | null): HandedWorkloadSlot[] {
	return credentialSlots(appId, env, artifact).map(handedSlot)
}

/** The slot a running version's recorded `HandedWorkloadSlot` names: where IAM issues its key, under the recorded variables. */
function credentialSlot(appId: string, env: string, slot: HandedWorkloadSlot): CredentialSlot {
	return slot.kind === 'app'
		? { kind: 'app', name: slot.name, iamApp: appEnvironmentId(slot.name, env), iamName: appId, variables: slot.variables }
		: { kind: slot.kind, name: slot.name, iamApp: appEnvironmentId(appId, env), iamName: slot.name, variables: slot.variables }
}

export class VaultWorkloadCredentials implements WorkloadCredentialsPort {
	constructor(
		private readonly records: Pick<
			WorkloadCredentialRepository,
			'list' | 'put' | 'drop' | 'markHandedBy' | 'confirm' | 'referencesVaultRow' | 'listRevocations' | 'deleteRevocation'
		>,
		private readonly vault: () => Promise<Vault>,
		private readonly issuer: WorkloadKeyIssuer,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
	) {}

	async reconcile(appId: string, env: string, artifact: ContractArtifact | null, options: WorkloadKeyReconcileOptions): Promise<HandedWorkloadKeys> {
		const slots = credentialSlots(appId, env, artifact)
		const handed = slots.map(handedSlot)
		const keys: Record<string, string> = {}
		let expiresAt: number | null = null
		if (slots.length === 0) {
			return { variables: keys, expiresAt, slots: handed }
		}
		const recorded = await this.records.list(appId, env)
		const vault = await this.vault()
		const now = this.now()
		for (const slot of slots) {
			const key = await this.#keyOf(vault, appId, env, slot, recorded, now, options)
			for (const variable of slot.variables) {
				keys[variable] = key.key
			}
			expiresAt = expiresAt === null ? key.expiresAt : Math.min(expiresAt, key.expiresAt)
		}
		return { variables: keys, expiresAt, slots: handed }
	}

	async retire(appId: string, env: string, running: readonly HandedWorkloadSlot[], fence: () => LeaseFence): Promise<void> {
		const recorded = await this.records.list(appId, env)
		const dropped = recorded.filter((row) => !running.some((slot) => slot.kind === row.kind && slot.name === row.name))
		if (dropped.length === 0) return
		const vault = await this.vault()
		for (const row of dropped) {
			if (!(await this.records.drop(row, fence(), this.now()))) {
				throw new Error(`the record of the ${row.kind} '${row.name}' was not dropped: the lease was lost`)
			}
			await vault.delete(row.value_ref)
		}
		// Only this environment's: another one's failure is the maintenance pass's to retry, not this run's to report.
		const revocations = await this.#revoke(await this.records.listRevocations({ appId, env }))
		if (revocations.failed > 0) {
			throw new Error(`IAM did not confirm ${revocations.failed} connector key revocation(s); the maintenance pass retries them`)
		}
	}

	async retryRevocations(): Promise<{ readonly revoked: number; readonly failed: number }> {
		return this.#revoke(await this.records.listRevocations())
	}

	async #revoke(queued: readonly WorkloadKeyRevocation[]): Promise<{ readonly revoked: number; readonly failed: number }> {
		let revoked = 0
		let failed = 0
		// IAM revokes the keys of a job, webhook or public procedure the reconciled schema no longer declares. A dropped
		// import is still declared by its owner, and a deleted environment's schema stays at IAM, so Control revokes those.
		for (const revocation of queued) {
			try {
				await this.issuer.revoke({
					app: appEnvironmentId(revocation.owner, revocation.env),
					kind: revocation.kind,
					name: revocation.name,
					through: revocation.through,
				})
			} catch {
				failed++
				continue
			}
			await this.records.deleteRevocation(revocation)
			revoked++
		}
		return { revoked, failed }
	}

	async sweepOrphanedCopies(createdBefore: number, locks: DeployLocks): Promise<number> {
		const vault = await this.vault()
		let deleted = 0
		for (const sealed of await vault.listSealed('platform', WORKLOAD_KEY_LABEL_PREFIX, createdBefore)) {
			const environment = workloadKeyEnvironment(sealed.label)
			// A recorded copy is kept without taking the lease, which would hold off a deploy of the environment.
			if (environment === null || (await this.records.referencesVaultRow(sealed.ref))) continue
			// Every issuance seals and records under its environment's lease: holding it, no copy is on its way to a record.
			const lease = await acquireLease(locks, runLeaseKey(environment.app, environment.env))
			if (lease === null) continue
			try {
				if (await this.records.referencesVaultRow(sealed.ref)) continue
				lease.assertHeld()
				if (await vault.delete(sealed.ref)) deleted++
			} finally {
				await lease.release()
			}
		}
		return deleted
	}

	async renew(
		appId: string,
		env: string,
		running: readonly HandedWorkloadSlot[],
		fence: () => LeaseFence,
		signal: AbortSignal,
	): Promise<readonly PendingWorkloadKey[]> {
		const recorded = await this.records.list(appId, env)
		const slots = running.map((slot) => credentialSlot(appId, env, slot)).flatMap((slot) => {
			// A key no deploy recorded is not the running version's: the next deploy issues it.
			const row = recorded.find((candidate) => candidate.kind === slot.kind && candidate.name === slot.name)
			return row === undefined ? [] : [{ slot, row }]
		})
		if (slots.length === 0) return []
		const vault = await this.vault()
		const now = this.now()
		const pending: PendingWorkloadKey[] = []
		for (const { slot, row } of slots) {
			const purpose = workloadKeyPurpose(appId, env, slot.kind, slot.name)
			// A pending key this old outlived the key it replaced, which had less than the threshold left: `keep` loses nothing.
			const current = row.expires_at - now > WORKLOAD_KEY_ROTATE_BELOW_SECONDS
				? { row, key: row.pending === 1 ? await vault.getSecretForPurpose(row.value_ref, purpose) : null }
				: await this.#issue(vault, appId, env, slot, row, now, { pending: true, handedBy: null, fence, signal })
			if (current.row.pending !== 1 || current.key === null) continue
			pending.push({
				kind: slot.kind,
				name: slot.name,
				credentialId: current.row.credential_id,
				handedBy: current.row.handed_by,
				variables: slot.variables,
				key: current.key,
			})
		}
		return pending
	}

	async confirm(appId: string, env: string, keys: readonly PendingWorkloadKey[]): Promise<void> {
		for (const key of keys) {
			await this.records.confirm(appId, env, key.kind, key.name, key.credentialId)
		}
	}

	async #keyOf(
		vault: Vault,
		appId: string,
		env: string,
		slot: CredentialSlot,
		recorded: readonly WorkloadCredentialRow[],
		now: number,
		options: WorkloadKeyReconcileOptions,
	): Promise<{ readonly key: string; readonly expiresAt: number }> {
		const purpose = workloadKeyPurpose(appId, env, slot.kind, slot.name)
		const row = recorded.find((candidate) => candidate.kind === slot.kind && candidate.name === slot.name)
		const handedBy = options.handedBy ?? null
		if (row !== undefined && row.expires_at - now > WORKLOAD_KEY_ROTATE_BELOW_SECONDS) {
			if (row.pending === 1 && handedBy !== null) {
				await this.records.markHandedBy(appId, env, row.kind, row.name, row.credential_id, handedBy)
			}
			return { key: await vault.getSecretForPurpose(row.value_ref, purpose), expiresAt: row.expires_at }
		}
		// A dev sandbox's deploy is not the environment's running version: its sandboxes are bootstrapped before expiry.
		const issued = await this.#issue(vault, appId, env, slot, row, now, {
			pending: options.additive !== true,
			handedBy,
			fence: options.fence,
			signal: options.signal,
		})
		return { key: issued.key, expiresAt: issued.row.expires_at }
	}

	/**
	 * Issue the slot's next key and record it, replacing `row`. The recorded key stays IAM's active one until the record
	 * names the new key; a failure in between leaves the new key an orphan, which the issuance that keeps the key recorded
	 * after it revokes.
	 */
	async #issue(
		vault: Vault,
		appId: string,
		env: string,
		slot: CredentialSlot,
		row: WorkloadCredentialRow | undefined,
		now: number,
		handoff: {
			readonly pending: boolean
			readonly handedBy: string | null
			readonly fence: () => LeaseFence
			readonly signal: AbortSignal
		},
	): Promise<{ readonly row: WorkloadCredentialRow; readonly key: string }> {
		const purpose = workloadKeyPurpose(appId, env, slot.kind, slot.name)
		// Only the lease holder may issue (`fence` throws once it is lost): a second issuer's key is an orphan its failed
		// record leaves behind.
		handoff.fence()
		const issued = await this.issuer.issue({
			app: slot.iamApp,
			kind: slot.kind,
			name: slot.iamName,
			expiresAt: now + MAX_KEY_LIFETIME_SECONDS,
			keep: row?.credential_id ?? null,
		}, handoff.signal)
		const ref = await vault.putSecret(purpose.scope, purpose.label, issued.key)
		// The key the running version holds: the replaced one, or, when that one was never handed either, the one before.
		const held = row === undefined ? null : row.pending === 1 ? row.held_expires_at : row.expires_at
		const next: WorkloadCredentialRow = {
			app_id: appId,
			env,
			kind: slot.kind,
			name: slot.name,
			value_ref: ref,
			credential_id: issued.credentialId,
			expires_at: issued.expiresAt,
			pending: handoff.pending ? 1 : 0,
			handed_by: handoff.pending ? handoff.handedBy : null,
			held_expires_at: handoff.pending ? held : null,
			expiry_warned_at: null,
		}
		let recorded: boolean
		try {
			recorded = await this.records.put(next, row?.credential_id ?? null, handoff.fence())
		} catch (error) {
			await vault.delete(ref)
			throw error
		}
		if (!recorded) {
			// Another writer recorded its own key meanwhile, or this one lost the lease: the record stands, and this key is an
			// orphan IAM revokes with the issuance that keeps the key recorded after it.
			await vault.delete(ref)
			throw new Error(`the key of the ${slot.kind} '${slot.name}' was replaced while it was issued; the next pass or deploy retries`)
		}
		if (row !== undefined) {
			await vault.delete(row.value_ref)
		}
		return { row: next, key: issued.key }
	}
}

export type IamWorkloadKeyIssuerOptions = IamProvisioningOptions

/** `workloads.issueKey` on IAM's admin RPC, with the provisioning key as the bearer and nothing else. */
export function iamWorkloadKeyIssuer(options: IamWorkloadKeyIssuerOptions): WorkloadKeyIssuer {
	const client = iamProvisioningClient(options)
	return {
		async issue(input, signal) {
			const issued = await iamProvisioningClient(options, signal).workloads.issueKey({
				app: input.app,
				kind: input.kind,
				name: input.name,
				expiresAt: input.expiresAt,
				keep: input.keep,
			})
			return { key: issued.key, credentialId: issued.credentialId, expiresAt: issued.expiresAt }
		},
		async revoke(input) {
			await client.workloads.revokeKeys({ app: input.app, kind: input.kind, name: input.name, through: input.through })
		},
	}
}
