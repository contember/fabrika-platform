import { z, ZodError } from 'zod'
import { ControlApiError, fail } from './api/domain'
import type { Env } from './env'
import { createConnectedRevisionProvisioner } from './revision-source-provisioning'

export const REVISION_PROVISIONING_PATH = '/private/revision-provisioning/enrollRevision'
export type RevisionProvisioningEnv = Pick<
	Env,
	| 'REPOSITORIES'
	| 'FABRIKA_CONTROL_HOSTED_BINDINGS'
	| 'FABRIKA_CONTROL_REVISION_BINDINGS'
	| 'FABRIKA_CONTROL_REVISION_PROVISIONING_KEY'
	| 'FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION'
	| 'FABRIKA_IAM_DATA_PROVISIONING_KEY'
	| 'IAM_DATA_PROVISIONING'
	| 'DELIVERY_SOURCE_COMPILER'
	| 'DELIVERY_SOURCE_REVISION_ENROLLMENT'
>

const callerSchema = z.object({ secret: z.string().min(32).max(4096).regex(/^\S+$/) }).strict()

export async function authenticateRevisionProvisioner(
	env: Pick<RevisionProvisioningEnv, 'FABRIKA_CONTROL_REVISION_PROVISIONING_KEY'>,
	caller: unknown,
): Promise<void> {
	const expected = env.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY
	if (expected === undefined || !callerSchema.safeParse({ secret: expected }).success) fail(503, 'private revision enrollment unavailable')
	const parsed = callerSchema.safeParse(caller)
	if (!parsed.success) fail(401, 'private revision provisioner required')
	const encoder = new TextEncoder()
	const message = encoder.encode('fabrika-control-revision-provisioning-v1')
	const suppliedKey = await crypto.subtle.importKey('raw', encoder.encode(parsed.data.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
	const signature = await crypto.subtle.sign('HMAC', suppliedKey, message)
	const expectedKey = await crypto.subtle.importKey('raw', encoder.encode(expected), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
	if (!await crypto.subtle.verify('HMAC', expectedKey, signature, message)) fail(401, 'private revision provisioner required')
}

export async function enrollPrivateControlRevision(env: RevisionProvisioningEnv, caller: unknown, input: unknown) {
	await authenticateRevisionProvisioner(env, caller)
	return provisionRevision(env, input)
}

function provisionRevision(env: RevisionProvisioningEnv, input: unknown) {
	if (env.IAM_DATA_PROVISIONING === undefined) fail(503, 'IAM revision enrollment unavailable')
	if (env.DELIVERY_SOURCE_COMPILER === undefined || env.DELIVERY_SOURCE_REVISION_ENROLLMENT === undefined) {
		fail(503, 'connected revision compiler and Source enrollment are required')
	}
	if (env.FABRIKA_IAM_DATA_PROVISIONING_KEY === env.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY) {
		fail(503, 'private revision provisioning credentials must be separate')
	}
	return createConnectedRevisionProvisioner({
		repositories: env.REPOSITORIES,
		storage: env.REPOSITORIES.revisionSources,
		compiler: env.DELIVERY_SOURCE_COMPILER,
		source: env.DELIVERY_SOURCE_REVISION_ENROLLMENT,
		iam: env.IAM_DATA_PROVISIONING,
		caller: { registrationId: env.FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION ?? '', secret: env.FABRIKA_IAM_DATA_PROVISIONING_KEY ?? '' },
		hostedBindings: () => env.FABRIKA_CONTROL_HOSTED_BINDINGS,
		dataBindings: () => env.FABRIKA_CONTROL_REVISION_BINDINGS,
	}).enrollRevision(input, AbortSignal.timeout(120000))
}

export async function handlePrivateRevisionProvisioning(request: Request, env: RevisionProvisioningEnv): Promise<Response> {
	const respond = (value: unknown, status: number) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
	try {
		if (new URL(request.url).pathname !== REVISION_PROVISIONING_PATH) return respond({ error: 'not_found' }, 404)
		if (request.method !== 'POST') return respond({ error: 'method_not_allowed' }, 405)
		const secret = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
		// Authenticate before reading attacker-controlled streams or performing registry work.
		await authenticateRevisionProvisioner(env, { secret })
		const receipt = await provisionRevision(env, await readEnrollmentBody(request))
		return respond({ result: receipt }, 200)
	} catch (error) {
		if (error instanceof ControlApiError) return respond({ error: error.type }, error.httpStatus)
		return respond({ error: error instanceof ZodError ? 'invalid_input' : 'unavailable' }, error instanceof ZodError ? 400 : 503)
	}
}

async function readEnrollmentBody(request: Request): Promise<unknown> {
	if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' || request.body === null) {
		fail(400, 'JSON revision evidence required')
	}
	const reader = request.body.getReader()
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', cancel, { once: true })
	let size = 0
	const chunks: Uint8Array[] = []
	try {
		while (true) {
			signal.throwIfAborted()
			const chunk = await reader.read()
			signal.throwIfAborted()
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > 1024 * 1024) fail(413, 'revision enrollment exceeds byte limit')
			chunks.push(chunk.value)
		}
	} finally {
		signal.removeEventListener('abort', cancel)
		void reader.cancel().catch(() => {})
		reader.releaseLock()
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	try {
		const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
		return value
	} catch {
		fail(400, 'invalid revision evidence JSON')
	}
}
