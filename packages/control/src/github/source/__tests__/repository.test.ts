import { afterEach, describe, expect, test } from 'bun:test'
import { mergeTarget } from '../../../approval/request'
import type { GitHubSourceCredentialRequest, GitHubSourceCredentials } from '../../connections/credentials'
import { createGitHubSource, createUnboundGitHubSource } from '..'
import type { SourceBytes } from '../archive'
import { archiveCommitSource } from '../commit-archive'
import { SourceDescriptorMismatch, SourceFailure, SourceRateLimited } from '../failure'
import { GitHubMetadataClient } from '../metadata'
import type { SourceResolveInput } from '../types'
import {
	codeloadUrl,
	type CompareStatus,
	DESCRIPTOR,
	descriptor,
	descriptorSha256,
	file,
	gitFixture,
	handCommitSha,
	handPrefix,
	handSource,
	handTarball,
	link,
	removeFixtureRoots,
	repository,
	runArchive,
	sourceFor,
	uploadUrl,
} from './fixtures'

afterEach(removeFixtureRoots)

describe('the GitHub tarball repository', () => {
	test('resolves a ref to the commit its archive names and checks the descriptor digest, with no rate-limited REST read', async () => {
		const fixture = await gitFixture()
		const metadata: string[] = []
		const downloads: string[] = []
		const source = sourceFor(fixture, {
			onMetadataRequest: (url) => metadata.push(url),
			onDownloadAuthorization: (url) => downloads.push(url),
		})
		expect(
			await source.resolve({
				repository,
				requestedRef: 'refs/heads/main',
				descriptorSha256,
				signal: new AbortController().signal,
			}),
		).toEqual({ commitSha: fixture.commitSha, descriptorSha256 })
		expect(metadata).toEqual([])
		expect(downloads).toEqual(['https://api.github.com/repos/contember/fixture/tarball/refs%2Fheads%2Fmain', codeloadUrl])
	})

	test('an exact commit is resolved once per process for one descriptor digest', async () => {
		const fixture = await gitFixture()
		let downloads = 0
		const source = sourceFor(fixture, { onDownload: () => downloads++ })
		const resolve = () => source.resolve({ repository, requestedRef: fixture.commitSha, descriptorSha256, signal: new AbortController().signal })

		expect(await resolve()).toEqual({ commitSha: fixture.commitSha, descriptorSha256 })
		expect(await resolve()).toEqual({ commitSha: fixture.commitSha, descriptorSha256 })
		expect(downloads).toBe(1)
		await expect(source.resolve({ repository, requestedRef: 'main', descriptorSha256, signal: new AbortController().signal })).resolves
			.toMatchObject({ commitSha: fixture.commitSha })
		expect(downloads).toBe(2)
	})

	test('reads a commit once: every regular file, the wanted ones kept, an oversized one only named', async () => {
		const source = handSource(handTarball([
			file(`${handPrefix}zerops.yaml`, descriptor),
			file(`${handPrefix}fabrika.contract.ts`, 'export const contract = 1\n'),
			file(`${handPrefix}db/migrations/0001.sql`, 'create table notes ();\n'),
			file(`${handPrefix}db/migrations/0002.sql`, 'x'.repeat(64)),
			file(`${handPrefix}README.md`, 'not wanted'),
			link('AGENTS.md', 'README.md'),
		]))

		const summary = await source.read({
			repository,
			ref: handCommitSha,
			expectedCommitSha: handCommitSha,
			collect: { keep: (path) => path !== 'README.md', maxFileBytes: 32, maxBytes: 1024 },
			signal: new AbortController().signal,
		})

		expect(summary.commitSha).toBe(handCommitSha)
		expect([...(summary.files?.paths ?? [])].sort()).toEqual([
			'README.md',
			'db/migrations/0001.sql',
			'db/migrations/0002.sql',
			'fabrika.contract.ts',
			'zerops.yaml',
		])
		expect([...(summary.files?.contents.keys() ?? [])].sort()).toEqual(['db/migrations/0001.sql', 'fabrika.contract.ts', 'zerops.yaml'])
		expect(new TextDecoder().decode(summary.files?.contents.get('fabrika.contract.ts'))).toBe('export const contract = 1\n')
		expect([...(summary.files?.oversized ?? [])]).toEqual(['db/migrations/0002.sql'])
	})

	test('a tarball request GitHub refuses for its rate limit is a rate limit, not an internal failure', async () => {
		const fixture = await gitFixture()
		const source = sourceFor(fixture, {
			redirectResponse: () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1792101600' } }),
		})

		const resolved = source.resolve({ repository, requestedRef: 'main', descriptorSha256, signal: new AbortController().signal })

		await expect(resolved).rejects.toBeInstanceOf(SourceRateLimited)
		await expect(resolved).rejects.toMatchObject({
			code: 'rate_limited',
			stage: 'resolve',
			message: 'GitHub rate limit for anonymous reads reached; resets at 2026-10-15T22:00:00.000Z; connect the GitHub App to avoid it',
		})
	})

	test('mints a repository-scoped token for the bound connection and sends it only to api.github.com', async () => {
		const fixture = await gitFixture()
		const token = 'ghs_private_repository'
		const requests: GitHubSourceCredentialRequest[] = []
		const metadataAuthorizations: Array<string | null> = []
		const downloadAuthorizations: Array<[string, string | null]> = []
		const credentials: GitHubSourceCredentials = {
			repositoryToken: async (input) => {
				requests.push(input)
				return token
			},
			ownerConnectionToken: () => Promise.reject(new Error('a bound read never looks for the owner connection')),
		}
		const source = sourceFor(fixture, {
			credentials,
			onMetadataAuthorization: (value) => metadataAuthorizations.push(value),
			onDownloadAuthorization: (url, value) => downloadAuthorizations.push([new URL(url).host, value]),
		})
		const signal = new AbortController().signal
		const privateBinding = { connectionId: 'connection-1', installationId: 42 }
		await source.resolve({ repository, requestedRef: 'main', privateBinding, descriptorSha256, signal })
		const archived = await runArchive(source, {
			repository,
			commitSha: fixture.commitSha,
			archive: { kind: 'application', privateBinding },
			descriptorSha256,
			signal,
		})

		expect(archived.summary?.commitSha).toBe(fixture.commitSha)
		expect(requests).toEqual([
			{ connectionId: 'connection-1', installationId: 42, repository, signal },
			{ connectionId: 'connection-1', installationId: 42, repository, signal },
		])
		expect(metadataAuthorizations).toEqual([])
		expect(downloadAuthorizations).toEqual([
			['api.github.com', `Bearer ${token}`],
			['codeload.github.com', null],
			['api.github.com', `Bearer ${token}`],
			['codeload.github.com', null],
		])
	})

	test('an unbound read is anonymous when no connection of the owner can read the repository', async () => {
		const fixture = await gitFixture()
		let bound = 0
		const asked: string[] = []
		const authorizations: Array<string | null> = []
		const source = sourceFor(fixture, {
			credentials: {
				repositoryToken: async () => {
					bound++
					return 'unexpected'
				},
				ownerConnectionToken: async (input) => {
					asked.push(`${input.repository.owner}/${input.repository.name}`)
					return undefined
				},
			},
			onMetadataAuthorization: (value) => authorizations.push(value),
			onDownloadAuthorization: (_url, value) => authorizations.push(value),
		})
		const signal = new AbortController().signal
		await source.resolve({ repository, requestedRef: 'main', descriptorSha256, signal })
		expect((await runArchive(source, { repository, commitSha: fixture.commitSha, descriptorSha256, signal })).failure).toBeUndefined()
		expect(
			(await runArchive(source, { repository, commitSha: fixture.commitSha, descriptorSha256, archive: { kind: 'platform' }, signal })).failure,
		).toBeUndefined()
		expect(bound).toBe(0)
		expect(asked).toEqual(['contember/fixture', 'contember/fixture', 'contember/fixture'])
		expect(authorizations.every((value) => value === null)).toBe(true)
	})

	test("an unbound read carries the owner connection's repository token to api.github.com, the tree check included", async () => {
		const fixture = await gitFixture()
		const token = 'ghs_owner_connection'
		const authorizations: Array<[string, string | null]> = []
		const source = sourceFor(fixture, {
			credentials: {
				repositoryToken: () => Promise.reject(new Error('an unbound read names no binding')),
				ownerConnectionToken: async () => token,
			},
			onMetadataAuthorization: (value) => authorizations.push(['metadata', value]),
			onDownloadAuthorization: (url, value) => authorizations.push([new URL(url).host, value]),
		})
		const signal = new AbortController().signal

		await source.resolve({ repository, requestedRef: 'main', descriptorSha256, signal })
		const archived = await runArchive(source, { repository, commitSha: fixture.commitSha, descriptorSha256, archive: { kind: 'platform' }, signal })

		expect(archived.failure).toBeUndefined()
		expect(authorizations).toEqual([
			['api.github.com', `Bearer ${token}`],
			['codeload.github.com', null],
			['metadata', `Bearer ${token}`],
			['metadata', `Bearer ${token}`],
			['api.github.com', `Bearer ${token}`],
			['codeload.github.com', null],
		])
	})

	test("whether a branch holds a commit is asked with the owner connection's token, so GitHub's anonymous limit never applies", async () => {
		const fixture = await gitFixture()
		const token = 'ghs_owner_connection'
		const requests: Array<[string, string | null]> = []
		const signal = new AbortController().signal
		const asked = (compareStatus: 'identical' | 'ahead' | 'behind' | 'diverged') =>
			sourceFor(fixture, {
				credentials: {
					repositoryToken: () => Promise.reject(new Error('an unbound read names no binding')),
					ownerConnectionToken: async () => token,
				},
				compareStatus,
				onMetadataRequest: (url) => requests.push([url, null]),
				onMetadataAuthorization: (value) => {
					const last = requests.at(-1)
					if (last !== undefined) last[1] = value
				},
			}).requestedCommit({ repository, commitSha: fixture.commitSha, mergedInto: 'refs/heads/deploy/prod', signal })

		expect(await asked('behind')).toEqual({ message: 'fixture', merged: true })
		expect(await asked('diverged')).toEqual({ message: 'fixture', merged: false })
		// The branch is compared with the commit, so a commit the branch holds brings no files however far behind it is.
		const compare = `https://api.github.com/repos/contember/fixture/compare/refs/heads/deploy/prod...${fixture.commitSha}?per_page=1`
		const commit = `https://api.github.com/repos/contember/fixture/commits/${fixture.commitSha}`
		expect([...requests].sort(([a], [b]) => a.localeCompare(b))).toEqual([
			[commit, `Bearer ${token}`],
			[commit, `Bearer ${token}`],
			[compare, `Bearer ${token}`],
			[compare, `Bearer ${token}`],
		])
	})

	test('a branch holds a commit only when it is behind or identical with the commit as the merge base', async () => {
		const fixture = await gitFixture()
		const signal = new AbortController().signal
		const merged = async (compareStatus: 'identical' | 'ahead' | 'behind' | 'diverged', compareMergeBase?: string) =>
			(await sourceFor(fixture, { compareStatus, ...(compareMergeBase === undefined ? {} : { compareMergeBase }) }).requestedCommit({
				repository,
				commitSha: fixture.commitSha,
				mergedInto: 'refs/heads/deploy/prod',
				signal,
			})).merged

		expect(await merged('identical')).toBe(true)
		expect(await merged('behind')).toBe(true)
		// The commit is ahead of the branch: the branch does not hold it.
		expect(await merged('ahead')).toBe(false)
		expect(await merged('diverged')).toBe(false)
		// An answer that claims the branch holds the commit but names another merge base is no answer.
		await expect(merged('behind', 'e'.repeat(40))).rejects.toMatchObject({ code: 'archive_rejected' })
	})

	test('a tag named like the merge target branch cannot pass, nor a branch named like a merge target tag', async () => {
		const fixture = await gitFixture()
		const signal = new AbortController().signal
		const merged = async (compareBases: Readonly<Record<string, CompareStatus>>, trigger: string | null) =>
			(await sourceFor(fixture, { compareBases }).requestedCommit({
				repository,
				commitSha: fixture.commitSha,
				mergedInto: mergeTarget({ trigger_ref: trigger }, { default_branch: 'deploy/prod' }),
				signal,
			})).merged

		// The tag `deploy/prod` holds the commit and the branch does not; the short name resolves to the tag, as git's order would.
		const tagHolds = { 'deploy/prod': 'identical', 'refs/tags/deploy/prod': 'identical', 'refs/heads/deploy/prod': 'diverged' } as const
		expect(await merged(tagHolds, 'refs/heads/deploy/prod')).toBe(false)
		expect(await merged(tagHolds, null)).toBe(false)
		expect(await merged(tagHolds, 'refs/heads/release/*')).toBe(false)
		expect(await merged(tagHolds, 'refs/tags/deploy/prod')).toBe(true)
		// The branch holds it and the tag does not; the short name resolves to the branch, as GitHub's compare does.
		const branchHolds = { 'deploy/prod': 'identical', 'refs/heads/deploy/prod': 'identical', 'refs/tags/deploy/prod': 'diverged' } as const
		expect(await merged(branchHolds, 'refs/tags/deploy/prod')).toBe(false)
		expect(await merged(branchHolds, 'refs/heads/deploy/prod')).toBe(true)
	})

	test("reads the repository's default branch through the binding, else the owner's connection", async () => {
		const fixture = await gitFixture()
		const authorizations: Array<string | null> = []
		const source = sourceFor(fixture, {
			credentials: {
				repositoryToken: async () => 'ghs_bound',
				ownerConnectionToken: async () => 'ghs_owner_connection',
			},
			onMetadataAuthorization: (value) => authorizations.push(value),
		})
		const signal = new AbortController().signal
		const commits = archiveCommitSource(source, new GitHubMetadataClient({ fetch: () => Promise.reject(new Error('only the source reads')) }))

		expect(await commits.defaultBranch({ repoUrl: 'github.com/contember/fixture', sourceBinding: { connectionId: 'c', installationId: 1 }, signal }))
			.toBe('trunk')
		expect(await commits.defaultBranch({ repoUrl: 'github.com/contember/fixture', signal })).toBe('trunk')
		expect(authorizations).toEqual(['Bearer ghs_bound', 'Bearer ghs_owner_connection'])
	})

	test("lists a branch's files from one archive pass of the branch, through the binding", async () => {
		const fixture = await gitFixture()
		const authorizations: Array<[string, string | null]> = []
		const source = sourceFor(fixture, {
			credentials: { repositoryToken: async () => 'ghs_bound', ownerConnectionToken: () => Promise.reject(new Error('bound')) },
			onDownloadAuthorization: (url, value) => authorizations.push([url, value]),
		})
		const commits = archiveCommitSource(source, new GitHubMetadataClient({ fetch: () => Promise.reject(new Error('only the archive is read')) }))
		const paths = await commits.branchPaths({
			repoUrl: 'github.com/contember/fixture',
			branch: 'main',
			sourceBinding: { connectionId: 'c', installationId: 1 },
			signal: new AbortController().signal,
		})

		expect(paths.has('zerops.yaml')).toBe(true)
		expect(authorizations[0]).toEqual(['https://api.github.com/repos/contember/fixture/tarball/main', 'Bearer ghs_bound'])
	})

	test('a short name is refused before GitHub is asked', async () => {
		const fixture = await gitFixture()
		let metadata = 0
		const source = sourceFor(fixture, { onMetadataRequest: (url) => url.includes('/compare/') && metadata++ })
		for (const mergedInto of ['deploy/prod', 'heads/deploy/prod', 'refs/heads', 'refs//prod', 'refs/heads/a...b', 'refs/heads/../tags/x']) {
			await expect(source.requestedCommit({ repository, commitSha: fixture.commitSha, mergedInto, signal: new AbortController().signal }))
				.rejects.toMatchObject({ code: 'archive_rejected' })
		}
		expect(metadata).toBe(0)
	})

	test('fails closed without fetching when the bound connection has no credential', async () => {
		const fixture = await gitFixture()
		let metadata = 0
		const source = sourceFor(fixture, {
			credentials: {
				repositoryToken: () => Promise.reject(new SourceFailure('installation_not_found', 'credentials')),
				ownerConnectionToken: () => Promise.reject(new Error('a bound read never looks for the owner connection')),
			},
			onMetadataRequest: () => metadata++,
		})
		await expect(source.resolve({
			repository,
			requestedRef: 'main',
			privateBinding: { connectionId: 'missing', installationId: 42 },
			descriptorSha256,
			signal: new AbortController().signal,
		})).rejects.toMatchObject({ code: 'installation_not_found' })
		expect(metadata).toBe(0)
	})

	test('rejects a resolved commit that is not the expected one', async () => {
		const fixture = await gitFixture()
		await expect(
			sourceFor(fixture).resolve({
				repository,
				requestedRef: 'main',
				expectedCommitSha: 'b'.repeat(40),
				descriptorSha256,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: 'commit_mismatch', stage: 'resolve' })
	})

	test.each([
		{ name: 'a missing descriptor', descriptorFile: [], expected: { code: 'descriptor_missing' } },
		{
			name: 'a drifted descriptor digest',
			descriptorFile: [file(`${handPrefix}zerops.yaml`, 'zerops: drifted\n')],
			expected: { code: 'descriptor_mismatch' },
		},
	])('resolution rejects $name', async ({ descriptorFile, expected }) => {
		const source = handSource(handTarball([...descriptorFile, file(`${handPrefix}README.md`, 'readme')]))
		await expect(
			source.resolve({ repository, requestedRef: 'main', descriptorSha256, signal: new AbortController().signal }),
		).rejects.toMatchObject({ ...expected, stage: 'resolve' })
	})

	test.each([
		{ name: 'the repository reader', resolve: (tarball: SourceBytes) => (input: SourceResolveInput) => handSource(tarball).resolve(input) },
		{
			// What an installation runs: the transport's timeout and failure mapping sit between the reader and the provider.
			name: 'the GitHub source a composition builds',
			resolve: (tarball: SourceBytes) => (input: SourceResolveInput) =>
				createGitHubSource({
					credentials: { repositoryToken: () => Promise.reject(new Error('no credential expected')), ownerConnectionToken: async () => undefined },
					descriptor: DESCRIPTOR,
					isUploadDestination: () => false,
					metadataFetch: () => Promise.reject(new Error('resolve reads no REST metadata')),
					downloadFetch: async (url) =>
						url.startsWith('https://api.github.com/')
							? new Response(null, { status: 302, headers: { location: codeloadUrl } })
							: new Response(Bun.gzipSync(tarball)),
				}).resolve(input),
		},
	])('a drifted descriptor out of $name names the file, the commit and both digests', async ({ resolve }) => {
		const drifted = 'zerops: drifted\n'
		const raised = await resolve(handTarball([file(`${handPrefix}zerops.yaml`, drifted)]))({
			repository,
			requestedRef: 'main',
			descriptorSha256,
			signal: new AbortController().signal,
		}).then(() => undefined, (error: unknown) => error)

		const actualSha256 = new Bun.CryptoHasher('sha256').update(drifted).digest('hex')
		expect(raised).toBeInstanceOf(SourceDescriptorMismatch)
		expect(raised).toMatchObject({
			code: 'descriptor_mismatch',
			stage: 'resolve',
			detail: { path: 'zerops.yaml', commitSha: handCommitSha, expectedSha256: descriptorSha256, actualSha256 },
			message: `source resolve failed (descriptor_mismatch): zerops.yaml at commit ${handCommitSha} has sha256 ${actualSha256}, `
				+ `expected sha256 ${descriptorSha256}`,
		})
	})

	test.each([
		'https://attacker.test/contember/fixture/tar.gz/main',
		'http://codeload.github.com/contember/fixture/tar.gz/main',
		'https://codeload.github.com:8443/contember/fixture/tar.gz/main',
		'https://user@codeload.github.com/contember/fixture/tar.gz/main',
		'/contember/fixture/tar.gz/main',
	])('refuses redirect target %s without naming it', async (location) => {
		const fixture = await gitFixture()
		let downloads = 0
		const source = sourceFor(fixture, { location, onDownload: () => downloads++ })
		const raised = await source
			.archive({ repository, commitSha: fixture.commitSha, descriptorSha256, archive: { kind: 'application' }, signal: new AbortController().signal })
			.then(() => undefined, (error: unknown) => error)

		expect(raised).toMatchObject({ code: 'archive_rejected', stage: 'archive' })
		expect(JSON.stringify(raised)).not.toContain('attacker')
		expect(downloads).toBe(0)
	})

	test('maps an unknown commit to ref_not_found', async () => {
		const fixture = await gitFixture()
		const source = sourceFor(fixture, { redirectResponse: () => new Response(null, { status: 404 }) })
		await expect(
			source.archive({
				repository,
				commitSha: fixture.commitSha,
				descriptorSha256,
				archive: { kind: 'application' },
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: 'ref_not_found', stage: 'archive' })
	})

	test('rejects a commit sha that is not an object id before any request', async () => {
		const fixture = await gitFixture()
		let downloads = 0
		const source = sourceFor(fixture, { onDownload: () => downloads++ })
		await expect(
			source.archive({ repository, commitSha: 'main', descriptorSha256, archive: { kind: 'application' }, signal: new AbortController().signal }),
		).rejects.toMatchObject({ code: 'commit_mismatch', stage: 'archive' })
		expect(downloads).toBe(0)
	})

	test('rejects a descriptor digest that is not a SHA-256 hex value', async () => {
		await expect(
			handSource(handTarball([file(`${handPrefix}zerops.yaml`, descriptor)])).archive({
				repository,
				commitSha: handCommitSha,
				descriptorSha256: 'not-a-digest',
				archive: { kind: 'application' },
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: 'descriptor_mismatch', stage: 'archive' })
	})
})

describe('a repository that binds no descriptor', () => {
	const signal = () => new AbortController().signal
	const unbound = (tarball: SourceBytes) => handSource(tarball, { descriptor: null })

	test('resolves a commit without the root file, and reports no digest', async () => {
		const source = unbound(handTarball([file(`${handPrefix}README.md`, 'readme')]))
		expect(await source.resolve({ repository, requestedRef: 'main', signal: signal() })).toEqual({ commitSha: handCommitSha, descriptorSha256: null })
	})

	test('a zerops.yaml in the commit is an ordinary file it neither hashes nor checks', async () => {
		const source = unbound(handTarball([file(`${handPrefix}zerops.yaml`, 'zerops: anything\n'), file(`${handPrefix}README.md`, 'readme')]))
		const archive = await source.archive({ repository, commitSha: handCommitSha, archive: { kind: 'application' }, signal: signal() })
		await archive.body.pipeTo(new WritableStream())
		expect(await archive.completed).toMatchObject({ commitSha: handCommitSha, descriptorSha256: null })
	})

	test('a digest handed to it is refused at either stage before anything is read', async () => {
		let downloads = 0
		const source = handSource(handTarball([file(`${handPrefix}README.md`, 'readme')]), { descriptor: null, onDownload: () => downloads++ })
		await expect(source.resolve({ repository, requestedRef: 'main', descriptorSha256, signal: signal() })).rejects.toMatchObject({
			code: 'descriptor_mismatch',
			stage: 'resolve',
		})
		await expect(
			source.archive({ repository, commitSha: handCommitSha, descriptorSha256, archive: { kind: 'application' }, signal: signal() }),
		).rejects.toMatchObject({ code: 'descriptor_mismatch', stage: 'archive' })
		expect(downloads).toBe(0)
	})

	test('a repository that binds one refuses a request without its digest', async () => {
		const source = handSource(handTarball([file(`${handPrefix}zerops.yaml`, descriptor)]))
		await expect(source.resolve({ repository, requestedRef: 'main', signal: signal() })).rejects.toMatchObject({
			code: 'descriptor_mismatch',
			stage: 'resolve',
		})
		await expect(source.archive({ repository, commitSha: handCommitSha, archive: { kind: 'application' }, signal: signal() })).rejects
			.toMatchObject({ code: 'descriptor_mismatch', stage: 'archive' })
	})

	test('the unbound source a composition builds resolves and uploads with no digest in or out', async () => {
		const tarball = handTarball([file(`${handPrefix}README.md`, 'readme')])
		const uploads: number[] = []
		const source = createUnboundGitHubSource({
			credentials: { repositoryToken: () => Promise.reject(new Error('no credential expected')), ownerConnectionToken: async () => undefined },
			isUploadDestination: (url) => url === uploadUrl,
			metadataFetch: () => Promise.reject(new Error('resolve reads no REST metadata')),
			downloadFetch: async (url) =>
				url.startsWith('https://api.github.com/')
					? new Response(null, { status: 302, headers: { location: codeloadUrl } })
					: new Response(Bun.gzipSync(tarball)),
			uploadFetch: async (_input, init) => {
				uploads.push((await new Response(init.body).arrayBuffer()).byteLength)
				return new Response(null, { status: 200 })
			},
		})
		expect(await source.resolve({ repository, requestedRef: 'main', signal: signal() })).toEqual({ commitSha: handCommitSha })
		const uploaded = await source.upload({ repository, commitSha: handCommitSha, archive: { kind: 'application' }, uploadUrl, signal: signal() })
		expect(uploaded).toEqual({ commitSha: handCommitSha, entryCount: expect.any(Number), expandedBytes: expect.any(Number) })
		expect(Object.hasOwn(uploaded, 'descriptorSha256')).toBe(false)
		expect(uploads).toHaveLength(1)
	})
})
