// A private service in the approval diff (ADR-0097 §8): a new service, another image, port, size or instance cap is a
// `service` line, which waits for a person on a protected environment under every preset and which no plan covers; a
// new origin a service calls, and a site that newly calls a service, step off the paved road; a removal narrows. A
// contract without services shows no line of them, and a provider that runs none refuses a contract that declares one.

import type { ContractArtifact, DeclaredReach, ServiceArtifact } from '@fabrika/auth-core'
import { type AccessChangeDto, gate, PERMISSIVE_POLICY, policyFromCategories, STRICT_POLICY } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { classifyAccess, snapshotDeviations } from '../approval/diff'
import { fragmentSource, plannedEntries } from '../approval/plans/coverage'
import { assertServicesServed, ServicesUnsupported } from '../approval/publish'
import type { AccessSnapshot } from '../approval/snapshot'

const IMAGE = `docker.io/library/python@sha256:${'a'.repeat(64)}`
const OTHER_IMAGE = `docker.io/library/python@sha256:${'b'.repeat(64)}`
const reach: DeclaredReach = { sql: null, unscoped: {}, connect: [], issues: null }
const SOLVER: ServiceArtifact = { image: IMAGE, port: 8080, vcpu: null, memoryMib: null, maxInstances: 2, egress: [] }

function snapshot(services?: Readonly<Record<string, ServiceArtifact>>, callers: readonly string[] = []): AccessSnapshot {
	const contract: ContractArtifact = {
		...notesArtifact,
		declared: callers.length === 0 ? {} : { 'job:solve': { ...reach, services: callers } },
		...(services === undefined ? {} : { services }),
	}
	return { version: 1, contract, migrations: [], checker: '0.0.0' }
}

const facts = (changes: readonly AccessChangeDto[]) =>
	changes.map(({ effect, line, reason, rule, subject }) => ({ effect, line, reason, rule, subject: subject?.kind, name: subject?.name }))

