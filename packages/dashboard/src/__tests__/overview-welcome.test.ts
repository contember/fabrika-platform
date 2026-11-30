import { describe, expect, test } from 'bun:test'
import { welcomeSteps } from '../components/overview/Welcome'
import type { DeploymentNamespaceDto, DeploymentNamespaceOperatorDto, DeploymentNamespaceState } from '../lib/api'

const namespace = (id: string, state: DeploymentNamespaceState): DeploymentNamespaceDto => ({
	id,
	env: 'prod',
	provider: 'test',
	exclusiveAppId: null,
	target: { provider: 'test', version: 1, payload: {} },
	state,
	lastError: null,
	lastErrorCode: null,
	createdAt: 1,
})

/** A provider that provisions namespaces, as Zerops does. */
const OPERATOR: DeploymentNamespaceOperatorDto = {
	presets: [{ id: 'shared', label: 'Shared', description: 'One shared database', requiresExclusiveApp: false }],
}

const steps = (items: DeploymentNamespaceDto[] | null, operator: DeploymentNamespaceOperatorDto | null = OPERATOR) =>
	welcomeSteps(items === null ? null : { items, operator })
const states = (items: DeploymentNamespaceDto[] | null, operator?: DeploymentNamespaceOperatorDto | null) =>
	steps(items, operator).map((step) => `${step.title}: ${step.state}`)
/** The steps that carry an action, by title: at most one of them is the page's filled button. */
const actions = (items: DeploymentNamespaceDto[] | null, operator?: DeploymentNamespaceOperatorDto | null) =>
	steps(items, operator).filter((step) => step.action !== undefined).map((step) => step.title)

const PATH = ['Install fabrika', 'Provision a namespace', 'Onboard an application', 'Ship the first release']
const path = (...stepStates: string[]) => PATH.map((title, index) => `${title}: ${stepStates[index]}`)

describe('the getting-started path of an installation with no application', () => {
	test('with no namespace, provisioning one is next and onboarding waits', () => {
		expect(states([])).toEqual(path('done', 'current', 'later', 'later'))
		expect(actions([])).toEqual(['Provision a namespace'])
	})

	test('a namespace still provisioning is under way, and onboarding still waits for it', () => {
		expect(states([namespace('apps-prod', 'provisioning')])).toEqual(path('done', 'running', 'later', 'later'))
		expect(states([namespace('apps-prod', 'pending')])).toEqual(path('done', 'running', 'later', 'later'))
	})

	test('a ready namespace opens onboarding, even beside a failed one', () => {
		expect(states([namespace('apps-prod', 'ready')])).toEqual(path('done', 'done', 'current', 'later'))
		expect(states([namespace('broken', 'failed'), namespace('apps-prod', 'ready')])).toEqual(path('done', 'done', 'current', 'later'))
		expect(actions([namespace('apps-prod', 'ready')])).toEqual(['Provision a namespace', 'Onboard an application'])
	})

	test('a failed namespace is reported as failed, not offered again as a fresh start', () => {
		expect(states([namespace('broken', 'failed')])).toEqual(path('done', 'failed', 'later', 'later'))
	})

	test('namespaces that could not be read point at their page rather than guess', () => {
		expect(states(null)).toEqual(path('done', 'current', 'later', 'later'))
		expect(actions(null)).toEqual(['Provision a namespace'])
	})

	test('a provider without operator-managed namespaces onboards an application directly', () => {
		expect(states([], null)).toEqual(['Install fabrika: done', 'Onboard an application: current', 'Ship the first release: later'])
		expect(actions([], null)).toEqual(['Onboard an application'])
	})

	test('a provider with no preset to provision from sends the operator to the namespaces page', () => {
		expect(states([], { presets: [] })).toEqual(path('done', 'current', 'later', 'later'))
		expect(actions([], { presets: [] })).toEqual(['Provision a namespace'])
	})
})
