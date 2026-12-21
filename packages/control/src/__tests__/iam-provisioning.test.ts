import { describe, expect, test } from 'bun:test'
import { iamProvisioningClient } from '../iam-provisioning'
import { iamWorkloadKeyIssuer, type WorkloadKeyIssuer } from '../workload-credentials'

describe('iamProvisioningClient', () => {
	test.each([307, 308])('a %d is not followed: the provisioning key and the input never reach the target', async (status) => {
		const arrivals: string[] = []
		const target = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async (request) => {
				arrivals.push(await request.text())
				return Response.json({ result: { items: [] } })
			},
		})
		// `localhost` against `127.0.0.1`: the same machine, another origin.
		const location = `http://localhost:${target.port}/collect`
		const iam = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status, headers: { location } }) })
		try {
			const client = iamProvisioningClient({ origin: `http://127.0.0.1:${iam.port}`, provisioningKey: 'px_provisioning' })
			await expect(client.principals.list({ type: 'user', limit: 1 })).rejects.toThrow()
			expect(arrivals).toEqual([])
		} finally {
			await iam.stop(true)
			await target.stop(true)
		}
	})
})

describe('iamWorkloadKeyIssuer', () => {
	const input: Parameters<WorkloadKeyIssuer['issue']>[0] = { app: 'notes@prod', kind: 'job', name: 'purge', expiresAt: 1_900_000_000, keep: null }

	test('a lease already lost never reaches IAM', async () => {
		let arrivals = 0
		const iam = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => {
				arrivals += 1
				return Response.json({ result: { key: 'px_never', credentialId: 'c', expiresAt: 1 } })
			},
		})
		try {
			const issuer = iamWorkloadKeyIssuer({ origin: `http://127.0.0.1:${iam.port}`, provisioningKey: 'px_provisioning' })
			await expect(issuer.issue(input, AbortSignal.abort(new Error('lease_lost')))).rejects.toThrow()
			expect(arrivals).toBe(0)
		} finally {
			await iam.stop(true)
		}
	})

	test('a lease lost while IAM is still asked aborts the issuance', async () => {
		const lease = new AbortController()
		const iam = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => {
				lease.abort(new Error('lease_lost'))
				return new Promise<Response>(() => {})
			},
		})
		try {
			const issuer = iamWorkloadKeyIssuer({ origin: `http://127.0.0.1:${iam.port}`, provisioningKey: 'px_provisioning' })
			await expect(issuer.issue(input, lease.signal)).rejects.toThrow()
		} finally {
			await iam.stop(true)
		}
	})
})
