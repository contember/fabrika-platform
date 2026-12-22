// One build of a namespace's proxy, started and followed, each step recorded in the namespace's target before the next
// (ADR-0044), so whoever holds the namespace next goes on from what is recorded. The AWS provider's `proxy-attempt.ts` is
// its model.
//
// - An attempt is told by its inputs (`gcpProxyBuildInputs`): the pin, the manifest of the current members and the
//   ranges Caddy trusts. Any of them changed is a new attempt, and an image of the current ones needs none.
// - `startGcpProxyBuild` records a new token and the inputs, uploads the pinned commit with the manifest, creates the
//   build and records its id. An attempt found without an id is looked for by its tag first. When none shows, a new one
//   is started under a new token: Cloud Build has no idempotency token, so the old build may still exist and run to its
//   end, and its image, which nothing records, runs nowhere.
// - A build whose inputs are no longer the current ones is cancelled, best effort: nothing would run its image.
// - `followGcpProxyBuild` reads the build once. An image is recorded with the inputs it was built from; a build that
//   ended without one clears the attempt and fails with `GCP_PROXY_BUILD_FAILED`, so the next start builds again.
//
// Nothing calls these yet: `republish`, which will, and the write of the proxy's objects (`proxy.ts`) are the next part.

import {
	type ProviderDeploymentNamespace,
	ProviderNamespaceError,
	type ProviderNamespaceEvents,
	type ProviderNamespaceMember,
} from '@fabrika/provider-contract'
import { type GcpBuildInput, gcpBuildTag, gcpBuiltImage, gcpImageRepository, startGcpBuild } from './build'
import type { GcpAppTarget, GcpNamespaceTarget } from './codecs'
import { type CloudBuild, type CloudBuildClient, isUncertainCreate } from './google/cloud-build'
import { gcpProxySourceObject, type StoragePartWriter } from './google/storage'
import { checkGcpProvisionedTarget, gcpNamespaceFailure, gcpNamespaceTargetEnvelope, type GcpProxySource } from './namespace'
import { GCP_PROXY_MANIFEST_PATH, gcpProxyBuildRequest } from './proxy-build'
import { gcpNamespaceProxyManifest } from './proxy-manifest'
import { gcpProxyImage } from './resources'

/** The code of a proxy build that ended without an image, or that Cloud Build no longer knows. */
export const GCP_PROXY_BUILD_FAILED = 'gcpProxyBuild'
/** The code of a start whose create may have made a build: the next one looks for it. */
export const GCP_PROXY_BUILD_UNKNOWN = 'gcpProxyBuildUnknown'
/** How long the cancel of a build nobody waits for may take. */
const CANCEL_TIMEOUT_MS = 10_000

/** Control's upload of a public platform commit with one data file, as the composition hands it. */
export interface GcpProxySourceUpload {
	upload(input: {
		readonly repository: { readonly owner: string; readonly name: string }
		readonly commitSha: string
		readonly dataFile: { readonly path: string; readonly contents: string }
		readonly parts: StoragePartWriter
		readonly signal: AbortSignal
	}): Promise<{ readonly commitSha: string; readonly dataFileSha256?: string }>
}

/** What a proxy's build is started with: Control's configuration and calls. */
export interface GcpProxyBuildContext {
	readonly installation: GcpAppTarget
	readonly proxySource: GcpProxySource
	readonly build: Pick<GcpBuildInput, 'serviceAccount' | 'logsBucket'>
	/** `gcpTrustedProxies` of the installation's balancer. */
	readonly trustedProxies: string
	readonly builds: Pick<CloudBuildClient, 'createBuild' | 'findBuilds' | 'getBuild' | 'cancelBuild'>
	/** The part writer of an object in the sources bucket. */
	readonly sourceWriter: (name: string) => StoragePartWriter
	readonly source: GcpProxySourceUpload
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
	/** An attempt's token: a lowercase UUID. */
	readonly newToken?: () => string
}

