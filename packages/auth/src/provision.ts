// Deploy-time schema reconcile — authz-vocabulary as code.
//
// Each app OWNS its authz vocabulary (scope dimensions, action catalog, roles) and declares it
// in its own code as an `AppSchema`. At deploy time the app reconciles that declaration into
// IAM by PUTting it to the idempotent admin endpoint `PUT /admin/apps/:app/schema`, so the
// IAM Worker's DB always mirrors what the app actually checks at runtime. An app's FIRST schema
// reconcile is also how it REGISTERS itself in IAM's app registry.
//
// The same deploy step optionally projects the app's RETURN ORIGINS (ADR-0022) — see
// `returnOrigins` below. That is a SECOND call to a different endpoint, deliberately: the schema is
// vocabulary the application declares, a return origin is a fact the control plane knows, and the
// two must never travel in one body.
//
// This is a DEPLOY/OPERATOR helper, NOT a runtime one: it talks HTTP to the admin origin (not the
// `IAM` service binding) and authenticates with an IAM-issued `px_` ADMIN key as a bearer —
// reconcile is a privileged admin operation. Call it from a deploy step / provisioning script,
// never from request handling.
//
// Idempotent: the endpoint upserts scopes/actions/origin='app' roles and deletes app-origin rows
// absent from the body; origin='custom' policies are never touched. Re-running is safe, and so is
// re-sending the same return-origin set.

import { type AppSchema, relationOnlyActions, SCHEMA_BEFORE_PUBLISH_PARAMETER } from '@fabrika/auth-core'
import { z } from 'zod'

/** Actions IAM took from one stored grant or custom policy, because the schema now holds them through a relation only. */
export interface RelationOnlyRemoval {
	/** A grant, by its id, or a custom policy, by its key. */
	readonly kind: 'grant' | 'policy'
	readonly id: string
	/** The actions taken away, and what the grant or policy still names; a grant left naming nothing is deleted. */
	readonly actions: readonly string[]
	readonly left: readonly string[]
}

/** What a reconcile changed beyond the vocabulary itself. */
export interface ReconciledSchema {
	/**
	 * Null when IAM stored the schema and its answer cannot be read: what it took is then in its audit log only, under
	 * `iam.grant.revoke` with the reason `action_relation_only`, because repeating the write finds nothing left to take.
	 */
	readonly relationOnlyRemovals: readonly RelationOnlyRemoval[] | null
}

/** The part of IAM's answer read here; IAM leaves the field out when it took nothing. */
const reconciledSchema = z.object({
	relationOnlyRemovals: z.array(z.object({
		kind: z.enum(['grant', 'policy']),
		id: z.string(),
		actions: z.array(z.string()),
		left: z.array(z.string()),
	})).default([]),
})

const adminErrorSchema = z.object({
	error: z.union([z.string(), z.object({ message: z.string() }).transform(value => value.message)]),
})

export interface ReconcileSchemaOptions {
	/** The IAM Worker's admin origin, e.g. `https://iam.example.com` (trailing slash ok). */
	url: string
	/** The app id; its FIRST reconcile registers it in IAM's app registry. */
	app: string
	/** The app's declared vocabulary. */
	schema: AppSchema
	/**
	 * Refuse an IAM that does not know actions an agent's grant has to name (ADR-0109), before a version that declares one.
	 * A schema that marks an action says so itself: IAM then gets it as `{ needs, schema }`, which an IAM from before the
	 * mark does not read as a schema. Sent plainly, it would be stored without the mark or without the action.
	 */
	needsConsent?: boolean
	/**
	 * Every origin IAM may hand this app a session at (ADR-0022), as known by the CONTROL PLANE.
	 *
	 * Omit to leave the registry alone; a supplied set REPLACES it, so it must be the complete set for
	 * the app and not just the environment being deployed. It is NEVER read off the `AppSchema`: an app
	 * that could name its own return origin could name any origin, which is the thing the registry
	 * exists to prevent. An empty array is a caller error: an app is never un-registered by having
	 * nothing to send.
	 */
	returnOrigins?: readonly string[]
	/**
	 * Leave stored grants and policies that name an action the schema holds through a relation only: they give nothing
	 * meanwhile, and count again once a schema declares the action ordinary. For a version whose deploy may still return
	 * to the one before it; a later write without this takes them away.
	 */
	keepDirectHolds?: boolean
	/**
	 * An IAM-issued `px_` ADMIN key, sent as `Authorization: Bearer`. Effectively required: IAM's
	 * `/admin/*` accepts only a bearer and refuses a credential-less call in every environment.
	 */
	adminKey?: string
	/**
	 * The write goes ahead of a version's publish, with what the version takes away: IAM keeps the app's workload and
	 * membership transport keys that `schema` does not need, since the version to come may. The whole schema follows
	 * without it and takes away what is needed no more.
	 */
	beforePublish?: boolean
	/**
	 * Told what IAM took from stored grants once it holds the schema, before the origins are registered: a registration
	 * that fails is repeated with the schema, and IAM then has nothing left to take.
	 */
	onReconciled?: (reconciled: ReconciledSchema) => void | Promise<void>
	/** Cancels the in-flight request when schema reconciliation belongs to a deploy lifecycle. */
	signal?: AbortSignal
}

