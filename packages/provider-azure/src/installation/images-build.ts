// Builds the platform's two images in the installation's registry with the operator's own credentials, and answers each
// one's digest, which the templates name (`images.ts` has the runs themselves).
//
// - **The source is the release's commit from the operator's checkout** (`git archive`), never its working tree: an
//   uncommitted change or a file left beside the sources is not in it. The proxy's archive has the installation's
//   manifest beside the commit. Each archive goes to a location of its own that the registry names.
// - **Every run builds.** An image's tag carries the run's own token, so nothing is looked up and an interrupted run
//   leaves at most an image nothing names. A build takes minutes, and an upgrade is where they are spent.
// - **Both at once.** The first to fail ends the other, whose registry run is canceled, so that it does not go on being
//   paid for.
// - **The digest is the run's own answer** for the tag it pushed. A run that ended well without one fails here.
//
// A registry run's log stays in the registry: the error names the run, and `az acr task logs` prints it. The upload URL
// is a credential and is in no error or log.
//
// UNVERIFIED: how long a run waits in the registry's queue, which this gives a quarter of an hour, and all that
// `images.ts`, `azure/acr.ts` and `azure/blob-upload.ts` list.

import type { HttpsPlatformManifest, PlatformHosts } from '@fabrika/installation-init'
import type { AcrClient, AcrEncodedTask, AcrRun } from '../azure/acr'
import { AzureError } from '../azure/arm'
import type { BlobBlockWriter } from '../azure/blob-upload'
import type { AzureCoordinates } from './coordinates'
import {
	AZURE_PROXY_MANIFEST_FILE,
	AZURE_PROXY_REPOSITORY,
	AZURE_SERVICES_BUILD_TIMEOUT_SECONDS,
	AZURE_SERVICES_REPOSITORY,
	azurePlatformImageTag,
	azureProxyBuildRun,
	azureServicesBuildRun,
} from './images'

/** How often a run is read while it builds. */
export const AZURE_IMAGES_POLL_MS = 15_000
/** How long a run is waited for: its own limit, and the queue before it. */
export const AZURE_IMAGES_WAIT_MS = AZURE_SERVICES_BUILD_TIMEOUT_SECONDS * 1000 + 15 * 60_000

/** The commit as a gzipped tar with its files at the root, and one more file beside them when there is one. */
export type AzureReleaseArchive = (
	commitSha: string,
	extra: { readonly name: string; readonly text: string } | null,
	signal: AbortSignal,
) => Promise<Uint8Array>

/** Archives of the repository checked out in `directory`. */
export const azureReleaseArchive = (directory: string): AzureReleaseArchive => async (commitSha, extra, signal) => {
	const added = extra === null ? [] : [`--add-virtual-file=${extra.name}:${extra.text}`]
	// Without the operator's own line endings, which `git archive` would write as a checkout does.
	const asCommitted = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf']
	const child = Bun.spawn(['git', '-C', directory, ...asCommitted, 'archive', '--format=tar.gz', ...added, commitSha], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		signal,
	})
	const [archive, exitCode] = await Promise.all([new Response(child.stdout).bytes(), child.exited])
	signal.throwIfAborted()
	if (exitCode !== 0) {
		throw new Error(`azure: git made no archive of ${commitSha} in ${directory}: the checkout needs that commit, and git has to be 2.38 or newer`)
	}
	return archive
}

export interface AzureImagesBuildInput {
	readonly coordinates: Pick<AzureCoordinates, 'registry'>
	readonly release: { readonly commitSha: string }
	readonly hosts: PlatformHosts
	/** The manifest of the same hosts (`azurePlatformManifest`). */
	readonly manifest: Pick<HttpsPlatformManifest, 'json'>
	readonly archive: AzureReleaseArchive
	readonly registry: Pick<AcrClient, 'sourceUploadUrl' | 'scheduleRun' | 'getRun' | 'cancelRun'>
	/** A writer of the blob at an upload URL (`blobBlockWriter`). */
	readonly writer: (uploadUrl: string) => Pick<BlobBlockWriter, 'partBytes' | 'writePart' | 'complete'>
	readonly log: (line: string) => void
	readonly signal?: AbortSignal
	readonly sleep?: (ms: number) => Promise<void>
	readonly now?: () => number
	/** A run's own token, a lowercase UUID. */
	readonly newToken?: () => string
}

/** The digests `azureServicesTemplate` and `azureProxyTemplate` take. */
export interface AzurePlatformImages {
	readonly servicesDigest: string
	readonly proxyDigest: string
}

interface Image {
	readonly name: 'services' | 'proxy'
	readonly repository: string
	readonly extra: Parameters<AzureReleaseArchive>[1]
	readonly run: (sourcePath: string, buildToken: string) => AcrEncodedTask
}