export interface GcpProxyBuildAttemptInput {
	readonly namespace: ProviderDeploymentNamespace
	/** The namespace's members, read under its lease: the manifest is compiled from them. */
	readonly members: readonly ProviderNamespaceMember[]
	readonly events: ProviderNamespaceEvents
	readonly signal: AbortSignal
}

const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex')

/** The manifest the namespace's proxy is built with, as the archive carries it. */
export function gcpProxyManifestFile(
	namespace: Pick<ProviderDeploymentNamespace, 'id' | 'env'>,
	members: readonly ProviderNamespaceMember[],
): string {
	return `${JSON.stringify(gcpNamespaceProxyManifest(namespace, members), null, '\t')}\n`
}

/** The digest of all that decides a proxy's image: its pin, its manifest and the ranges it trusts. */
export function gcpProxyBuildInputs(
	pin: Pick<GcpNamespaceTarget, 'proxyRepository' | 'proxyCommitSha'>,
	manifest: string,
	trustedProxies: string,
): string {
	return sha256(JSON.stringify([pin.proxyRepository, pin.proxyCommitSha, manifest, trustedProxies]))
}

/** `target` without a build in flight. */
function withoutBuild(target: GcpNamespaceTarget): GcpNamespaceTarget {
	const { proxyBuildToken: _token, proxyBuildInputs: _inputs, proxyBuildId: _id, ...rest } = target
	return rest
}

/** Writes targets of one namespace to Control, keeping the last. */
function recorder(input: Pick<GcpProxyBuildAttemptInput, 'namespace' | 'events'>) {
	let { namespace } = input
	return {
		current: () => namespace,
		record: async (target: GcpNamespaceTarget): Promise<ProviderDeploymentNamespace> => {
			namespace = { ...namespace, target: gcpNamespaceTargetEnvelope(target) }
			await input.events.checkpoint(namespace)
			return namespace
		},
	}
}

/**
 * Starts the build of the namespace's proxy from its pin and its members, and answers the namespace with the attempt
 * recorded. One whose image, or whose build in flight, is of the same inputs is answered without another.
 */
export async function startGcpProxyBuild(context: GcpProxyBuildContext, input: GcpProxyBuildAttemptInput): Promise<ProviderDeploymentNamespace> {
	try {
		return await start(context, input)
	} catch (error) {
		throw gcpNamespaceFailure(error)
	}
}

async function start(context: GcpProxyBuildContext, input: GcpProxyBuildAttemptInput): Promise<ProviderDeploymentNamespace> {
	const { builds, installation, proxySource, trustedProxies } = context
	const { events, signal } = input
	const { id, env } = input.namespace
	const stored = checkGcpProvisionedTarget(input.namespace, installation, proxySource)
	const manifest = gcpProxyManifestFile(input.namespace, input.members)
	const inputs = gcpProxyBuildInputs(stored, manifest, trustedProxies)
	const { current, record } = recorder(input)

	if (stored.proxyBuildToken !== undefined && stored.proxyBuildInputs === inputs) {
		if (stored.proxyBuildId !== undefined) return current()
		const [found] = await builds.findBuilds(gcpBuildTag(stored.proxyBuildToken), signal)
		if (found !== undefined) return await record({ ...stored, proxyBuildId: found.id })
	}
	/** Cancels the build of other inputs. Only after a checkpoint, which proves the lease and no longer names the build. */
	const cancelReplaced = async (): Promise<void> => {
		if (stored.proxyBuildId === undefined) return
		await builds.cancelBuild(stored.proxyBuildId, AbortSignal.any([signal, AbortSignal.timeout(CANCEL_TIMEOUT_MS)])).catch(() => null)
		signal.throwIfAborted()
	}
	if (stored.proxyImageInputs === inputs) {
		// Built already: an attempt of other inputs is all there may be to clear.
		if (stored.proxyBuildToken === undefined) return current()
		const cleared = await record(withoutBuild(stored))
		await cancelReplaced()
		return cleared
	}

	const token = (context.newToken ?? (() => crypto.randomUUID()))()
	const attempt: GcpNamespaceTarget = { ...withoutBuild(stored), proxyBuildToken: token, proxyBuildInputs: inputs }
	await record(attempt)
	await cancelReplaced()
	await events.boundary()
	const parts = context.sourceWriter(gcpProxySourceObject(id, env, token))
	const uploaded = await context.source.upload({
		// The pin's repository is the installation's: `checkGcpProvisionedTarget`.
		repository: proxySource.repository,
		commitSha: attempt.proxyCommitSha,
		dataFile: { path: GCP_PROXY_MANIFEST_PATH, contents: manifest },
		parts,
		signal,
	})
	const source = parts.stored()
	if (source === null || uploaded.commitSha !== attempt.proxyCommitSha || uploaded.dataFileSha256 !== sha256(manifest)) {
		throw new Error("gcp: the proxy archive uploaded is not the namespace's pinned commit with this manifest")
	}
	await events.boundary()
	const request = gcpProxyBuildRequest({
		...context.build,
		target: installation,
		buildToken: token,
		source,
		imageName: gcpProxyImage(id, env),
		trustedProxies,
	})
	let started: CloudBuild
	try {
		started = await startGcpBuild(builds, request, context.sleep, signal)
	} catch (error) {
		if (!isUncertainCreate(error)) throw error
		throw new ProviderNamespaceError(
			"gcp: whether the proxy's build was created is not known; the next pass looks for it",
			GCP_PROXY_BUILD_UNKNOWN,
			true,
		)
	}
	return await record({ ...attempt, proxyBuildId: started.id })
}

