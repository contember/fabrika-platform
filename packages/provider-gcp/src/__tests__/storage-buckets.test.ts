// The buckets of applications' files over the fake Google APIs: found in the project's own list or made, never taken from
// another project, and opened to exactly what the caller names.

import { describe, expect, test } from 'bun:test'
import { storageBucketsClient } from '../google/storage-buckets'
import { fakeGoogle, FakeGoogleAnswer, type FakeGoogleHandler, type FakeGoogleResult, legacyGoogleError } from './helpers/fake-google'

const NAME = 'fabrika-prod-files-0123456789abcdef01234567'
const BUCKETS = 'https://storage.googleapis.com/storage/v1/b'
const POLICY = `${BUCKETS}/${NAME}/iam`
const LABELS = { 'managed-by': 'fabrika', 'fabrika-app': 'notes' }
const CLOSED = { publicAccessPrevention: 'enforced', uniformBucketLevelAccess: { enabled: true } }
const MINE = { name: NAME, projectNumber: '123456789012', labels: LABELS, iamConfiguration: CLOSED }
const request = { name: NAME, location: 'europe-west3', labels: LABELS }

const harness = (handlers: Readonly<Record<string, FakeGoogleHandler>>) => {
	const { options, calls } = fakeGoogle(handlers)
	return { client: storageBucketsClient(options, { projectId: 'fabrika-prod' }), calls }
}
/** A project whose list answers `lists`, one after another. */
const project = (lists: readonly FakeGoogleResult[], insert: FakeGoogleResult = MINE) => {
	let read = 0
	return harness({ [`GET ${BUCKETS}`]: () => lists[read++] ?? {}, [`POST ${BUCKETS}`]: () => insert })
}

describe('a bucket', () => {
	test("is made closed in the project's region, and answers the project's number", async () => {
		const { client, calls } = project([{}, { items: [MINE] }])
		expect(await client.ensureBucket(request)).toEqual({ projectNumber: '123456789012' })
		expect(calls.map(({ method }) => method)).toEqual(['GET', 'POST', 'GET'])
		expect(calls[0]?.query).toEqual({ project: 'fabrika-prod', prefix: NAME })
		expect(calls[1]).toMatchObject({
			query: { project: 'fabrika-prod' },
			body: { name: NAME, location: 'europe-west3', labels: LABELS, iamConfiguration: CLOSED, softDeletePolicy: { retentionDurationSeconds: '604800' } },
		})
	})

	test('that the project has is taken as it is; one made by a create whose answer was lost too', async () => {
		const found = project([{ items: [{ ...MINE, name: `${NAME}0` }, MINE] }])
		await found.client.ensureBucket(request)
		expect(found.calls).toHaveLength(1)
		await project([{}, { items: [MINE] }], legacyGoogleError(409, 'conflict')).client.ensureBucket(request)
	})

	test("of another project's under the name is refused, whatever it lets anybody do", async () => {
		const { client, calls } = project([{}, {}], legacyGoogleError(409, 'conflict'))
		await expect(client.ensureBucket(request)).rejects.toThrow('is taken outside this project')
		expect(calls.every(({ url }) => url === BUCKETS)).toBe(true)
	})

	test('with other labels, or opened to the public or to rights on single objects, is refused', async () => {
		const cases = [
			[{ ...MINE, labels: { ...LABELS, 'fabrika-app': 'crm' } }, 'not labelled'],
			[{ ...MINE, labels: undefined }, 'not labelled'],
			[{ ...MINE, iamConfiguration: { ...CLOSED, publicAccessPrevention: 'inherited' } }, 'public access'],
			[{ ...MINE, iamConfiguration: { ...CLOSED, uniformBucketLevelAccess: { enabled: false } } }, 'public access'],
		] as const
		for (const [bucket, message] of cases) await expect(project([{ items: [bucket] }]).client.ensureBucket(request)).rejects.toThrow(message)
	})

	test('whose create is refused fails with that refusal', async () => {
		await expect(project([{}], legacyGoogleError(403, 'forbidden')).client.ensureBucket(request)).rejects.toMatchObject({ status: 403 })
	})
})

describe('the access', () => {
	const APP = { role: 'projects/fabrika-prod/roles/fabrikaObjects', members: ['principal://one'] }
	const OWNER = { role: 'roles/storage.legacyBucketOwner', members: ['projectOwner:fabrika-prod'] }
	const held = (bindings: readonly unknown[]) => harness({ [`GET ${POLICY}`]: () => ({ etag: 'CAE=', bindings }), [`PUT ${POLICY}`]: () => ({}) })

	test("is written whole, with the etag it was read with: a new bucket's viewers and a right added by hand go", async () => {
		for (
			const before of [[OWNER, { role: 'roles/storage.legacyObjectReader', members: ['projectViewer:fabrika-prod'] }], [OWNER, {
				...APP,
				condition: { title: 'x' },
			}], []]
		) {
			const { client, calls } = held(before)
			await client.putBucketAccess(NAME, [APP])
			expect(calls[1]).toMatchObject({ method: 'PUT', body: { etag: 'CAE=', bindings: [OWNER, APP] } })
		}
	})

	test('that is right already is not written', async () => {
		const { client, calls } = held([APP, OWNER])
		await client.putBucketAccess(NAME, [APP])
		expect(calls).toHaveLength(1)
	})

	test('changed by somebody else in between fails the write', async () => {
		const { client } = harness({ [`GET ${POLICY}`]: () => ({ etag: 'CAE=' }), [`PUT ${POLICY}`]: () => new FakeGoogleAnswer(412, {}) })
		await expect(client.putBucketAccess(NAME, [APP])).rejects.toMatchObject({ status: 412 })
	})
})

test('a name, a region or a project of another form is refused before a call', async () => {
	const { client, calls } = harness({})
	await expect(client.ensureBucket({ ...request, name: 'a/b' })).rejects.toThrow('the bucket is not one')
	await expect(client.ensureBucket({ ...request, location: 'EU' })).rejects.toThrow('not a region')
	await expect(client.putBucketAccess('../x', [])).rejects.toThrow('the bucket is not one')
	expect(() => storageBucketsClient(fakeGoogle({}).options, { projectId: 'X' })).toThrow('the project is not one')
	expect(calls).toEqual([])
})
