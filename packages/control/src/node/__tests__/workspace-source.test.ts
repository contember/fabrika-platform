import { decodeZeropsSourceWorkspaceRequest, ZEROPS_SOURCE_WORKSPACE_PATH_V2, type ZeropsSourceErrorCode } from '@fabrika/provider-zerops'
import { describe, expect, test } from 'bun:test'
import { WorkspaceSourceError, type WorkspaceSourceErrorKind } from '../../workspace-source-port'
import { HttpZeropsSourceClient, ZEROPS_SOURCE_REQUEST_TIMEOUTS_MS, ZEROPS_SOURCE_RESPONSE_MAX_BYTES, type ZeropsSourceFetch } from '../source-client'
import { zeropsWorkspaceSource } from '../workspace-source'

const ORIGIN = 'http://source:3000'
const RPC_KEY = 'source-rpc-key-that-is-at-least-32-characters'
const HEAD = 'a'.repeat(40)
const TARGET = { connectionId: 'conn-acme', installationId: 45, owner: 'acme', repository: 'shop' }
const signal = new AbortController().signal

const json = (value: unknown, status = 200): Response =>
	new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function source(answer: (body: unknown) => Response) {
	const requests: { url: string; authorization: string | null; body: unknown }[] = []
	const fetch: ZeropsSourceFetch = (url, init) => {
		const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : 'null')
		requests.push({ url, authorization: new Headers(init.headers).get('authorization'), body })
		return Promise.resolve(answer(body))
	}
	return { port: zeropsWorkspaceSource(new HttpZeropsSourceClient({ origin: ORIGIN, rpcKey: RPC_KEY, fetch })), requests }
}

describe('the Zerops workspace source client', () => {
	test('sends the frozen wire request with the RPC key and decodes the matching result', async () => {
		const { port, requests } = source(() => json({ protocolVersion: 2, result: { kind: 'read-branch', sha: HEAD } }))
		expect(await port.readBranch({ target: TARGET, branch: 'main', signal })).toBe(HEAD)
		expect(requests).toHaveLength(1)
		expect(requests[0]?.url).toBe(`${ORIGIN}${ZEROPS_SOURCE_WORKSPACE_PATH_V2}`)
		expect(requests[0]?.authorization).toBe(`Bearer ${RPC_KEY}`)
		expect(decodeZeropsSourceWorkspaceRequest(requests[0]?.body)).toEqual({
			protocolVersion: 2,
			binding: { connectionId: 'conn-acme', installationId: 45 },
			repository: { owner: 'acme', name: 'shop' },
			operation: { kind: 'read-branch', branch: 'main' },
		})
	})

	test('a commit carries the batch, and a pull request answers its number', async () => {
		const { port, requests } = source((body) =>
			decodeZeropsSourceWorkspaceRequest(body).operation.kind === 'commit'
				? json({ protocolVersion: 2, result: { kind: 'commit', sha: 'b'.repeat(40) } })
				: json({ protocolVersion: 2, result: { kind: 'pull-request', number: 3, url: 'https://github.com/acme/shop/pull/3', created: false } })
		)
		const commit = {
			branch: 'fabrika/w1',
			expectedHeadSha: HEAD,
			message: 'm',
			author: { name: 'Ada', email: 'p1@users.noreply.fabrika' },
			changes: [{ path: 'a.txt', content: 'a' }, { path: 'b.txt', content: null }],
		}
		expect(await port.commit({ target: TARGET, signal, ...commit })).toBe('b'.repeat(40))
		expect(decodeZeropsSourceWorkspaceRequest(requests[0]?.body).operation).toEqual({ kind: 'commit', ...commit })
		expect(await port.openPullRequest({ target: TARGET, signal, head: 'fabrika/w1', base: 'main', title: 't', body: '' })).toEqual({
			number: 3,
			url: 'https://github.com/acme/shop/pull/3',
			created: false,
		})
	})

	test('maps Source error codes to classified workspace errors', async () => {
		const cases: [ZeropsSourceErrorCode, number, WorkspaceSourceErrorKind][] = [
			['stale_head', 409, 'stale_head'],
			['ref_not_found', 404, 'not_found'],
			['commit_mismatch', 409, 'conflict'],
			['invalid_request', 400, 'invalid_request'],
			['internal', 504, 'unavailable'],
		]
		for (const [code, status, kind] of cases) {
			const { port } = source(() => json({ error: { code, stage: 'workspace', retryable: false } }, status))
			const failure = await port.readBranch({ target: TARGET, branch: 'main', signal }).catch((error: unknown) => error)
			expect(failure).toBeInstanceOf(WorkspaceSourceError)
			expect(failure).toMatchObject({ kind })
		}
	})

	test('a result of another kind, a malformed body, or a refused request is never trusted', async () => {
		const mismatched = source(() => json({ protocolVersion: 2, result: { kind: 'create-branch', sha: HEAD } }))
		await expect(mismatched.port.readBranch({ target: TARGET, branch: 'main', signal })).rejects.toMatchObject({ kind: 'unavailable' })
		const malformed = source(() => new Response('not json', { status: 200 }))
		await expect(malformed.port.readBranch({ target: TARGET, branch: 'main', signal })).rejects.toMatchObject({ kind: 'unavailable' })
		const invalid = source(() => json({}))
		await expect(invalid.port.createBranch({ target: TARGET, branch: 'main', fromSha: HEAD, signal })).rejects.toMatchObject({
			kind: 'invalid_request',
		})
		expect(invalid.requests).toEqual([])
	})

	test('a workspace response may exceed the small control response bound, and waits past Source deadline', async () => {
		const files = Array.from({ length: 4 }, (_, index) => ({ path: `f${index}.txt`, content: 'x'.repeat(40_000) }))
		const { port } = source(() => json({ protocolVersion: 2, result: { kind: 'read-files', commitSha: HEAD, files } }))
		const read = await port.readFiles({ target: TARGET, commitSha: HEAD, paths: files.map((file) => file.path), signal })
		expect(JSON.stringify(read).length).toBeGreaterThan(ZEROPS_SOURCE_RESPONSE_MAX_BYTES)
		expect(ZEROPS_SOURCE_REQUEST_TIMEOUTS_MS.workspace).toBeGreaterThan(60_000)
	})
})
