// The subject a cloud compares: exactly the ids and the Environment, and nothing that could name another job.

import { expect, test } from 'bun:test'
import { GITHUB_SUBJECT_CLAIMS, githubJobSubject } from '../github-oidc'

const IDS = { ownerId: '7654321', repositoryId: '123456789' }

test('the subject holds the claims the repository is customized to, in their order', () => {
	expect(GITHUB_SUBJECT_CLAIMS).toEqual(['repository_owner_id', 'repository_id', 'context'])
	expect(githubJobSubject(IDS, 'production')).toBe('repository_owner_id:7654321:repository_id:123456789:environment:production')
})

test('an id that is no number and a name with a separator are refused', () => {
	for (const ids of [{ ...IDS, ownerId: 'contember' }, { ...IDS, repositoryId: '' }, { ...IDS, repositoryId: '1:environment:x' }]) {
		expect(() => githubJobSubject(ids, 'production')).toThrow('not numbers')
	}
	for (const environment of ['', 'production:ref:x', 'a b']) expect(() => githubJobSubject(IDS, environment)).toThrow('not a name')
})
