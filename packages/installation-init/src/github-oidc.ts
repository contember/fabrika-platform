// How a cloud tells the sidecar's workflow from every other GitHub Actions job (GitHub's OIDC tokens): by GitHub's own
// numeric ids of the repository's owner and of the repository, and by the Environment the job runs in. A renamed or
// deleted repository's name can be taken by someone else, and its ids cannot. The repository's `sub` is customized to
// those claims, and the cloud's side compares it whole.
//
// UNVERIFIED: `actions/oidc/customization/sub` and the exact `sub` GitHub then issues for a job in an Environment follow
// GitHub's documentation; no token was read.

import { capture, run } from './shell'

/** The claims the repository's `sub` is customized to, in order. */
export const GITHUB_SUBJECT_CLAIMS: readonly string[] = ['repository_owner_id', 'repository_id', 'context']

export const GITHUB_REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/
const GITHUB_ID = /^[1-9]\d{0,19}$/
const ENVIRONMENT = /^[A-Za-z0-9._-]{1,64}$/

/** GitHub's ids of a repository's owner and of the repository. */
export interface GithubRepositoryIds {
	readonly ownerId: string
	readonly repositoryId: string
}

/** The `sub` of a job of the repository that runs in `environment`, once customized. An id or a name of another form is refused. */
export function githubJobSubject({ ownerId, repositoryId }: GithubRepositoryIds, environment: string): string {
	if (!GITHUB_ID.test(ownerId) || !GITHUB_ID.test(repositoryId)) throw new Error("GitHub's ids are not numbers")
	if (!ENVIRONMENT.test(environment)) throw new Error('the GitHub Environment is not a name of letters, digits, ., _ and -')
	return `repository_owner_id:${ownerId}:repository_id:${repositoryId}:environment:${environment}`
}

/** The ids of `repo`, through `gh`. */
export async function githubRepositoryIds(repo: string): Promise<GithubRepositoryIds> {
	const answer = await capture({ command: 'gh', args: ['api', `repos/${repo}`, '--jq', '[.owner.id, .id] | @tsv'], cwd: process.cwd() })
	const [ownerId = '', repositoryId = ''] = answer.trim().split('\t')
	if (!GITHUB_ID.test(ownerId) || !GITHUB_ID.test(repositoryId)) throw new Error(`GitHub named no ids for ${repo}`)
	return { ownerId, repositoryId }
}

/** Customizes the `sub` of the repository's OIDC tokens to `claims`, through `gh`. */
export const setGithubSubjectClaims = (repo: string, claims: readonly string[] = GITHUB_SUBJECT_CLAIMS): Promise<void> =>
	run({
		command: 'gh',
		args: ['api', '-X', 'PUT', `repos/${repo}/actions/oidc/customization/sub`, '--input', '-'],
		cwd: process.cwd(),
		stdin: JSON.stringify({ use_default: false, include_claim_keys: [...claims] }),
	})
