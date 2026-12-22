// The Cloud Storage calls that give an application environment its bucket: found or made, and opened to one principal.
//
// - A bucket's name is taken in the whole of Google Cloud, so another project may hold a derived one, open to everybody,
//   to receive an application's files. A bucket is therefore only taken from the list of this project's own; a name the
//   project does not list and cannot create is refused.
// - A bucket somebody opened to the public, or to rights on single objects, is refused, never repaired.
// - The policy is written whole, as the installation's module writes its own buckets' (`tofu/installation/storage.tf`): a
//   new bucket lets every viewer of the project read its objects. It goes out with the `etag` it was read with, and not at
//   all when it is right already. A right somebody added to the bucket is taken away.
//
// UNVERIFIED, from Google's published reference and never called: the calls, and that a list shows a bucket as soon as
// it was made (Google documents the listing as strongly consistent).

import { z } from 'zod'
import { BUCKET, PROJECT_ID, REGION } from './forms'
import { googleClient, type GoogleClientOptions, GoogleError } from './rest'

/** How long Cloud Storage keeps a deleted object: the one way back for a file deleted by mistake. */
const SOFT_DELETE_SECONDS = 7 * 24 * 60 * 60
const PROJECT_NUMBER = /^[1-9][0-9]{0,18}$/

export interface StorageBucket {
	/** The number of the project, which a principal of its cluster is named by. */
	readonly projectNumber: string
}

export interface StorageBinding {
	readonly role: string
	readonly members: readonly string[]
}

export interface StorageBucketsClient {
	/** The project's bucket `name`, made when the project has none. */
	ensureBucket(bucket: BucketRequest, signal?: AbortSignal): Promise<StorageBucket>
	/** Makes `bindings`, beside the project owners' right to manage it, all that is granted on the bucket `name`. */
	putBucketAccess(name: string, bindings: readonly StorageBinding[], signal?: AbortSignal): Promise<void>
}

export interface BucketRequest {
	readonly name: string
	/** The region its objects are kept in. */
	readonly location: string
	/** Who it is for; a bucket of the project without them is refused. */
	readonly labels: Readonly<Record<string, string>>
}

const bucketSchema = z.object({
	name: z.string(),
	projectNumber: z.string().regex(PROJECT_NUMBER),
	labels: z.record(z.string()).optional(),
	iamConfiguration: z.object({
		publicAccessPrevention: z.string().optional(),
		uniformBucketLevelAccess: z.object({ enabled: z.boolean().optional() }).optional(),
	}).optional(),
})
const policySchema = z.object({
	etag: z.string().min(1),
	bindings: z.array(z.object({ role: z.string(), members: z.array(z.string()).optional(), condition: z.unknown().optional() })).optional(),
})

/** One text for the same rights, whatever the order they are listed in. */
const rightsOf = (bindings: z.infer<typeof policySchema>['bindings'] = []): string =>
	JSON.stringify(
		bindings
			.map(({ role, members = [], condition }) => JSON.stringify([role, [...members].sort(), condition ?? null]))
			.sort(),
	)

function checkedBucket(name: string): string {
	if (!BUCKET.test(name)) throw new Error('Cloud Storage: the bucket is not one this provider names')
	return name
}

/** A client of the buckets of one project. */
export function storageBucketsClient(options: GoogleClientOptions, { projectId }: { readonly projectId: string }): StorageBucketsClient {
	if (!PROJECT_ID.test(projectId)) throw new Error('Cloud Storage: the project is not one this provider names')
	const google = googleClient(options)

	/** The project's own bucket `name`, checked, or `null` when the project has none of that name. */
	const find = async ({ name, labels }: BucketRequest, signal?: AbortSignal): Promise<StorageBucket | null> => {
		const query = [['project', projectId], ['prefix', name]] as const
		const listed = z.object({ items: z.array(bucketSchema).optional() })
		const { items = [] } = await google.call('Buckets.List', { method: 'GET', service: 'cloudStorage', path: ['b'], query }, listed, signal)
		const bucket = items.find((item) => item.name === name)
		if (bucket === undefined) return null
		if (Object.entries(labels).some(([key, value]) => bucket.labels?.[key] !== value)) {
			throw new Error(`gcp: the bucket ${name} exists in the project and is not labelled as this environment's; check whose it is`)
		}
		const { publicAccessPrevention, uniformBucketLevelAccess } = bucket.iamConfiguration ?? {}
		if (publicAccessPrevention !== 'enforced' || uniformBucketLevelAccess?.enabled !== true) {
			throw new Error(`gcp: the bucket ${name} no longer refuses public access, or takes rights on single objects; turn both back on`)
		}
		return { projectNumber: bucket.projectNumber }
	}

	return {
		async ensureBucket(request, signal) {
			const name = checkedBucket(request.name)
			if (!REGION.test(request.location)) throw new Error('Cloud Storage: the location is not a region')
			const existing = await find(request, signal)
			if (existing !== null) return existing
			const body = {
				name,
				location: request.location,
				labels: request.labels,
				iamConfiguration: { publicAccessPrevention: 'enforced', uniformBucketLevelAccess: { enabled: true } },
				softDeletePolicy: { retentionDurationSeconds: String(SOFT_DELETE_SECONDS) },
			}
			try {
				await google.call(
					'Buckets.Insert',
					{ method: 'POST', service: 'cloudStorage', path: ['b'], query: [['project', projectId]], body },
					z.object({}),
					signal,
				)
			} catch (error) {
				// Made by a create whose answer was lost, or another project's: the list tells.
				if (!(error instanceof GoogleError) || error.status !== 409) throw error
			}
			const made = await find(request, signal)
			if (made === null) throw new Error(`gcp: the bucket name ${name} is taken outside this project`)
			return made
		},

		async putBucketAccess(name, bindings, signal) {
			const path = ['b', checkedBucket(name), 'iam']
			const query = [['optionsRequestedPolicyVersion', '3']] as const
			const policy = await google.call('Buckets.GetPolicy', { method: 'GET', service: 'cloudStorage', path, query }, policySchema, signal)
			const owners = { role: 'roles/storage.legacyBucketOwner', members: [`projectOwner:${projectId}`] }
			const wanted = [owners, ...bindings.map(({ role, members }) => ({ role, members: [...members] }))]
			if (rightsOf(policy.bindings) === rightsOf(wanted)) return
			await google.call(
				'Buckets.SetPolicy',
				{ method: 'PUT', service: 'cloudStorage', path, body: { etag: policy.etag, bindings: wanted } },
				z.object({}),
				signal,
			)
		},
	}
}
