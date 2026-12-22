// The platform's two images on Google Cloud, built by Cloud Build from the release's commit with the operator's own
// credentials. The services' (`packages/provider-gcp/platform.Dockerfile`) is IAM's, Control's with the console,
// Operations' and the database setup's Job's, each starting it with its own command. The proxy's
// (`packages/proxy/Dockerfile`) starts itself and carries the installation's manifest, so other hosts are another image.
//
// - **The source is the operator's.** The commit is archived from the operator's checkout (`releaseArchive`) with one data
//   file beside it, uploaded to the sources bucket, and the build is pinned to the uploaded generation. So whoever else
//   may write the bucket, Control does, changes nothing in a build.
// - **The services' data file is the region's authorities** of the databases' certificates, as Google publishes them at
//   that moment (`readAuthorities`): an installation meets a new authority with its next upgrade.
// - **An image is taken by the digest in its build's results**, never by its tag. The one build account pushes every
//   application's image too, so a tag here says nothing of who pushed it.
// - **Every run builds**, both images at once, each under a token of its own, so nothing is looked up and an interrupted
//   run leaves at most an image nothing names. The first to fail ends the other, whose build is cancelled.
// - **No build gets `--network=cloudbuild`**, as no application's does (`build.ts`).
//
// UNVERIFIED: that an owner of the project may upload to the sources bucket, which the module leaves them by
// `roles/storage.legacyBucketOwner`, and act as the build account; that either build ends within its hour on this machine
// type; and what `build.ts`, `google/cloud-build.ts` and `google/storage.ts` list.

import {
	type HttpsPlatformManifest,
	httpsPlatformManifest,
	PLATFORM_SERVICE_PORT,
	type PlatformHosts,
	platformProxySessionOwner,
	type ReleaseArchive,
} from '@fabrika/installation-init'
import { abortableWait } from '@fabrika/provider-contract'
import {
	GCP_BUILD_QUEUE_SECONDS,
	GCP_BUILD_TIMEOUT_SECONDS,
	gcpBuildTag,
	gcpBuiltDigest,
	gcpRecipeBuildRequest,
	gcpRecipeScript,
	startGcpBuild,
} from '../build'
import type { CloudBuild, CloudBuildClient } from '../google/cloud-build'
import type { CloudSqlClient } from '../google/cloud-sql'
import { GoogleError } from '../google/rest'
import { gcpPlatformSourceObject, type StoragePartWriter } from '../google/storage'
import { GCP_PROXY_DOCKERFILE, GCP_PROXY_MANIFEST_PATH, GCP_TRUSTED_PROXIES, gcpTrustedProxies } from '../proxy-build'
import type { GcpPlatformImages } from './apply'
import type { GcpCoordinates } from './coordinates'
import { PLATFORM_PROXY_MANIFEST_TEMPLATE } from './generated/platform-proxy-manifest'
import type { GcpInstallationChoices } from './platform-credentials'
import { GCP_PLATFORM_PROXY_IMAGE } from './platform-proxy'
import { GCP_SERVICES_IMAGE } from './platform-services'

/** The services' recipe in the commit; `<recipe>.dockerignore` beside it decides the context. */
export const GCP_SERVICES_DOCKERFILE = 'packages/provider-gcp/platform.Dockerfile'
/** The authorities beside the commit, at a path it does not hold: the recipe's own contract. */
export const GCP_SERVICES_AUTHORITIES_PATH = 'database-ca.pem'
/** The proxy recipe's build argument for IAM's route, whose login cookie the proxy keeps. */
const SESSION_OWNER = 'FABRIKA_PROXY_SESSION_OWNER_JSON'

export const GCP_SERVICES_BUILD_SCRIPT = gcpRecipeScript(GCP_SERVICES_DOCKERFILE, GCP_SERVICES_AUTHORITIES_PATH, [])
export const GCP_PLATFORM_PROXY_BUILD_SCRIPT = gcpRecipeScript(GCP_PROXY_DOCKERFILE, GCP_PROXY_MANIFEST_PATH, [GCP_TRUSTED_PROXIES, SESSION_OWNER])

