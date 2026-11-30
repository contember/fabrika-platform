import { describe, expect, test } from 'bun:test'
import { welcomeSteps } from '../components/overview/Welcome'
import type { DeploymentNamespaceDto, DeploymentNamespaceState } from '../lib/api'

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

const states = (namespaces: DeploymentNamespaceDto[] | null) => welcomeSteps(namespaces).map((step) => step.state)
/** The steps that carry an action, by title: at most one of them is the page's filled button. */
const actions = (namespaces: DeploymentNamespaceDto[] | null) =>
	welcomeSteps(namespaces).filter((step) => step.action !== undefined).map((step) => step.title)

describe('the getting-started path of an installation with no application', () => {
	test('with no namespace, provisioning one is next and onboarding waits', () => {
		expect(states([])).toEqual(['done', 'current', 'later', 'later'])
		expect(actions([])).toEqual(['Provision a namespace'])
	})

	test('a namespace still provisioning is under way, and onboarding still waits for it', () => {
		expect(states([namespace('apps-prod', 'provisioning')])).toEqual(['done', 'running', 'later', 'later'])
		expect(states([namespace('apps-prod', 'pending')])).toEqual(['done', 'running', 'later', 'later'])
	})

	test('a ready namespace opens onboarding, even beside a failed one', () => {
		expect(states([namespace('apps-prod', 'ready')])).toEqual(['done', 'done', 'current', 'later'])
		expect(states([namespace('broken', 'failed'), namespace('apps-prod', 'ready')])).toEqual(['done', 'done', 'current', 'later'])
		expect(actions([namespace('apps-prod', 'ready')])).toEqual(['Provision a namespace', 'Onboard an application'])
	})

	test('a failed namespace is reported as failed, not offered again as a fresh start', () => {
		expect(states([namespace('broken', 'failed')])).toEqual(['done', 'failed', 'later', 'later'])
	})

	test('namespaces that could not be read point at their page rather than guess', () => {
		expect(states(null)).toEqual(['done', 'current', 'later', 'later'])
		expect(actions(null)).toEqual(['Provision a namespace'])
	})
})
