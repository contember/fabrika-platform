// The two calls of Google's IAM the operator's `init` makes: the policy of one service account read, and written with one
// principal let in to use it. The OpenTofu module makes the account, its rights and the pool the principal comes from
// (`tofu/installation/deployer.tf`), and grants nobody the use of it.
//
// The policy is written whole with the `etag` it was read with, so a change somebody else made in between refuses the write
// instead of being lost. Every other role in it is sent back as it was read, conditions among it.
//
// UNVERIFIED, from Google's published reference and never called: both calls, and that a policy with
// conditions is taken back whole: the write names no mask, and the default one is documented as `bindings, etag`, without
// the version.

import { z } from 'zod'
import { IDENTITY_POOL, PROJECT_ID, SERVICE_ACCOUNT } from './forms'
import { googleClient, type GoogleClientOptions } from './rest'

/** Lets its member take tokens of the account it is granted on, from outside Google. */
const IDENTITY_USER = 'roles/iam.workloadIdentityUser'
/** What Google takes as a token's subject. */
const SUBJECT = /^[A-Za-z0-9_:.-]{1,127}$/
/** The version of a policy that may hold conditions; a lower one would answer without them. */
const POLICY_VERSION = 3

const bindingSchema = z.object({ role: z.string(), members: z.array(z.string()).optional() }).passthrough()
const policySchema = z.object({ etag: z.string().min(1), bindings: z.array(bindingSchema).optional() }).passthrough()

/** The principal of a token with `subject` that came in through `pool`. */
export function identityPrincipal(pool: string, subject: string): string {
	if (!IDENTITY_POOL.test(pool) || !SUBJECT.test(subject)) throw new Error('IAM: the pool or the subject is not one this provider names')
	return `principal://iam.googleapis.com/${pool}/subject/${subject}`
}

/**
 * Lets `principal` alone use `account` from outside Google, and answers whom it no longer lets in. Nothing is written when
 * it is so already.
 */
export async function admitIdentity(
	options: GoogleClientOptions,
	{ projectId, account, principal }: { readonly projectId: string; readonly account: string; readonly principal: string },
	signal?: AbortSignal,
): Promise<readonly string[]> {
	if (!PROJECT_ID.test(projectId) || !SERVICE_ACCOUNT.test(account)) throw new Error('IAM: the account is not one this provider names')
	const google = googleClient(options)
	const path = ['projects', projectId, 'serviceAccounts', account]
	// Asked for in the query: for a service account this call takes no body, unlike a project's.
	const query = [['options.requestedPolicyVersion', String(POLICY_VERSION)]] as const
	const read = { method: 'POST', service: 'iam', path, customMethod: 'getIamPolicy', query } as const
	const policy = await google.call('Iam.GetPolicy', read, policySchema, signal)
	const before = policy.bindings ?? []
	const held = before.filter(({ role }) => role === IDENTITY_USER)
	const members = held.flatMap((binding) => binding.members ?? [])
	const [only] = held
	if (held.length === 1 && members.length === 1 && members[0] === principal && only !== undefined && !('condition' in only)) return []
	const bindings = [...before.filter(({ role }) => role !== IDENTITY_USER), { role: IDENTITY_USER, members: [principal] }]
	const write = { method: 'POST', service: 'iam', path, customMethod: 'setIamPolicy' } as const
	await google.call('Iam.SetPolicy', { ...write, body: { policy: { ...policy, version: POLICY_VERSION, bindings } } }, z.object({}), signal)
	return members.filter((member) => member !== principal)
}