/** How often a build is read while it runs. */
export const GCP_IMAGES_POLL_MS = 15_000
/** How long a build is waited for: its queue, its own limit, and a little for Google to say so. */
export const GCP_IMAGES_WAIT_MS = (GCP_BUILD_QUEUE_SECONDS + GCP_BUILD_TIMEOUT_SECONDS) * 1000 + 5 * 60_000
/** How long what a failed run leaves is cleaned up for, whatever became of the run. */
const CLEANUP_TIMEOUT_MS = 20_000

/** The manifest the platform proxy's image is built with, and what the services derive from it. */
export const gcpPlatformManifest = (hosts: PlatformHosts, options: { readonly mcp: boolean }): HttpsPlatformManifest =>
	httpsPlatformManifest(PLATFORM_PROXY_MANIFEST_TEMPLATE, hosts, options)

export interface GcpImagesBuildInput {
	readonly coordinates: GcpCoordinates
	/** The release's commit, which the operator's checkout holds. */
	readonly commitSha: string
	readonly choices: Pick<GcpInstallationChoices, 'hosts' | 'mcp'>
	readonly archive: ReleaseArchive
	readonly databases: Pick<CloudSqlClient, 'readAuthorities'>
	readonly builds: Pick<CloudBuildClient, 'createBuild' | 'findBuilds' | 'getBuild' | 'cancelBuild'>
	/** A writer of the object `name` of the sources bucket (`storagePartWriter`). */
	readonly writer: (name: string) => StoragePartWriter
	readonly log: (line: string) => void
	readonly signal?: AbortSignal
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
	readonly now?: () => number
	/** A build's own token, a lowercase UUID. */
	readonly newToken?: () => string
}

interface Image {
	readonly name: 'services' | 'proxy'
	readonly imageName: string
	readonly extra: { readonly name: string; readonly text: string }
	readonly script: string
	readonly variables: Readonly<Record<string, string>>
}

