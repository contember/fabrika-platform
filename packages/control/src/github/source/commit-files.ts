// The files of one exact commit, read through the GitHub API: the tree once, then each file Control asks for.
// Runtime-neutral, so both compositions read a run's snapshot with it (ADR-0050).

import type { ProviderSourceBinding } from '@fabrika/provider-contract'
import type { GitHubSourceCredentials } from '../connections/credentials'
import { parseGitHubRepo } from '../triggers/push-event'
import { SourceFailure } from './failure'
import type { GitHubMetadataClient } from './metadata'
import type { SourceRepository } from './types'

export interface CommitFilesInput {
	/** The registry's `github.com/<owner>/<repo>`. */
	readonly repoUrl: string
	readonly commitSha: string
	/** Absent for a public repository (ADR-0029). */
	readonly sourceBinding?: ProviderSourceBinding
	/** The files the caller expects to read. A source that reads the whole commit at once keeps these in memory. */
	readonly wanted?: (path: string) => boolean
	readonly signal: AbortSignal
}

/** One commit's regular files: which exist, and the text of one. */
export interface CommitFiles {
	/** Repository-relative paths of every regular file at the commit. */
	readonly paths: ReadonlySet<string>
	/** The file's text, refused over `maxBytes` or when it is not UTF-8. */
	read(path: string, maxBytes: number): Promise<string>
}

/** A commit a non-person asks to deploy to a protected environment (ADR-0050 §4). */
export interface RequestedCommitInput {
	readonly repoUrl: string
	readonly commitSha: string
	/** Absent for a public repository (ADR-0029). */
	readonly sourceBinding?: ProviderSourceBinding
	/** The full ref (`refs/heads/…`, `refs/tags/…`) that must hold the commit; null when any commit may be asked for. */
	readonly mergedInto: string | null
	readonly signal: AbortSignal
}

/** The requested commit's message, and whether `mergedInto` holds it (null when none was named). */
export interface RequestedCommit {
	readonly message: string
	readonly merged: boolean | null
}

/** What one anonymous read of a repository answered: GitHub hides a private repository as a 404, as it does a missing one. */
export type AnonymousReadability = 'readable' | 'unreadable' | 'unknown'

export interface CommitSource {
	open(input: CommitFilesInput): Promise<CommitFiles>
	/**
	 * Whether a caller without a token can read the repository: one resolution of its `HEAD`, the request a public
	 * deploy's source resolution makes first. Only a 404 is `unreadable`; any other failure is `unknown`, not a verdict.
	 */
	anonymousReadability(input: { readonly repoUrl: string; readonly signal: AbortSignal }): Promise<AnonymousReadability>
	/** The requested commit, read through the same credentials as its files; a failure is a `SourceFailure`. */
	requestedCommit(input: RequestedCommitInput): Promise<RequestedCommit>
	/** The repository's default branch, read through the same credentials as its files; a failure is a `SourceFailure`. */
	defaultBranch(input: DefaultBranchInput): Promise<string>
	/** Every regular file at the head of a branch, read through the same credentials; a failure is a `SourceFailure`. */
	branchPaths(input: BranchPathsInput): Promise<ReadonlySet<string>>
	/** The commit a branch points at now, read through the same credentials; a failure is a `SourceFailure`. */
	branchHead(input: BranchPathsInput): Promise<string>
}

export interface BranchPathsInput extends DefaultBranchInput {
	readonly branch: string
}

export interface DefaultBranchInput {
	readonly repoUrl: string
	/** Absent for a repository without a binding, read through its owner's connection or anonymously (ADR-0029). */
	readonly sourceBinding?: ProviderSourceBinding
	readonly signal: AbortSignal
}

/** A commit's files through one connection's repository token, minted once per opened commit. */
export function gitHubCommitSource(metadata: GitHubMetadataClient, credentials: GitHubSourceCredentials): CommitSource {
	return {
		async open(input) {
			const repository = repositoryOf(input.repoUrl)
			const token = await tokenFor(credentials, repository, input)
			const paths = await metadata.commitFiles(repository, input.commitSha, token, input.signal, 'resolve')
			return {
				paths,
				async read(path, maxBytes) {
					const bytes = await metadata.readFileAtCommit(repository, path, maxBytes, input.commitSha, token, input.signal, 'resolve')
					try {
						return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
					} catch {
						throw new SourceFailure('archive_rejected', 'resolve')
					}
				},
			}
		},
		anonymousReadability: (input) => anonymousReadability(metadata, input),
		async requestedCommit(input) {
			const repository = repositoryOf(input.repoUrl)
			return await readRequestedCommit(metadata, repository, await tokenFor(credentials, repository, input), input)
		},
		async defaultBranch(input) {
			const repository = repositoryOf(input.repoUrl)
			return await metadata.defaultBranch(repository, await tokenFor(credentials, repository, input), input.signal)
		},
		async branchPaths(input) {
			const repository = repositoryOf(input.repoUrl)
			const token = await tokenFor(credentials, repository, input)
			const commitSha = await metadata.commit(repository, input.branch, token, input.signal, 'resolve')
			return await metadata.commitFiles(repository, commitSha, token, input.signal, 'resolve')
		},
		async branchHead(input) {
			const repository = repositoryOf(input.repoUrl)
			return await metadata.branchHead(repository, input.branch, await tokenFor(credentials, repository, input), input.signal)
		},
	}
}

/** A bound read names its one connection; an unbound one asks for the owner's connection, else reads anonymously. */
async function tokenFor(
	credentials: GitHubSourceCredentials,
	repository: SourceRepository,
	input: { readonly sourceBinding?: ProviderSourceBinding; readonly signal: AbortSignal },
): Promise<string | undefined> {
	const binding = input.sourceBinding
	return binding === undefined
		? await credentials.ownerConnectionToken({ repository, signal: input.signal })
		: await credentials.repositoryToken({
			connectionId: binding.connectionId,
			installationId: binding.installationId,
			repository,
			signal: input.signal,
		})
}

/** A requested commit's message, and whether the branch that must hold it does: one compare beside the commit read. */
export async function readRequestedCommit(
	metadata: GitHubMetadataClient,
	repository: SourceRepository,
	token: string | undefined,
	input: Pick<RequestedCommitInput, 'commitSha' | 'mergedInto' | 'signal'>,
): Promise<RequestedCommit> {
	if (input.mergedInto === null) return { message: await metadata.commitMessage(repository, input.commitSha, token, input.signal), merged: null }
	const [message, merged] = await Promise.all([
		metadata.commitMessage(repository, input.commitSha, token, input.signal),
		metadata.reachableFrom(repository, input.commitSha, input.mergedInto, token, input.signal),
	])
	return { message, merged }
}

/** One resolution of `HEAD` without a token: only a 404 is a verdict, because GitHub hides a private repository so. */
export async function anonymousReadability(
	metadata: GitHubMetadataClient,
	input: { readonly repoUrl: string; readonly signal: AbortSignal },
): Promise<AnonymousReadability> {
	try {
		await metadata.commit(repositoryOf(input.repoUrl), 'HEAD', undefined, input.signal, 'resolve')
		return 'readable'
	} catch (error) {
		return error instanceof SourceFailure && error.code === 'ref_not_found' ? 'unreadable' : 'unknown'
	}
}

export function repositoryOf(repoUrl: string): SourceRepository {
	const parsed = parseGitHubRepo(repoUrl)
	if (parsed === null) throw new SourceFailure('invalid_request', 'resolve')
	return { owner: parsed.owner, name: parsed.repo }
}
