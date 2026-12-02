import type { RunLogLine } from '@fabrika/control-contract'
import type { RunnerStatus } from '@fabrika/provider-cloudflare/runner'
import { expect, test } from 'bun:test'
import { backstopPayloadSchema, parseRunLogLine, parseRunnerStatus } from '../protocol'

test('status and NDJSON keep IAM report bytes and strip undeclared fields', () => {
	const report = { app: 'app', schemaJson: ' { "scopes": [] } ' }
	const status = { runId: 'run', state: 'succeeded', startedAt: 1, iamReconcile: report } satisfies RunnerStatus
	expect(parseRunnerStatus({ ...status, iamReconcile: { ...report, extension: 1 }, extension: { future: true } }, 'run')).toEqual(status)
	const line = { ts: 1, stream: 'stdout', text: 'output' } satisfies RunLogLine
	expect(parseRunLogLine(JSON.stringify({ ...line, extension: true }))).toEqual(line)
})

test('status rejects malformed nested reports and explicit null optional fields', () => {
	const status = { runId: 'run', state: 'succeeded', startedAt: 1 }
	for (const patch of [{ iamReconcile: null }, { iamReconcile: { app: 42, schemaJson: '{}' } }, { exitCode: null }, { artifactState: 'unknown' }]) {
		expect(() => parseRunnerStatus({ ...status, ...patch }, 'run')).toThrow('runner returned malformed status')
	}
})

test('scheduled backstop payload requires a finite deadline and projects scheduling fields', () => {
	expect(backstopPayloadSchema.parse({ runId: 'run', deadline: 123, extra: true })).toEqual({ runId: 'run', deadline: 123 })
	for (const payload of [null, {}, { runId: 1, deadline: 123 }, { runId: 'run', deadline: '123' }, { runId: 'run', deadline: Infinity }]) {
		expect(backstopPayloadSchema.safeParse(payload).success).toBe(false)
	}
})

test("status carries the code update delay a newer runner deployed with, accepts an older runner's without one, and refuses one Cloudflare would not take", () => {
	const status = { runId: 'run', state: 'succeeded', startedAt: 1 } satisfies RunnerStatus
	expect(parseRunnerStatus(status, 'run')).toEqual(status)
	expect(parseRunnerStatus({ ...status, codeUpdateDelaySeconds: 300 }, 'run')).toEqual({ ...status, codeUpdateDelaySeconds: 300 })
	for (const codeUpdateDelaySeconds of [-1, 86_401, 1.5, Infinity, '300', null]) {
		expect(() => parseRunnerStatus({ ...status, codeUpdateDelaySeconds }, 'run')).toThrow('runner returned malformed status')
	}
})