async function upload(
	archive: Uint8Array,
	writer: StoragePartWriter,
	signal: AbortSignal,
): Promise<NonNullable<ReturnType<StoragePartWriter['stored']>>> {
	// The last part is whatever is left, and never empty beside others.
	const parts = Math.max(1, Math.ceil(archive.byteLength / writer.partBytes))
	const part = (index: number) => archive.subarray(index * writer.partBytes, (index + 1) * writer.partBytes)
	try {
		for (let index = 0; index < parts - 1; index += 1) await writer.writePart(index, part(index), signal)
		await writer.complete({ last: part(parts - 1), parts, bytes: archive.byteLength }, signal)
	} catch (error) {
		// A courtesy: the bucket deletes an archive after days, and a session ends by itself.
		await writer.abort(AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(() => undefined)
		throw error
	}
	const stored = writer.stored()
	if (stored === null) throw new Error('gcp: the uploaded archive names no object')
	return stored
}

/** The build once it ended. A read that failed for a moment is repeated; one that lasts ends at the deadline. */
async function finished(input: GcpImagesBuildInput, first: CloudBuild, what: string, signal: AbortSignal): Promise<CloudBuild> {
	const now = input.now ?? Date.now
	const deadline = now() + GCP_IMAGES_WAIT_MS
	let build = first
	while (build.state === 'queued' || build.state === 'running') {
		if (now() >= deadline) throw new Error(`gcp: ${what} did not end in ${GCP_IMAGES_WAIT_MS / 60_000} minutes`)
		await (input.sleep ?? abortableWait)(GCP_IMAGES_POLL_MS, signal)
		signal.throwIfAborted()
		try {
			const read = await input.builds.getBuild(build.id, signal)
			if (read === null) throw new Error(`gcp: ${what} is gone from Cloud Build before it ended`)
			build = read
		} catch (error) {
			if (!(error instanceof GoogleError && error.retryable)) throw error
		}
	}
	return build
}

/** Builds one image, and answers its digest. */
async function build(input: GcpImagesBuildInput, image: Image, signal: AbortSignal): Promise<string> {
	const { coordinates, commitSha, builds, log } = input
	const buildToken = (input.newToken ?? (() => crypto.randomUUID()))()
	const archive = await input.archive(commitSha, image.extra, signal)
	const source = await upload(archive, input.writer(gcpPlatformSourceObject(image.name, commitSha, buildToken)), signal)
	const request = gcpRecipeBuildRequest(
		{
			target: coordinates,
			buildToken,
			source,
			imageName: image.imageName,
			serviceAccount: coordinates.buildServiceAccount,
			logsBucket: coordinates.buildLogsBucket,
		},
		image.script,
		image.variables,
	)
	let what = `the build of the ${image.name} image`
	let started: CloudBuild | undefined
	let ended: CloudBuild
	try {
		started = await startGcpBuild(builds, request, input.sleep ?? abortableWait, signal)
		what = `the ${image.name} image's build ${started.id}`
		log(`gcp: building the ${image.name} image (build ${started.id})`)
		ended = await finished(input, started, what, signal)
	} catch (error) {
		// By its id, because the list may not show a new build yet; one whose create got no answer has only its tag to be
		// found by. A courtesy: a build has its own limit.
		const cleanup = AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
		const left = started === undefined ? builds.findBuilds(gcpBuildTag(buildToken), cleanup) : Promise.resolve([started])
		await left.then((found) => Promise.all(found.map(({ id }) => builds.cancelBuild(id, cleanup)))).catch(() => undefined)
		throw error
	}
	if (ended.state !== 'succeeded') {
		const cause = ended.failure === null ? '' : ` (${ended.failure})`
		throw new Error(
			`gcp: ${what} ended as ${ended.state}${cause}. Its log is gs://${coordinates.buildLogsBucket}/log-${ended.id}.txt, which takes a right to read that bucket's objects`,
		)
	}
	const digest = gcpBuiltDigest(request, ended)
	log(`gcp: built the ${image.name} image ${digest}`)
	return digest
}

/** Builds the services' image and the proxy's for `choices`, as `applyGcpPlatform` takes them. */
export async function buildGcpPlatformImages(input: GcpImagesBuildInput): Promise<GcpPlatformImages> {
	const { coordinates, choices: { hosts, mcp } } = input
	const failed = new AbortController()
	const signal = input.signal === undefined ? failed.signal : AbortSignal.any([input.signal, failed.signal])
	const manifest = gcpPlatformManifest(hosts, { mcp })
	const authorities = await input.databases.readAuthorities(coordinates.region, signal)
	const services: Image = {
		name: 'services',
		imageName: GCP_SERVICES_IMAGE,
		extra: { name: GCP_SERVICES_AUTHORITIES_PATH, text: `${authorities.join('\n')}\n` },
		script: GCP_SERVICES_BUILD_SCRIPT,
		variables: {},
	}
	const sessionOwner = platformProxySessionOwner({ scheme: 'https', hosts, iamUpstream: `iam:${PLATFORM_SERVICE_PORT}` })
	const proxy: Image = {
		name: 'proxy',
		imageName: GCP_PLATFORM_PROXY_IMAGE,
		extra: { name: GCP_PROXY_MANIFEST_PATH, text: manifest.json },
		script: GCP_PLATFORM_PROXY_BUILD_SCRIPT,
		variables: { [GCP_TRUSTED_PROXIES]: gcpTrustedProxies(coordinates.balancer.address), [SESSION_OWNER]: JSON.stringify(sessionOwner) },
	}
	const both = [services, proxy].map(async (image) => {
		try {
			return await build(input, image, signal)
		} catch (error) {
			failed.abort(error)
			throw error
		}
	})
	// Both are waited for, so the cancelled one's cancel is sent before the failure is answered: the first one's.
	const [servicesDigest, proxyDigest] = await Promise.allSettled(both)
	if (servicesDigest?.status !== 'fulfilled' || proxyDigest?.status !== 'fulfilled') {
		input.signal?.throwIfAborted()
		throw failed.signal.reason
	}
	return { servicesDigest: servicesDigest.value, proxyDigest: proxyDigest.value, deployed: manifest.deployed }
}
