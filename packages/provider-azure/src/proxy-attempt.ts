// A namespace proxy's image, from its members to a digest: the build started over the namespace's pinned proxy commit
// with the members' manifest beside it (`proxy-manifest.ts`, `proxy-build.ts`), and followed to its end, each step
// recorded in the namespace's target (ADR-0044) so that a later pass goes on from it.
//
// - **The attempt is the manifest's.** A pass that finds a build of the current manifest in flight starts none; one that
//   finds a build of another manifest starts a new one and cancels the old, best effort: its image would run nowhere.
// - **The archive** is streamed by Control straight into the registry's upload location, which is a credential and stays
//   in this step. The commit and the manifest's sha256 that the upload answers are checked against what was asked.
// - **A schedule is never repeated blindly.** `scheduleRun` takes no idempotency token, and a run names nothing of its
//   request until it pushed. So an attempt is recorded only once the registry named its run; one whose answer was lost
//   may still push an image, under a tag recorded nowhere, and the next pass builds again.
// - **The image is the digest in the run's own output**, found by the attempt's repository and tag. Every application's
//   build may push into that repository (`azure-platform.md`, the run's registry login), so neither a tag nor the
//   repository's content says which image is the proxy's.
//
// `proxy-republish.ts` calls both, and then runs the image (`proxy-app.ts`).

import { sha256Hex } from '@fabrika/auth-core'
import {
	type ProviderDeploymentNamespace,
	ProviderNamespaceError,
	type ProviderNamespaceEvents,
	type ProviderNamespaceMember,
} from '@fabrika/provider-contract'
import type { AcrClient } from './azure/acr'
import type { BlobBlockWriter } from './azure/blob-upload'
import { azureImageTag } from './build'
import type { AzureAppTarget, AzureNamespaceTarget } from './codecs'
import { azureNamespaceFailure, azureNamespaceTargetEnvelope, type AzureProxySource, checkAzureProvisionedNamespace } from './namespace'
import { AZURE_PROXY_MANIFEST_FILE, azureNamespaceProxyBuildRun } from './proxy-build'
import { azureNamespaceProxyManifest } from './proxy-manifest'
import { azureNamespaceResources } from './resources'

/** The stable code of a proxy build that ended without an image, or that the registry no longer knows. */
export const AZURE_PROXY_BUILD_FAILED = 'azureProxyBuild'
/** How long the cancel of a replaced build may take. */
const CANCEL_TIMEOUT_MS = 10_000

/** Control's upload of a public platform commit with one file beside it, as the composition hands it. */
export interface AzureProxySourceUpload {
	upload(input: {
		readonly repository: { readonly owner: string; readonly name: string }
		readonly commitSha: string
		readonly dataFile: { readonly path: string; readonly contents: string }
		readonly parts: BlobBlockWriter
		readonly signal: AbortSignal
	}): Promise<{ readonly commitSha: string; readonly dataFileSha256?: string }>
}

/** What both steps read: the namespace, whose installation it is, and where its progress is recorded. */
export interface AzureProxyStepInput {
	readonly namespace: ProviderDeploymentNamespace
	readonly installation: AzureAppTarget
	readonly proxySource: AzureProxySource
	readonly events: ProviderNamespaceEvents
	readonly signal: AbortSignal
}

export interface AzureProxyBuildInput extends AzureProxyStepInput {
	/** The namespace's members, read under its lease: the manifest is compiled from them. */
	readonly members: readonly ProviderNamespaceMember[]
	readonly clients: {
		readonly acr: Pick<AcrClient, 'sourceUploadUrl' | 'scheduleRun' | 'cancelRun'>
		/** The block writer of one upload location (`blobBlockWriter`). */
		readonly blobWriter: (uploadUrl: string) => BlobBlockWriter
	}
	readonly source: AzureProxySourceUpload
	/** An attempt's token: a lowercase UUID. */
	readonly newToken?: () => string
}

/** The manifest a namespace's proxy is built with, as the archive carries it. */
export const azureProxyManifestFile = (namespaceId: string, members: readonly ProviderNamespaceMember[]): string =>
	`${JSON.stringify(azureNamespaceProxyManifest(namespaceId, members), null, '\t')}\n`

/**
 * Whether the recorded image is of this manifest, with nothing newer in flight. Like the build below, it is matched by
 * the manifest alone: a pin that moves drops the build and the image with it (`withAzureProxyPin`).
 */
export const azureProxyImageCurrent = (target: AzureNamespaceTarget, manifestSha256: string): boolean =>
	target.proxyBuildToken === undefined && target.proxyImageManifestSha256 === manifestSha256

/** Whether the build in flight is of this manifest. */
export const azureProxyBuildCurrent = (target: AzureNamespaceTarget, manifestSha256: string): boolean =>
	target.proxyBuildManifestSha256 === manifestSha256

/** `target` without a proxy build in flight. */
function withoutBuild(target: AzureNamespaceTarget): AzureNamespaceTarget {
	const { proxyBuildToken: _token, proxyBuildManifestSha256: _manifest, proxyRunId: _run, ...rest } = target
	return rest
}

/**
 * `target` pinned to `source`. Another pin drops the build and the image of the old commit, which are known by their
 * manifest alone, so the next pass builds the new commit instead of taking them for current. What is recorded of the
 * revision stays: it serves until the new image has one. The same pin changes nothing.
 */
