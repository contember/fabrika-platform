// The membership transport key of one application environment without an IAM service binding (ADR-0022 rule 6). A
// deploy reconciles it from the APPROVED snapshot: while the contract has an endpoint that spends a delegation grant or
// reads a member directory (a dimension's or the application's own), a share-link mount, a terminal, or a job that declares
// `memberChanges`, IAM issues one key for `<app>@<env>`, sealed in the vault and
// handed to the provider as `FABRIKA_IAM_RPC_KEY`. The key only authenticates the application to IAM's `/membership/*`
// and pins its application id; the authority of each operation stays the end user's token, plus the proxy's delegation
// grant for scope creation and membership changes. Never logged, never returned over the API.

import {
	appEnvironmentId,
	type ContractArtifact,
	endpointAppDirectory,
	endpointDelegation,
	endpointDirectory,
	MAX_KEY_LIFETIME_SECONDS,
	memberChangesJob,
	parseAppEnvironmentId,
} from '@fabrika/auth-core'
import type { DeployLocks } from '@fabrika/platform'
import type { MembershipKeyRepository } from './db'
import { iamProvisioningClient, type IamProvisioningOptions } from './iam-provisioning'
import { acquireLease, type LeaseFence, runLeaseKey } from './lease'
import type { Vault, VaultSecretPurpose } from './vault'

/** A key with less than this left is replaced, so a running version never holds one that IAM stops honouring. */
export const MEMBERSHIP_KEY_ROTATE_BELOW_SECONDS = MAX_KEY_LIFETIME_SECONDS / 2

/**
 * IAM's `membershipKeys.issue`: the new key is numbered after every earlier one, and each key numbered below `keep` or
 * issued on top of one below it is deleted; without a known `keep`, none is.
 */
export interface MembershipKeyIssuer {
	issue(input: {
		readonly app: string
		readonly expiresAt: number
		/** The id of the key Control has recorded as active, or null when it has none. */
		readonly keep: string | null
	}): Promise<{ readonly key: string; readonly id: string; readonly expiresAt: number }>
}

export interface MembershipKeyReconcileOptions {
	/** The run's lease: the record write is fenced on it. */
	readonly fence: () => LeaseFence
}

export interface MembershipTransportPort {
	/**
	 * The environment's key while `needed`: the recorded key while it is fresh, or a newly issued one. Without need the
	 * record stays: the running version may still read the key until this deploy's provider succeeds (`retire`).
	 */
	reconcile(appId: string, env: string, needed: boolean, options: MembershipKeyReconcileOptions): Promise<HandedMembershipKey | null>
	/**
	 * Once a provider deploy of a version that needs no key succeeded: drop the record and its vault row. IAM deletes the
	 * key with the schema reconcile that leaves the application no membership operation.
	 */
	retire(appId: string, env: string, fence: () => LeaseFence): Promise<void>
	/**
	 * Delete every membership-key copy in the vault, sealed at or before `createdBefore`, that no record names, each under
	 * its environment's lease (one a run holds is left to a later pass): a failed delete after a rotation or a retire, or a
	 * crash between sealing and recording, leaves one. Answers how many it deleted.
	 */
	sweepOrphanedCopies(createdBefore: number, locks: DeployLocks): Promise<number>
}

export interface HandedMembershipKey {
	readonly key: string
	readonly expiresAt: number
}

/**
 * Whether the contract calls a membership operation: an endpoint that spends a delegation grant (`creates`, or a
 * dimension's `members.manage`), an endpoint on or in a dimension below a member directory (`ctx.members.get`, and
 * `list` for its `members.list`), an `app` endpoint of the application's own `members.list`, a share-link mount, a
 * terminal, whose identifications travel on the same transport (ADR-0067), a site that ends a person's sessions
 * (ADR-0104 §6), or a job that declares `memberChanges`, which the framework asks IAM for (ADR-0111). IAM keeps the key
 * while the schema they compile to has a delegation, a link mount, a dimension that lists its members, people of its own,
 * a terminal, or a job that finishes sign-outs or reads those changes.
 */
