// The one place an application environment's IAM vocabulary and return origins reach IAM (ADR-0011, ADR-0022 rule 6):
// Control writes the APPROVED schema (ADR-0050) under `<app>@<env>` once a run's version is live, before it marks the
// run terminal, whichever provider ran it. IAM replaces the whole vocabulary, so writing it again after a lost lease is
// harmless.

import { type ReconciledSchema, reconcileSchema, ReconcileSchemaError, type RelationOnlyRemoval } from '@fabrika/auth'
import { type AppSchema, relationOnlyActions } from '@fabrika/auth-core'

export interface IamSchemaPort {
	apply(input: {
		/** The IAM application id, `<app>@<env>`. */
		readonly app: string
		readonly schema: AppSchema
		/** Refuses an IAM that does not know actions an agent's grant has to name, which a schema that marks one does itself. */
		readonly needsConsent?: boolean
		/** Replaces IAM's registry for the application; absent leaves it alone, and it is never empty. */
		readonly returnOrigins?: readonly string[]
		/** Leaves the grants and policies the schema would take an action from as they are; they give nothing meanwhile. */
		readonly keepDirectHolds?: boolean
		/** Told what IAM took from stored grants, also when registering the origins fails after it. */
		readonly onReconciled?: (reconciled: ReconciledSchema) => void | Promise<void>
		/** The write goes ahead of the version's publish: IAM keeps the keys issued for that version (`reconcileSchema`). */
		readonly beforePublish?: boolean
		readonly signal: AbortSignal
	}): Promise<void>
}

/** Whether writing `schema` may take an action from grants and policies. */
export const holdsRelationActions = (schema: AppSchema): boolean => relationOnlyActions(schema).length > 0

/**
 * Write a schema to IAM as `port` does, and log what IAM took from grants and custom policies because the schema holds an
 * action through a relation only. A repeated write finds nothing left to take, so a lost answer, lease or process loses
 * the list: where it can be read all the same is logged before the write.
 */
export async function writeIamSchema(
	port: IamSchemaPort,
	input: Omit<Parameters<IamSchemaPort['apply']>[0], 'onReconciled'>,
	log: (lines: readonly string[]) => void | Promise<void>,
): Promise<void> {
	if (input.keepDirectHolds === true || !holdsRelationActions(input.schema)) return await port.apply(input)
	await log([REMOVALS_RECORDED])
	await port.apply({
		...input,
		async onReconciled({ relationOnlyRemovals }) {
			if (relationOnlyRemovals !== null && relationOnlyRemovals.length > 0) await log(relationOnlyRemovals.map(removalLine))
		},
	})
}

/** The line before a write that may take actions from grants and policies. */
export const REMOVALS_RECORDED =
	'access: IAM takes the relation-only actions from the grants and policies that name them; its audit log lists each as `iam.grant.revoke` with the reason `action_relation_only`, also one that is not named below'

function removalLine({ kind, id, actions, left }: RelationOnlyRemoval): string {
	const why = `${actions.map((action) => `\`${action}\``).join(', ')}, now held through a relation only`
	if (kind === 'policy') return `access: IAM took from the policy \`${id}\` ${why}`
	return left.length === 0 ? `access: IAM revoked the grant ${id} of ${why}` : `access: IAM took from the grant ${id} ${why}`
}

/** IAM's admin surface at the installation's issuer, with Control's provisioning key. */
export const iamAdminSchema = (options: { readonly origin: string; readonly provisioningKey?: string }): IamSchemaPort => ({
	apply: (input) =>
		reconcileSchema({
			url: options.origin,
			app: input.app,
			schema: input.schema,
			...(input.needsConsent === true ? { needsConsent: true } : {}),
			...(input.returnOrigins === undefined ? {} : { returnOrigins: input.returnOrigins }),
			...(input.keepDirectHolds === true ? { keepDirectHolds: true } : {}),
			...(input.beforePublish === true ? { beforePublish: true } : {}),
			...(options.provisioningKey === undefined ? {} : { adminKey: options.provisioningKey }),
			...(input.onReconciled === undefined ? {} : { onReconciled: input.onReconciled }),
			signal: input.signal,
		}),
})

/** IAM did not answer (no response, a 5xx, a 408 or a 429), as opposed to refusing the schema. */
export const isIamUnavailable = (error: unknown): boolean =>
	!(error instanceof ReconcileSchemaError) || error.status >= 500 || error.status === 408 || error.status === 429
