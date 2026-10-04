import type { ExecutionAccess, ExecutionAttempt } from '@fabrika/provider-contract'
import { type CheckInput, hash, type SwarmVmConfigInput } from '../src/broker-protocol'

export const witnessImage = 'oven/bun@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4'
export const approvedRecipe: CheckInput['recipe'] = {
	image: witnessImage,
	command: 'bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js',
	network: 'none',
	uidContract: 'non-root',
	memory: '256m',
	cpus: '1',
	pids: 64,
	format: 1,
}
export const providerConfig: SwarmVmConfigInput = {
	installationId: '11111111-1111-4111-8111-111111111111',
	poolBindingReference: '22222222-2222-4222-8222-222222222222',
	apiOrigin: 'http://swarm.invalid',
	apiToken: 'PRIVATE_API_TOKEN_NEVER_IN_OUTPUT',
	encryptionKey: new Uint8Array(32),
	brokerPath: '/opt/fabrika/swarmvm-broker',
	brokerSha256: 'b'.repeat(64),
	brokerProtocol: 1,
	recipe: approvedRecipe,
	recipeDigest: hash(JSON.stringify(approvedRecipe)),
}
export function executionAttempt(): ExecutionAttempt {
	return {
		installationId: providerConfig.installationId,
		operationId: crypto.randomUUID(),
		attemptId: crypto.randomUUID(),
		projectId: crypto.randomUUID(),
		revisionId: crypto.randomUUID(),
		revisionDigest: 'a'.repeat(64),
		holder: 'control-worker',
		fence: 1,
	}
}
export function checkInput(): CheckInput {
	return {
		kind: 'check',
		recipe: { ...approvedRecipe },
		recipeDigest: providerConfig.recipeDigest,
		timeoutMs: 10000,
		files: [
			{ path: 'src/app.ts', content: 'export const answer = 42' },
			{ path: 'src/server.ts', content: "import { answer } from './app'; export { answer }" },
			{
				path: 'src/app.test.ts',
				content: "import { test, expect } from 'bun:test'; import { answer } from './app'; test('answer', () => expect(answer).toBe(42))",
			},
			{ path: '.fabrika/intent/brief.md', content: '# Test application' },
		],
	}
}
export function executionAccess(): ExecutionAccess {
	return { signal: new AbortController().signal, assertCurrent: async () => {} }
}
export class Gate {
	readonly promise: Promise<void>
	release: () => void = () => {}
	constructor() {
		this.promise = new Promise((resolve) => {
			this.release = resolve
		})
	}
}