/** Thrown when the admin endpoint rejects the reconcile; `status` is the HTTP status. */
export class ReconcileSchemaError extends Error {
	constructor(message: string, readonly status: number) {
		super(message)
		this.name = 'ReconcileSchemaError'
	}
}

/**
 * Pull a human-readable message out of an admin failure body. REST answers `{ error: "…" }`;
 * `/admin/rpc` answers `{ error: { type, message } }`. Null when neither shape is present.
 */
function errorMessage(value: unknown): string | null {
	const result = adminErrorSchema.safeParse(value)
	return result.success ? result.data.error : null
}

/**
 * Reconcile one app's declared `AppSchema` into IAM (idempotent), then — when `returnOrigins` is
 * supplied — project that set into IAM's return-origin registry. Resolves on success; throws
 * `ReconcileSchemaError` on a non-2xx response, or `Error` on a half-set service token.
 */
export async function reconcileSchema(options: ReconcileSchemaOptions): Promise<void> {
	const { url, app, schema, needsConsent, returnOrigins, keepDirectHolds, beforePublish, adminKey, onReconciled, signal } = options

	if (returnOrigins !== undefined && returnOrigins.length === 0) {
		throw new Error('reconcileSchema: returnOrigins must not be empty — omit it to leave the registry untouched')
	}

	const headers: Record<string, string> = { 'content-type': 'application/json' }
	if (adminKey !== undefined) {
		headers['authorization'] = `Bearer ${adminKey}`
	}

	// Trim a trailing slash so `${base}${path}` never doubles up.
	const base = url.replace(/\/+$/, '')
	const schemaPath = `/admin/apps/${encodeURIComponent(app)}/schema`
	const byName = needsConsent === true || (schema.consentActions ?? []).length > 0
	const query = new URLSearchParams({
		...(keepDirectHolds === true ? { directHolds: 'keep' } : {}),
		...(beforePublish === true ? { [SCHEMA_BEFORE_PUBLISH_PARAMETER]: '1' } : {}),
	})
	const response = await fetch(`${base}${schemaPath}${query.size === 0 ? '' : `?${query}`}`, {
		method: 'PUT',
		headers,
		body: JSON.stringify(byName ? { needs: ['consent'], schema } : schema),
		signal,
		// The admin bearer and the body must never reach a redirect target; a 3xx is not ok below.
		redirect: 'manual',
	})
	if (!response.ok) {
		const hint = byName && response.status === 400 ? " (an IAM from before `consent: 'explicit'` answers this too: upgrade it first)" : ''
		throw new ReconcileSchemaError(`PUT /admin/apps/${app}/schema failed (${response.status}): ${await detail(response)}${hint}`, response.status)
	}

	// Only a schema with such an action takes anything, so the answer to any other says nothing worth failing to read.
	const takes = keepDirectHolds !== true && relationOnlyActions(schema).length > 0
	const answer = takes ? reconciledSchema.safeParse(await response.json().catch(() => null)) : null
	await onReconciled?.({ relationOnlyRemovals: answer === null ? [] : answer.success ? answer.data.relationOnlyRemovals : null })

	if (returnOrigins === undefined) {
		return
	}

	// Second call, second endpoint, and it runs SECOND on purpose: `apps.setReturnOrigins` answers 404
	// for an app IAM has never heard of, and the schema PUT above is what registers it.
	const registration = await fetch(`${base}/admin/rpc`, {
		method: 'POST',
		headers,
		body: JSON.stringify({ method: 'apps.setReturnOrigins', input: { app, origins: [...returnOrigins] } }),
		signal,
		redirect: 'manual',
	})
	const failure = registration.ok ? await rpcError(registration) : await detail(registration)
	if (failure !== null) {
		throw new ReconcileSchemaError(
			`apps.setReturnOrigins for ${app} failed (${registration.status}): ${failure}`,
			registration.status,
		)
	}
}

/** The admin API's own message for a failed response, falling back to the status text. */
async function detail(response: Response): Promise<string> {
	const payload: unknown = await response.json().catch(() => null)
	return errorMessage(payload) ?? response.statusText
}

/**
 * A single `/admin/rpc` call maps its error onto the HTTP status, so a 2xx is already success. Read
 * the envelope anyway: a body carrying `error` at 200 means the call was answered in a shape this
 * caller did not ask for (a batch, say), and treating it as success would report a registration that
 * never happened. Null when the envelope is clean.
 */
async function rpcError(response: Response): Promise<string | null> {
	const payload: unknown = await response.json().catch(() => null)
	return errorMessage(payload)
}