export function needsMembershipTransport(artifact: ContractArtifact | null): boolean {
	if (artifact === null) {
		return false
	}
	return artifact.endpoints.some((row) =>
		endpointDelegation(artifact, row) !== null || endpointDirectory(artifact, row) !== null || endpointAppDirectory(artifact, row)
	)
		|| Object.values(artifact.mounts).some((mount) => mount.kind === 'link')
		|| artifact.terminal !== undefined
		|| Object.values(artifact.declared ?? {}).some((reach) => reach.signsOut !== undefined)
		|| memberChangesJob(artifact) !== null
}

const MEMBERSHIP_KEY_LABEL_PREFIX = 'platform:membership-key:'

/** The `{ scope, label }` the key is sealed under — the only record of which environment owns its vault row. */
export function membershipKeyPurpose(appId: string, env: string): VaultSecretPurpose {
	return { scope: 'platform', label: `${MEMBERSHIP_KEY_LABEL_PREFIX}${appEnvironmentId(appId, env)}` }
}

export class VaultMembershipTransport implements MembershipTransportPort {
	constructor(
		private readonly records: Pick<MembershipKeyRepository, 'get' | 'put' | 'drop' | 'referencesVaultRow'>,
		private readonly vault: () => Promise<Vault>,
		private readonly issuer: MembershipKeyIssuer,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
	) {}

	async reconcile(appId: string, env: string, needed: boolean, options: MembershipKeyReconcileOptions): Promise<HandedMembershipKey | null> {
		if (!needed) return null
		const row = await this.records.get(appId, env)
		const vault = await this.vault()
		const purpose = membershipKeyPurpose(appId, env)
		const now = this.now()
		if (row !== null && row.expires_at - now > MEMBERSHIP_KEY_ROTATE_BELOW_SECONDS) {
			return { key: await vault.getSecretForPurpose(row.value_ref, purpose), expiresAt: row.expires_at }
		}
		// Only the lease holder may issue (`fence` throws once it is lost). The recorded key stays valid until the record
		// below names the new one; a failure in between leaves the new key an orphan, which the issuance that keeps the key
		// recorded after it deletes.
		options.fence()
		const issued = await this.issuer.issue({ app: appEnvironmentId(appId, env), expiresAt: now + MAX_KEY_LIFETIME_SECONDS, keep: row?.key_id ?? null })
		const ref = await vault.putSecret(purpose.scope, purpose.label, issued.key)
		let recorded: boolean
		try {
			recorded = await this.records.put(
				{ app_id: appId, env, value_ref: ref, key_id: issued.id, expires_at: issued.expiresAt },
				row?.key_id ?? null,
				options.fence(),
			)
		} catch (error) {
			await vault.delete(ref)
			throw error
		}
		if (!recorded) {
			await vault.delete(ref)
			throw new Error('the membership transport key was replaced while it was issued, or the lease was lost; the next deploy retries')
		}
		if (row !== null) {
			await vault.delete(row.value_ref)
		}
		return { key: issued.key, expiresAt: issued.expiresAt }
	}

	async retire(appId: string, env: string, fence: () => LeaseFence): Promise<void> {
		const row = await this.records.get(appId, env)
		if (row === null) return
		if (!(await this.records.drop(row, fence()))) {
			throw new Error('the membership transport key record was not dropped: it changed, or the lease was lost')
		}
		await (await this.vault()).delete(row.value_ref)
	}

	async sweepOrphanedCopies(createdBefore: number, locks: DeployLocks): Promise<number> {
		const vault = await this.vault()
		let deleted = 0
		for (const sealed of await vault.listSealed('platform', MEMBERSHIP_KEY_LABEL_PREFIX, createdBefore)) {
			const environment = parseAppEnvironmentId(sealed.label.slice(MEMBERSHIP_KEY_LABEL_PREFIX.length))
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
}

export type IamMembershipKeyIssuerOptions = IamProvisioningOptions

/** `membershipKeys.issue` on IAM's admin RPC, with the provisioning key as the bearer and nothing else. */
export function iamMembershipKeyIssuer(options: IamMembershipKeyIssuerOptions): MembershipKeyIssuer {
	const client = iamProvisioningClient(options)
	return {
		async issue(input) {
			const issued = await client.membershipKeys.issue({ app: input.app, expiresAt: input.expiresAt, keep: input.keep })
			return { key: issued.key, id: issued.id, expiresAt: issued.expiresAt }
		},
	}
}
