// The buckets of one project in memory, for the tests of what uses their client; the client's own requests are tested
// against the fake Google APIs (`storage-buckets.test.ts`).

import type { BucketRequest, StorageBinding, StorageBucketsClient } from '../../google/storage-buckets'

export const FAKE_PROJECT_NUMBER = '123456789012'

export function fakeBuckets() {
	const buckets = new Map<string, BucketRequest>()
	const access = new Map<string, readonly StorageBinding[]>()
	const client: StorageBucketsClient = {
		ensureBucket: async (request) => {
			buckets.set(request.name, request)
			return { projectNumber: FAKE_PROJECT_NUMBER }
		},
		putBucketAccess: async (name, bindings) => {
			if (!buckets.has(name)) throw new Error(`no bucket ${name}`)
			access.set(name, bindings)
		},
	}
	return { client, buckets, access }
}