describe('a private service in the approval diff', () => {
	test('a contract without services shows no line of them', () => {
		expect(classifyAccess(snapshot(), snapshot()).changes).toEqual([])
	})

	test('a new service is a service line; each origin it calls steps off the paved road', () => {
		const solver = { ...SOLVER, vcpu: 0.5, memoryMib: 4096, egress: ['https://b.example.com', 'https://a.example.com'] }
		expect(facts(classifyAccess(snapshot(), snapshot({ solver })).changes)).toEqual([
			{
				effect: 'widens',
				line:
					`New service \`solver\` runs image \`${IMAGE}\`, served on port 8080, with at least 0.5 vCPU and 4096 MiB of memory, at most 2 instances at once, with no internet access but the origins it lists`,
				reason: 'service',
				rule: 'service.added',
				subject: 'service',
				name: 'solver',
			},
			{
				effect: 'widens',
				line: 'Service `solver` calls https://a.example.com: whatever the application sends the service may go there',
				reason: 'off-road',
				rule: 'service.egress',
				subject: 'service',
				name: 'solver',
			},
			{
				effect: 'widens',
				line: 'Service `solver` calls https://b.example.com: whatever the application sends the service may go there',
				reason: 'off-road',
				rule: 'service.egress',
				subject: 'service',
				name: 'solver',
			},
		])
	})

	test('another image, port, size or cap is a service line; a smaller one narrows, but still waits for a person', () => {
		const changed = { ...SOLVER, image: OTHER_IMAGE, port: 9000, memoryMib: 1024, maxInstances: 1 }
		expect(facts(classifyAccess(snapshot({ solver: SOLVER }), snapshot({ solver: changed })).changes)).toEqual([
			{
				effect: 'widens',
				line: `Service \`solver\` runs image \`${OTHER_IMAGE}\` instead of \`${IMAGE}\``,
				reason: 'service',
				rule: 'service.image',
				subject: 'service',
				name: 'solver',
			},
			{
				effect: 'neutral',
				line: 'Service `solver` is served on port 9000 instead of 8080',
				reason: 'service',
				rule: 'service.port',
				subject: 'service',
				name: 'solver',
			},
			{
				effect: 'widens',
				line: "Service `solver` runs with at least 1024 MiB of memory, before on the provider's smallest size",
				reason: 'service',
				rule: 'service.size',
				subject: 'service',
				name: 'solver',
			},
			{
				effect: 'narrows',
				line: 'Service `solver` runs at most 1 instance at once instead of 2',
				reason: 'service',
				rule: 'service.instances',
				subject: 'service',
				name: 'solver',
			},
		])
	})

	test('more vCPU with less memory is a neutral size line, and still waits for a person', () => {
		const before = { ...SOLVER, vcpu: 1, memoryMib: 4096 }
		const after = { ...SOLVER, vcpu: 2, memoryMib: 2048 }
		expect(facts(classifyAccess(snapshot({ solver: before }), snapshot({ solver: after })).changes)).toEqual([
			expect.objectContaining({ effect: 'neutral', reason: 'service', rule: 'service.size' }),
		])
	})

	test('a dropped origin and a removed service narrow', () => {
		const calling = { ...SOLVER, egress: ['https://a.example.com'] }
		expect(facts(classifyAccess(snapshot({ solver: calling }), snapshot({ solver: SOLVER })).changes)).toEqual([
			{
				effect: 'narrows',
				line: 'Service `solver` no longer calls https://a.example.com',
				reason: undefined,
				rule: 'service.egress',
				subject: 'service',
				name: 'solver',
			},
		])
		expect(facts(classifyAccess(snapshot({ solver: SOLVER }), snapshot()).changes)).toEqual([
			{ effect: 'narrows', line: 'Service `solver` is removed', reason: undefined, rule: 'service.removed', subject: 'service', name: 'solver' },
		])
	})

	test('a site that newly calls a service steps off the paved road, and its environment lists it; one that stops narrows', () => {
		const calls = classifyAccess(snapshot({ solver: SOLVER }), snapshot({ solver: SOLVER }, ['solver'])).changes
		expect(facts(calls)).toEqual([
			{
				effect: 'widens',
				line: 'Job `solve` calls service `solver`: the service receives whatever the site sends it',
				reason: 'off-road',
				rule: 'reach.services',
				subject: 'job',
				name: 'solve',
			},
		])
		expect(snapshotDeviations(snapshot({ solver: SOLVER }, ['solver']))).toEqual([
			{ subject: 'Job `solve`', steps: ['calls service `solver`: the service receives whatever the site sends it'] },
		])
		expect(facts(classifyAccess(snapshot({ solver: SOLVER }, ['solver']), snapshot({ solver: SOLVER })).changes)).toEqual([
			{
				effect: 'narrows',
				line: 'Job `solve` no longer calls service `solver`',
				reason: undefined,
				rule: 'reach.services',
				subject: 'job',
				name: 'solve',
			},
		])
	})
})

describe('a service line at the gate', () => {
	const changes = classifyAccess(snapshot({ solver: SOLVER }), snapshot({ solver: { ...SOLVER, image: OTHER_IMAGE } })).changes

	test('waits for a person under every preset, and a plan that covers everything does not let it through', () => {
		const everything = { covers: () => true }
		for (const policy of [STRICT_POLICY, PERMISSIVE_POLICY, policyFromCategories([])]) {
			expect(gate({ lines: changes }, policy, everything)).toMatchObject({ kind: 'wait', mode: 'person' })
		}
	})

	test("a plan entry binds the service's own declaration", () => {
		const before = snapshot({ solver: SOLVER })
		const after = snapshot({ solver: { ...SOLVER, egress: ['https://a.example.com'] } })
		const lines = classifyAccess(before, after).changes
		expect(plannedEntries(fragmentSource(before), fragmentSource(after), lines).map((entry) => entry.subject)).toEqual(['service:solver'])
	})
})

describe('a provider that runs no service', () => {
	test('refuses a contract that declares one, and logs why', () => {
		const logged: string[] = []
		expect(() => assertServicesServed(snapshot({ solver: SOLVER }), false, (line) => logged.push(line))).toThrow(ServicesUnsupported)
		expect(logged).toEqual(["access: the contract declares the private service `solver`, which this environment's provider does not run"])
	})

	test('passes a contract without one, and any contract where the provider runs services', () => {
		expect(() => assertServicesServed(snapshot(), false, () => {})).not.toThrow()
		expect(() => assertServicesServed(snapshot({ solver: SOLVER }), true, () => {})).not.toThrow()
	})
})