async function upload(archive: Uint8Array, writer: ReturnType<AzureImagesBuildInput['writer']>, signal: AbortSignal): Promise<void> {
	// The last part is whatever is left, and never empty beside others.
	const parts = Math.max(1, Math.ceil(archive.byteLength / writer.partBytes))
	const part = (index: number) => archive.subarray(index * writer.partBytes, (index + 1) * writer.partBytes)
	for (let index = 0; index < parts - 1; index += 1) await writer.writePart(index, part(index), signal)
	await writer.complete({ last: part(parts - 1), parts, bytes: archive.byteLength }, signal)
}

/** The run once it ended. A read that failed for a moment is repeated; one that lasts ends at the deadline. */
async function finished(input: AzureImagesBuildInput, first: AcrRun, what: string, signal: AbortSignal): Promise<AcrRun> {
	const now = input.now ?? Date.now
	const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms))
	const deadline = now() + AZURE_IMAGES_WAIT_MS
	const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
	let run = first
	while (run.state === 'queued' || run.state === 'running') {
		signal.throwIfAborted()
		if (now() >= deadline) throw new Error(`azure: ${what} did not end in ${AZURE_IMAGES_WAIT_MS / 60_000} minutes`)
		await Promise.race([sleep(AZURE_IMAGES_POLL_MS), stopped])
		signal.throwIfAborted()
		try {
			const read = await input.registry.getRun(run.runId, signal)
			if (read === null) throw new Error(`azure: ${what} is gone from the registry before it ended`)
			run = read
		} catch (error) {
			if (!(error instanceof AzureError && error.retryable)) throw error
		}
	}
	return run
}

async function build(input: AzureImagesBuildInput, image: Image, signal: AbortSignal): Promise<string> {
	const { commitSha } = input.release
	const token = (input.newToken ?? (() => crypto.randomUUID()))()
	const tag = azurePlatformImageTag(commitSha, token)
	const archive = await input.archive(commitSha, image.extra, signal)
	const location = await input.registry.sourceUploadUrl(signal)
	await upload(archive, input.writer(location.uploadUrl), signal)
	const scheduled = await input.registry.scheduleRun(image.run(location.relativePath, token), signal)
	if (scheduled === null) throw new Error(`azure: the registry named no run for the ${image.name} image: run again`)
	const what = `the ${image.name} image's registry run ${scheduled.runId}`
	input.log(`azure: building the ${image.name} image in ${what.slice('the '.length)}`)
	let run: AcrRun
	try {
		run = await finished(input, scheduled, what, signal)
	} catch (error) {
		// Without the caller's signal, which may be what ended the wait. It is a courtesy: the run has its own limit, to
		// which it goes on when the sign-in is what was lost, because the cancel needs it too.
		await input.registry.cancelRun(scheduled.runId).catch(() => false)
		throw error
	}
	if (run.state !== 'succeeded') {
		const logs = `az acr task logs --registry ${input.coordinates.registry} --run-id ${run.runId}`
		throw new Error(`azure: ${what} ended as ${run.state}: \`${logs}\` prints why`)
	}
	const pushed = run.images.find((candidate) => candidate.repository === image.repository && candidate.tag === tag)
	if (pushed === undefined) throw new Error(`azure: ${what} succeeded and names no digest of its image`)
	input.log(`azure: built the ${image.name} image ${pushed.digest}`)
	return pushed.digest
}

/** Builds the services' image and the proxy's, and answers their digests. */
export async function buildAzurePlatformImages(input: AzureImagesBuildInput): Promise<AzurePlatformImages> {
	const { release: { commitSha }, hosts } = input
	const services: Image = {
		name: 'services',
		repository: AZURE_SERVICES_REPOSITORY,
		extra: null,
		run: (sourcePath, buildToken) => azureServicesBuildRun({ commitSha, buildToken, sourcePath }),
	}
	const proxy: Image = {
		name: 'proxy',
		repository: AZURE_PROXY_REPOSITORY,
		extra: { name: AZURE_PROXY_MANIFEST_FILE, text: input.manifest.json },
		run: (sourcePath, buildToken) => azureProxyBuildRun({ commitSha, buildToken, sourcePath, issuerHost: hosts.iam }),
	}
	const failed = new AbortController()
	const signal = input.signal === undefined ? failed.signal : AbortSignal.any([input.signal, failed.signal])
	const both = [services, proxy].map(async (image) => {
		try {
			return await build(input, image, signal)
		} catch (error) {
			failed.abort(error)
			throw error
		}
	})
	// Both are waited for, so the canceled one's cancel is sent before the failure is answered: the first one's.
	const [servicesDigest, proxyDigest] = await Promise.allSettled(both)
	if (servicesDigest?.status !== 'fulfilled' || proxyDigest?.status !== 'fulfilled') {
		input.signal?.throwIfAborted()
		throw failed.signal.reason
	}
	return { servicesDigest: servicesDigest.value, proxyDigest: proxyDigest.value }
}
