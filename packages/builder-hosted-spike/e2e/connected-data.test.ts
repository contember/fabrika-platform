import { expect, test } from 'bun:test'
import { connectedDataWitness } from './connected-data'

for (const provider of ['cloudflare', 'zerops'] satisfies ('cloudflare' | 'zerops')[]) {
	test(`trusted compiler → ${provider} generated runtime → real IAM data authority → SQL CRUD/isolation/revocation/restart`, async () => {
		expect(await connectedDataWitness(provider)).toContain('CRUD, actor isolation, live grant/session revocation and restart verified')
	}, 30000)
}
