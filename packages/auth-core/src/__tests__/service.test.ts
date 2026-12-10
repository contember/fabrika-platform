// A private service (ADR-0097): an image pinned by digest from an allowed registry, exact http or https egress origins,
// and the bounds of a declaration.

import { describe, expect, test } from 'bun:test'
import type { ServiceArtifact } from '../contract'
import { canonicalArtifactJson } from '../contract-canonical'
import { parseServiceImage, parseServiceOrigin, type ServiceOrigin, serviceOriginAdmits, serviceProblem } from '../service'
import { notesArtifact } from './fixtures/notes-artifact'

const DIGEST = `sha256:${'a'.repeat(64)}`

const imageProblem = (value: string): string => {
	const parsed = parseServiceImage(value)
	if (parsed.ok) throw new Error(`${value} parsed`)
	return parsed.problem
}

const origin = (value: string): ServiceOrigin => {
	const parsed = parseServiceOrigin(value)
	if (!parsed.ok) throw new Error(`${value} ${parsed.problem}`)
	return parsed.origin
}

const service = (overrides: Partial<ServiceArtifact> = {}): ServiceArtifact => ({
	image: `docker.io/library/python@${DIGEST}`,
	port: 8080,
	vcpu: null,
	memoryMib: null,
	maxInstances: 2,
	egress: [],
	...overrides,
})

describe('parseServiceImage', () => {
	test('reads an image of each allowed registry', () => {
		expect(parseServiceImage(`docker.io/library/python@${DIGEST}`)).toEqual({
			ok: true,
			image: { registry: 'docker-hub', host: 'docker.io', repository: 'library/python', digest: DIGEST },
		})
		expect(parseServiceImage(`123456789012.dkr.ecr.eu-central-1.amazonaws.com/team/solver@${DIGEST}`)).toMatchObject({
			ok: true,
			image: { registry: 'ecr', repository: 'team/solver' },
		})
		expect(parseServiceImage(`europe-west1-docker.pkg.dev/my-project/images/solver@${DIGEST}`)).toMatchObject({
			ok: true,
			image: { registry: 'artifact-registry', repository: 'my-project/images/solver' },
		})
	})

	test('refuses an image that is not pinned by digest', () => {
		expect(imageProblem('docker.io/library/python:3.12')).toContain('not pinned by digest')
		expect(imageProblem('docker.io/library/python@sha256:abc')).toContain('64 lower-case hex')
		expect(imageProblem(`docker.io/library/python:3.12@${DIGEST}`)).toContain('tag or a port')
	})

	test('refuses every registry but the allowed ones, the account registry included', () => {
		expect(imageProblem(`registry.cloudflare.com/acct/solver@${DIGEST}`)).toContain('not an allowed registry')
		expect(imageProblem(`ghcr.io/org/solver@${DIGEST}`)).toContain('not an allowed registry')
		expect(imageProblem(`public.ecr.aws/org/solver@${DIGEST}`)).toContain('not an allowed registry')
		expect(imageProblem(`python@${DIGEST}`)).toContain('names no registry')
		expect(imageProblem(`library/python@${DIGEST}`)).toContain('not an allowed registry')
	})

	test('refuses a repository path the registry does not have', () => {
		expect(imageProblem(`docker.io/python@${DIGEST}`)).toContain("'<namespace>/<repository>'")
		expect(imageProblem(`docker.io/Library/python@${DIGEST}`)).toContain('lower-case path components')
		expect(imageProblem(`docker.io/library/../python@${DIGEST}`)).toContain('lower-case path components')
		expect(imageProblem(`europe-west1-docker.pkg.dev/my-project/solver@${DIGEST}`)).toContain("'<project>/<repository>/<image>'")
	})
})

describe('parseServiceOrigin', () => {
	test('reads an exact http or https origin', () => {
		expect(origin('https://api.example.com')).toEqual({ origin: 'https://api.example.com', protocol: 'https:', host: 'api.example.com', port: '' })
		expect(origin('http://data.example.com:8080')).toEqual({
			origin: 'http://data.example.com:8080',
			protocol: 'http:',
			host: 'data.example.com',
			port: '8080',
		})
	})

	test('refuses a pattern, an IP address, a path, another scheme and a non-canonical spelling', () => {
		for (
			const value of [
				'https://*.example.com',
				'https://10.0.0.1',
				'https://api.example.com/v1',
				'ftp://example.com',
				'https://API.example.com',
				'https://api.example.com:443',
				'public',
			]
		) {
			expect(parseServiceOrigin(value).ok).toBe(false)
		}
	})

	test('admits exactly the scheme, host and port', () => {
		const origins = [origin('https://api.example.com')]
		expect(serviceOriginAdmits(origins, new URL('https://api.example.com/solve?x=1'))).toBe(true)
		expect(serviceOriginAdmits(origins, new URL('http://api.example.com/solve'))).toBe(false)
		expect(serviceOriginAdmits(origins, new URL('https://api.example.com:8443/'))).toBe(false)
		expect(serviceOriginAdmits(origins, new URL('https://evil.api.example.com/'))).toBe(false)
	})
})

describe('serviceProblem', () => {
	test('admits a declaration within the bounds', () => {
		expect(serviceProblem('solver', service({ vcpu: 0.5, memoryMib: 4096, maxInstances: 20, egress: ['https://api.example.com'] }))).toBeNull()
	})

	test('refuses a name, a port, a size, a cap or an egress list outside the bounds', () => {
		expect(serviceProblem('Solver', service())).toContain('not a service name')
		expect(serviceProblem('solver', service({ port: 0 }))).toContain('port')
		expect(serviceProblem('solver', service({ vcpu: 8 }))).toContain('vCPUs')
		expect(serviceProblem('solver', service({ memoryMib: 0.5 }))).toContain('MiB')
		expect(serviceProblem('solver', service({ maxInstances: 21 }))).toContain('instances')
		expect(serviceProblem('solver', service({ egress: ['https://a.example.com', 'https://a.example.com'] }))).toContain('twice')
		expect(serviceProblem('solver', service({ egress: ['https://*.example.com'] }))).toContain('never a pattern')
		expect(serviceProblem('solver', service({ image: 'docker.io/library/python:3.12' }))).toContain('not pinned')
	})
})

describe('the canonical form', () => {
	test('keeps the digest of a contract without services, and sorts what a declaration lists', () => {
		const plain = notesArtifact
		expect(canonicalArtifactJson(plain)).not.toContain('services')
		const a = canonicalArtifactJson({
			...plain,
			services: { solver: service({ egress: ['https://b.example.com', 'https://a.example.com'] }) },
			declared: { 'rpc:solve': { sql: null, unscoped: {}, connect: [], services: ['solver'], issues: null } },
		})
		const b = canonicalArtifactJson({
			...plain,
			services: { solver: service({ egress: ['https://a.example.com', 'https://b.example.com'] }) },
			declared: { 'rpc:solve': { sql: null, unscoped: {}, connect: [], services: ['solver'], issues: null } },
		})
		expect(a).toBe(b)
	})
})