/** Where a namespace's proxy build stands: still running, or its image recorded. */
export interface GcpProxyBuildFollowed {
	readonly namespace: ProviderDeploymentNamespace
	readonly state: 'pending' | 'built'
}

/** Reads the namespace's recorded build once, and records the image it pushed; `built` too when only an image is recorded. */
export async function followGcpProxyBuild(
	context: Pick<GcpProxyBuildContext, 'installation' | 'proxySource'> & { readonly builds: Pick<CloudBuildClient, 'getBuild'> },
	input: Omit<GcpProxyBuildAttemptInput, 'members'>,
): Promise<GcpProxyBuildFollowed> {
	try {
		return await follow(context, input)
	} catch (error) {
		throw gcpNamespaceFailure(error)
	}
}

async function follow(
	{ builds, installation, proxySource }: Parameters<typeof followGcpProxyBuild>[0],
	input: Parameters<typeof followGcpProxyBuild>[1],
): Promise<GcpProxyBuildFollowed> {
	const { namespace, signal } = input
	const stored = checkGcpProvisionedTarget(namespace, installation, proxySource)
	const { proxyBuildToken: token, proxyBuildInputs: inputs, proxyBuildId: buildId } = stored
	if (token === undefined || inputs === undefined || buildId === undefined) {
		// A start that found the image of its inputs built records no attempt.
		if (token === undefined && stored.proxyImageDigest !== undefined) return { namespace, state: 'built' }
		throw new Error("gcp: the namespace's proxy has no build to follow")
	}
	const { record } = recorder(input)
	const ended = async (how: string): Promise<never> => {
		await record(withoutBuild(stored))
		throw new ProviderNamespaceError(`gcp: the proxy's build ${buildId} ${how}`, GCP_PROXY_BUILD_FAILED, false)
	}

	const build = await builds.getBuild(buildId, signal)
	if (build === null) return await ended('is not one Cloud Build knows any more')
	if (build.state === 'queued' || build.state === 'running') return { namespace, state: 'pending' }
	if (build.state !== 'succeeded') return await ended(`ended as ${build.state}${build.failure === null ? '' : ` (${build.failure})`}`)
	const tag = gcpBuildTag(token)
	const repository = gcpImageRepository(installation, gcpProxyImage(namespace.id, namespace.env))
	let image: string
	try {
		image = gcpBuiltImage({ tag, image: `${repository}:${tag}` }, build)
	} catch {
		return await ended('succeeded and pushed no image')
	}
	const recorded = await record({ ...withoutBuild(stored), proxyImageDigest: image.slice(repository.length + 1), proxyImageInputs: inputs })
	return { namespace: recorded, state: 'built' }
}
