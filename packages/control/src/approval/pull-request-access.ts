// The console page of a pull request head's access check: the result the check posted, read back by whoever may read
// the environment's deploys. Information only; the deploy of the merge is classified and approved on its own.

import type { AuthContext } from '@fabrika/auth'
import { CONTROL_ACTIONS, type PullRequestAccessDto, type PullRequestAccessInput, type PullRequestAccessResultDto } from '@fabrika/control-contract'
import { z } from 'zod'
import { fail } from '../api/domain'
import { canAtCoordinates } from '../api/runs'
import type { ControlRepositories } from '../db'
import { changeSchema } from './publish'

const resultSchema: z.ZodType<PullRequestAccessResultDto, z.ZodTypeDef, unknown> = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('classified'),
		outcome: z.enum(['none', 'no-widening', 'widening']),
		changes: z.array(changeSchema),
		candidateDigest: z.string().min(1),
		baselineRunId: z.string().min(1).nullable(),
		protected: z.boolean(),
		waits: z.boolean(),
		deployedByMerge: z.boolean(),
	}).strict(),
	z.object({ kind: z.literal('refused'), reason: z.string() }).strict(),
])

export const parsePullRequestResult = (raw: string): PullRequestAccessResultDto => resultSchema.parse(JSON.parse(raw))

/** The check GitHub shows for the head on the environment; a caller without `deploy.read` there gets the same 404. */
export async function getPullRequestAccessUseCase(
	c: { readonly repositories: Pick<ControlRepositories, 'pullRequestAccessChecks'>; readonly auth: AuthContext },
	input: PullRequestAccessInput,
): Promise<PullRequestAccessDto> {
	const notFound = () => fail(404, 'access check not found')
	if (!canAtCoordinates(c.auth, CONTROL_ACTIONS.DEPLOY_READ, input.appId, input.env)) return notFound()
	const checks = c.repositories.pullRequestAccessChecks
	const row = await checks.latestPosted(input.appId, input.env, input.headSha)
	if (row === null) return notFound()
	const stored = await checks.result(row)
	return {
		appId: row.app_id,
		env: row.env,
		headSha: row.head_sha,
		pullNumber: row.pull_number,
		checkedAt: row.created_at,
		baselineDigest: row.baseline_digest,
		result: stored === null ? null : parsePullRequestResult(stored),
	}
}
