// What a running installation's IAM is told by the operator's machine: the console and IAM's own vocabulary, and the
// report of the first administrator. A provider brings the hosts, the console's schema (its generated data) and the
// provisioning key, wherever it keeps them. Nothing here logs the key, and the enrollment URL goes to `print` alone.

import { reconcileSchema, ReconcileSchemaError } from '@fabrika/auth'
import type { AppSchema } from '@fabrika/auth-core'
import { IAM_APP_ID, IAM_APP_SCHEMA } from '@fabrika/iam-contract'
import { type FirstAdministratorResult, redactProvisioningKey } from './admin'
import { type PlatformHosts, platformOrigin } from './proxy-manifest'

/** Replace an outstanding enrollment instead of reporting it: the one way a second URL is ever issued. */
export const REISSUE_ENROLLMENT_FLAG = '--reissue'

/** One app's vocabulary for the IAM at `url`, with the origins its sessions may return to. */
export interface PlatformAppRegistration {
	readonly url: string
	readonly app: string
	readonly schema: AppSchema
	readonly returnOrigins?: readonly string[]
	readonly adminKey: string
	readonly signal: AbortSignal
}

export type RegisterPlatformApp = (call: PlatformAppRegistration) => Promise<void>

/**
 * IAM gave no answer at all: the host resolves nowhere, refuses the connection, or completes no TLS. A run that comes
 * before the hosts point anywhere meets this, and names `admin` instead of failing; an answer from IAM (a refused key,
 * any status) is a `ReconcileSchemaError` and always fails.
 */
export class IamUnreachableError extends Error {
	readonly origin: string
	constructor(origin: string, reason: string) {
		super(`IAM at ${origin} gave no answer (${reason})`)
		this.name = 'IamUnreachableError'
		this.origin = origin
	}
}

/** Writes one registration over the network, with no answer told apart from a refusal. */
export const registerPlatformApp: RegisterPlatformApp = async (call) => {
	try {
		await reconcileSchema(call)
	} catch (error) {
		// A refusal carries the answer's own text, which may echo the request's key.
		if (error instanceof ReconcileSchemaError) throw new ReconcileSchemaError(redactProvisioningKey(error.message, call.adminKey), error.status)
		// Only the request itself failing is "no answer"; the error's own message names no credential (the key travels
		// in a header, never in the URL), and the error object is not kept.
		if (call.signal.aborted) throw error
		throw new IamUnreachableError(call.url, error instanceof Error ? error.message : 'the request failed')
	}
}

/**
 * Registers the console (its vocabulary, and the console's origin as the one a session may return to) and IAM's own
 * vocabulary with the installation's IAM. The schema's write is what registers an app, so the return origin travels in
 * the same call.
 */
export async function registerPlatformApps(input: {
	/** What each line starts with: the provider's name. */
	readonly provider: string
	readonly hosts: Pick<PlatformHosts, 'iam' | 'control'>
	readonly console: { readonly id: string; readonly schema: AppSchema }
	readonly provisioningKey: string
	/** `registerPlatformApp` but in a test. */
	readonly register: RegisterPlatformApp
	readonly signal: AbortSignal
	readonly log: (line: string) => void
}): Promise<void> {
	const { provider, hosts, provisioningKey: adminKey, signal, log } = input
	const url = platformOrigin('https', hosts.iam)
	const consoleOrigin = platformOrigin('https', hosts.control)
	await input.register({ url, app: input.console.id, schema: input.console.schema, returnOrigins: [consoleOrigin], adminKey, signal })
	log(`${provider}: registered \`${input.console.id}\` with IAM; its sessions return to ${consoleOrigin}`)
	await input.register({ url, app: IAM_APP_ID, schema: IAM_APP_SCHEMA, adminKey, signal })
	log(`${provider}: registered \`${IAM_APP_ID}\`'s own vocabulary`)
}

/** Says what admitting the first administrator found. The enrollment URL is a credential: printed once, never logged. */
export function reportFirstAdministrator(result: FirstAdministratorResult, output: {
	readonly provider: string
	readonly log: (line: string) => void
	/** stdout, for the command's one piece of data: the enrollment URL, on a line of its own. */
	readonly print: (line: string) => void
}): void {
	const log = (line: string): void => output.log(`${output.provider}: ${line}`)
	log(
		result.principal === 'invited'
			? `created principal ${result.principalId} for ${result.email}`
			: `${result.email} already exists as principal ${result.principalId}`,
	)
	log(result.grant === 'created' ? 'granted the cross-app `admin` role' : 'the cross-app `admin` role was already granted')
	const { enrollment } = result
	if (enrollment.state === 'already-set') log('a password is already set for this principal; no enrollment was issued')
	else if (enrollment.state === 'single-sign-on') log(`this installation offers no password; sign in with single sign-on as ${result.email}`)
	else if (enrollment.state === 'outstanding') {
		log(`an enrollment is already outstanding and was not replaced; ${REISSUE_ENROLLMENT_FLAG} replaces it`)
	} else if (enrollment.state === 'emailed') log(`the enrollment was emailed to ${enrollment.email}, valid until ${expiry(enrollment.expiresAt)}`)
	else {
		log('nothing was emailed: this installation has no mail service. The URL below sets the first password; give it')
		log(`to the administrator yourself. It is a credential: printed once, stored nowhere, valid until ${expiry(enrollment.expiresAt)}.`)
		output.print(enrollment.url)
	}
}

/** An enrollment's expiry (Unix seconds) as Zerops' `admin` states it. */
const expiry = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString()