export function withAzureProxyPin(target: AzureNamespaceTarget, source: AzureProxySource): AzureNamespaceTarget {
	if (target.proxyRepository === source.repository && target.proxyCommitSha === source.commitSha) return target
	const { proxyImageDigest: _digest, proxyImageManifestSha256: _manifest, ...rest } = withoutBuild(target)
	return { ...rest, proxyRepository: source.repository, proxyCommitSha: source.commitSha }
}

/**
 * Starts the build of the namespace's proxy from its pin and its members' manifest, and answers the namespace with the
 * attempt recorded. One whose image or build is of that manifest already is answered as it is.
 */
export async function startAzureProxyBuild(input: AzureProxyBuildInput): Promise<ProviderDeploymentNamespace> {
	const { clients, namespace, signal } = input
	try {
		const stored = checkAzureProvisionedNamespace(namespace, input.installation, input.proxySource)
		const manifest = azureProxyManifestFile(namespace.id, input.members)
		const manifestSha256 = sha256Hex(manifest)
		if (azureProxyImageCurrent(stored, manifestSha256) || azureProxyBuildCurrent(stored, manifestSha256)) return namespace

		await input.events.boundary()
		const buildToken = (input.newToken ?? (() => crypto.randomUUID()))()
		const location = await clients.acr.sourceUploadUrl(signal)
		const [owner = '', name = ''] = stored.proxyRepository.split('/')
		const uploaded = await input.source.upload({
			repository: { owner, name },
			commitSha: stored.proxyCommitSha,
			dataFile: { path: AZURE_PROXY_MANIFEST_FILE, contents: manifest },
			parts: clients.blobWriter(location.uploadUrl),
			signal,
		})
		if (uploaded.commitSha !== stored.proxyCommitSha || uploaded.dataFileSha256 !== manifestSha256) {
			throw new Error("azure: the proxy archive uploaded is not the namespace's pinned commit with this manifest")
		}

		await input.events.boundary()
		const scheduled = await clients.acr.scheduleRun(
			azureNamespaceProxyBuildRun({ namespace, buildToken, sourcePath: location.relativePath }),
			signal,
		)
		if (scheduled === null) {
			throw new ProviderNamespaceError('azure: the registry accepted the proxy build without naming its run', AZURE_PROXY_BUILD_FAILED, true)
		}
		const target: AzureNamespaceTarget = {
			...stored,
			proxyBuildToken: buildToken,
			proxyBuildManifestSha256: manifestSha256,
			proxyRunId: scheduled.runId,
		}
		const recorded = { ...namespace, target: azureNamespaceTargetEnvelope(target) }
		await input.events.checkpoint(recorded)
		// The build it replaces is of an older manifest. Left alone it only costs its minutes.
		if (stored.proxyRunId !== undefined) {
			await clients.acr.cancelRun(stored.proxyRunId, AbortSignal.timeout(CANCEL_TIMEOUT_MS)).catch(() => false)
		}
		return recorded
	} catch (error) {
		throw azureNamespaceFailure(error)
	}
}

export interface AzureProxyBuildFollowInput extends AzureProxyStepInput {
	readonly clients: { readonly acr: Pick<AcrClient, 'getRun'> }
}

/** Where a namespace's proxy build stands: still running, or its image recorded. */
export interface AzureProxyBuildFollowed {
	readonly namespace: ProviderDeploymentNamespace
	readonly state: 'pending' | 'built'
}

/**
 * Reads the proxy build in flight once. Running, it answers `pending`; succeeded, it records the image the run says it
 * pushed under the attempt's tag; ended otherwise or gone, it clears the attempt and throws `AZURE_PROXY_BUILD_FAILED`,
 * not retryable as it is: the next start builds again.
 */
export async function followAzureProxyBuild(input: AzureProxyBuildFollowInput): Promise<AzureProxyBuildFollowed> {
	const { namespace } = input
	try {
		const stored = checkAzureProvisionedNamespace(namespace, input.installation, input.proxySource)
		const { proxyBuildToken, proxyBuildManifestSha256, proxyRunId } = stored
		if (proxyBuildToken === undefined || proxyBuildManifestSha256 === undefined || proxyRunId === undefined) {
			throw new Error("azure: the namespace's proxy has no build started to follow")
		}
		const record = async (target: AzureNamespaceTarget): Promise<ProviderDeploymentNamespace> => {
			const recorded = { ...namespace, target: azureNamespaceTargetEnvelope(target) }
			await input.events.checkpoint(recorded)
			return recorded
		}
		const ended = async (what: string): Promise<never> => {
			await record(withoutBuild(stored))
			throw new ProviderNamespaceError(`azure: the proxy build ${proxyRunId} ${what}`, AZURE_PROXY_BUILD_FAILED, false)
		}

		const run = await input.clients.acr.getRun(proxyRunId, input.signal)
		if (run === null) return await ended('is not one the registry knows any more; reconcile the namespace to build again')
		if (run.state === 'queued' || run.state === 'running') return { namespace, state: 'pending' }
		if (run.state !== 'succeeded') return await ended(`ended as ${run.state}`)
		const { proxyRepository } = azureNamespaceResources(namespace.id, namespace.env)
		const tag = azureImageTag(proxyBuildToken)
		const pushed = run.images.find((image) => image.repository === proxyRepository && image.tag === tag)
		if (pushed === undefined) return await ended(`succeeded and names no image tagged ${tag}`)
		const target = { ...withoutBuild(stored), proxyImageDigest: pushed.digest, proxyImageManifestSha256: proxyBuildManifestSha256 }
		return { namespace: await record(target), state: 'built' }
	} catch (error) {
		throw azureNamespaceFailure(error)
	}
}
