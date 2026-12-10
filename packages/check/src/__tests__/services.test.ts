// A contract's `services` section and a site's `services: ['<service>']` in the static reader (ADR-0097): Control reads
// both from source into the same artifact the evaluated modules compile to, and refuses an image that is not pinned.

import { compileContract } from '@fabrika/app/contract'
import { canonicalArtifactJson } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { app } from '../../../app/src/__tests__/kit-fixture/src/app-kit'
import { companies } from '../../../app/src/__tests__/kit-fixture/src/companies/endpoints'
import { tables } from '../../../app/src/__tests__/kit-fixture/src/db/tables'
import { deals } from '../../../app/src/__tests__/kit-fixture/src/deals/endpoints'
import { pipeline } from '../../../app/src/__tests__/kit-fixture/src/exports'
import { github } from '../../../app/src/__tests__/kit-fixture/src/hooks'
import { ById } from '../../../app/src/__tests__/kit-fixture/src/schemas'
import { shared } from '../../../app/src/__tests__/kit-fixture/src/shared'
import { readContractSource } from '../contract'
import { KIT_ROOT, readTree } from './colocated-helpers'

const IMAGE = `docker.io/library/python@sha256:${'a'.repeat(64)}`

const solveSource = `import { app } from '../app-kit'
import { ById } from '../schemas'

export const solve = app.group({ callers: ['human'] }, (r) => ({
	run: r.mutation({ input: ById, output: ById, access: { action: 'deals.write', on: 'deal', from: 'id' }, services: ['solver'] })
		.handle(({ ctx }) => ({ id: ctx.target.value })),
}))
`

const contractSource = (image: string): string =>
	`import { app } from './src/app-kit'
import { companies } from './src/companies/endpoints'
import { deals } from './src/deals/endpoints'
import { pipeline } from './src/exports'
import { github } from './src/hooks'
import { solve } from './src/solve/endpoints'
import { shared } from './src/shared'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { deals, companies, solve }),
	shared,
	github,
	health: c.health('/healthz'),
	exports: { pipeline },
	services: { solver: { image: '${image}', port: 8080, maxInstances: 2, memoryMib: 1024, egress: ['https://b.example.com', 'https://a.example.com'] } },
}))
`

const source = (image: string): Map<string, string> =>
	new Map([...readTree(KIT_ROOT), ['fabrika.contract.ts', contractSource(image)], ['src/solve/endpoints.ts', solveSource]])

const solve = app.group({ callers: ['human'] }, (r) => ({
	run: r.mutation({ input: ById, output: ById, access: { action: 'deals.write', on: 'deal', from: 'id' }, services: ['solver'] })
		.handle(({ ctx }) => ({ id: ctx.target.value })),
}))

const evaluated = app.contract((c) => ({
	api: c.rpc('/api', { deals, companies, solve }),
	shared,
	github,
	health: c.health('/healthz'),
	exports: { pipeline },
	services: { solver: { image: IMAGE, port: 8080, maxInstances: 2, memoryMib: 1024, egress: ['https://b.example.com', 'https://a.example.com'] } },
}))

describe('a private service in the static reader', () => {
	test('reads into the same artifact as the evaluated contract', () => {
		const read = readContractSource(source(IMAGE))
		const compiled = compileContract(evaluated, tables)
		expect(read.services).toEqual({
			solver: { image: IMAGE, port: 8080, vcpu: null, memoryMib: 1024, maxInstances: 2, egress: ['https://a.example.com', 'https://b.example.com'] },
		})
		expect(read.declared?.['api.solve.run']?.services).toEqual(['solver'])
		expect(canonicalArtifactJson(read)).toBe(canonicalArtifactJson(compiled))
	})

	test('refuses an image that is not pinned by digest', () => {
		expect(() => readContractSource(source('docker.io/library/python:3.12'))).toThrow('not pinned by digest')
	})
})
