import { describe, expect, test } from 'bun:test'
import type {
	EditGitWorkspaceRequest,
	GitWorkspaceOperationDto,
	GitWorkspacePreviewDto,
	GitWorkspaceResultDto,
	GitWorkspaceSourceAuthorityDto,
	GitWorkspaceSourceOperationDto,
	GitWorkspaceTreeEntryDto,
} from '../index.js'
import {
	assertGitWorkspaceTree,
	gitWorkspaceSourceRequestSha256,
	parseCreateGitWorkspacePullRequestRequest,
	parseCreateGitWorkspaceRequest,
	parseEditGitWorkspaceRequest,
	parseGetGitWorkspaceBindingRequest,
	parseGetGitWorkspaceOperationRequest,
	parseGetGitWorkspaceRequest,
	parseGitWorkspace,
	parseGitWorkspaceBinding,
	parseGitWorkspaceFiles,
	parseGitWorkspaceList,
	parseGitWorkspaceOperation,
	parseGitWorkspacePath,
	parseGitWorkspacePreview,
	parseGitWorkspaceReadPath,
	parseGitWorkspaceSourceBindingRequest,
	parseGitWorkspaceSourceRequest,
	parseGitWorkspaceTree,
	parseListGitWorkspaceFilesRequest,
	parseListGitWorkspacesRequest,
	parsePreviewGitWorkspaceRequest,
	parseReadGitWorkspaceFilesRequest,
} from '../index.js'

const sha = 'a'.repeat(40)
const otherSha = 'b'.repeat(40)
const identity = { workspaceId: 'workspace-1', operationId: 'operation-1' }
const previewRequest = { ...identity, expectedHeadSha: sha }
const create = { bindingId: 'binding-1', operationId: 'create-1', expectedHeadSha: sha }
const edit: EditGitWorkspaceRequest = {
	...previewRequest,
	message: 'Update app',
	files: [{ kind: 'put', path: 'src/app.ts', content: 'export const value = 1\n' }],
}
const read = { workspaceId: identity.workspaceId, commitSha: sha, paths: ['src/app.ts'] }
const listFiles = { workspaceId: identity.workspaceId, commitSha: sha }
const pullRequest = { ...previewRequest, title: 'Update app', body: 'Summary\n\nDetails' }
const workspace = {
	id: identity.workspaceId,
	bindingId: create.bindingId,
	ownerId: 'user-1',
	repository: { owner: 'example', name: 'app' },
	baseRef: 'refs/heads/main',
	workingRef: 'refs/heads/workspace-1',
	appId: 'app',
	env: 'preview-1',
	previewOrigin: null,
	headSha: sha,
}
const authority: GitWorkspaceSourceAuthorityDto = {
	workspaceId: workspace.id,
	bindingId: workspace.bindingId,
	workingRef: workspace.workingRef,
	source: {
		provider: 'zerops',
		connectionId: 'connection-1',
		installationId: 1,
		owner: workspace.repository.owner,
		repository: workspace.repository.name,
		baseRef: workspace.baseRef,
		ref: workspace.workingRef,
	},
	registration: { appId: workspace.appId, env: workspace.env, provider: 'zerops', sha256: 'c'.repeat(64) },
	actor: { principalId: 'user-1', actorId: 'agent-1', delegationId: 'delegation-1' },
}
const preview: GitWorkspacePreviewDto = {
	workspaceId: workspace.id,
	requestedSha: sha,
	activeSha: otherSha,
	runId: 'run-1',
	runStatus: 'running',
	versionId: 'version-old',
	status: 'building',
	previewOrigin: 'https://preview.example.com',
}

describe('Git workspace public boundary', () => {
	test('parses each narrow public request and bounded text edits', () => {
		expect(parseCreateGitWorkspaceRequest(create)).toEqual(create)
		expect(parseGetGitWorkspaceRequest({ workspaceId: workspace.id })).toEqual({ workspaceId: workspace.id })
		expect(parseListGitWorkspacesRequest({ bindingId: create.bindingId, cursor: 'cursor', limit: 20 })).toEqual({
			bindingId: create.bindingId,
			cursor: 'cursor',
			limit: 20,
		})
		expect(parseReadGitWorkspaceFilesRequest(read)).toEqual(read)
		expect(parseEditGitWorkspaceRequest(edit)).toEqual(edit)
		expect(parseEditGitWorkspaceRequest({ ...edit, files: [{ kind: 'put', path: 'src/emoji.txt', content: 'Hello 🌍' }] }).files).toEqual([
			{ kind: 'put', path: 'src/emoji.txt', content: 'Hello 🌍' },
		])
		expect(parseEditGitWorkspaceRequest({ ...edit, files: [{ kind: 'delete', path: 'src/old.ts' }] }).files).toEqual([
			{ kind: 'delete', path: 'src/old.ts' },
		])
		expect(parsePreviewGitWorkspaceRequest(previewRequest)).toEqual(previewRequest)
		expect(parseCreateGitWorkspacePullRequestRequest(pullRequest)).toEqual(pullRequest)
		expect(parseGetGitWorkspaceOperationRequest(identity)).toEqual(identity)
	})

	test('rejects authority injection and unknown keys on every public input', () => {
		const requests = [
			{ parse: parseGetGitWorkspaceBindingRequest, value: { bindingId: create.bindingId } },
			{ parse: parseListGitWorkspaceFilesRequest, value: listFiles },
			{ parse: parseCreateGitWorkspaceRequest, value: create },
			{ parse: parseGetGitWorkspaceRequest, value: { workspaceId: workspace.id } },
			{ parse: parseListGitWorkspacesRequest, value: { bindingId: create.bindingId } },
			{ parse: parseReadGitWorkspaceFilesRequest, value: read },
			{ parse: parseEditGitWorkspaceRequest, value: edit },
			{ parse: parsePreviewGitWorkspaceRequest, value: previewRequest },
			{ parse: parseCreateGitWorkspacePullRequestRequest, value: pullRequest },
			{ parse: parseGetGitWorkspaceOperationRequest, value: identity },
		]
		for (const { parse, value } of requests) {
			for (const field of ['actor', 'ownerId', 'source', 'registration', 'projectId', 'serviceId', 'recipe', 'allowlist', 'workingRef', 'unknown']) {
				expect(() => parse({ ...value, [field]: 'injected' })).toThrow()
			}
		}
		expect(() => parseEditGitWorkspaceRequest({ ...edit, files: [{ kind: 'delete', path: 'src/a.ts', content: 'ignored' }] })).toThrow()
		expect(() => parseEditGitWorkspaceRequest({ ...edit, files: [{ ...edit.files[0], actor: authority.actor }] })).toThrow()
	})

	test('preserves unsafe and protected path rejection for edits', () => {
		for (
			const path of [
				'',
				'/src/a.ts',
				'../a',
				'a/../b',
				'./a',
				'a//b',
				'a\\b',
				'a\u0000b',
				'a%2fb',
				'a:b',
				'a./b',
				'.git/config',
				'.gitmodules',
				'.gitattributes',
				'src/.GiT/config',
				'.github/workflows/deploy.yml',
				'.GITHUB/workflows/test.yml',
				'fabrika.config.ts',
				'nested/fabrika.config.js',
				'zerops.yaml',
				'zerops-import.yml',
				'wrangler.jsonc',
				'oblaka.ts',
				'.fabrika/recipe.json',
				'infra/service.yml',
				'infrastructure/main.ts',
				'main.tf',
				'Dockerfile',
				'compose.yaml',
				'Caddyfile',
			]
		) {
			expect(() => parseGitWorkspacePath(path)).toThrow()
			expect(() => parseEditGitWorkspaceRequest({ ...edit, files: [{ kind: 'put', path, content: '' }] })).toThrow()
		}
		for (const path of ['src/index.ts', 'package.json', 'migrations/0001.sql', 'public/logo.svg', 'bun.lock']) {
			expect(parseGitWorkspacePath(path)).toBe(path)
		}
	})

	test('requires exact lower-case full Git SHAs', () => {
		for (const bad of [null, undefined, 'main', 'HEAD', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40)]) {
			expect(() => parseCreateGitWorkspaceRequest({ ...create, expectedHeadSha: bad })).toThrow()
			expect(() => parseEditGitWorkspaceRequest({ ...edit, expectedHeadSha: bad })).toThrow()
			expect(() => parsePreviewGitWorkspaceRequest({ ...previewRequest, expectedHeadSha: bad })).toThrow()
			expect(() => parseCreateGitWorkspacePullRequestRequest({ ...pullRequest, expectedHeadSha: bad })).toThrow()
			expect(() => parseReadGitWorkspaceFilesRequest({ ...read, commitSha: bad })).toThrow()
			expect(() => parseListGitWorkspaceFilesRequest({ ...listFiles, commitSha: bad })).toThrow()
		}
	})

	test('bounds pull request titles to 256 UTF-8 bytes at both request boundaries', () => {
		for (const title of ['a'.repeat(256), 'é'.repeat(128), '🌍'.repeat(64)]) {
			const request = { ...pullRequest, title }
			const operation: GitWorkspaceSourceOperationDto = { kind: 'pull-request', request }
			expect(parseCreateGitWorkspacePullRequestRequest(request).title).toBe(title)
			expect(parseGitWorkspaceSourceRequest({ authority, operation }).operation).toEqual(operation)
		}
		for (const title of ['a'.repeat(257), `${'é'.repeat(128)}a`, `${'🌍'.repeat(64)}a`, '', 'invalid\ntitle', 'invalid\u0000title']) {
			const request = { ...pullRequest, title }
			expect(() => parseCreateGitWorkspacePullRequestRequest(request)).toThrow()
			expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { kind: 'pull-request', request } })).toThrow()
		}
	})

	test('bounds pull request bodies to 16 KiB of valid UTF-8 including multibyte text', () => {
		for (const body of ['', 'a'.repeat(16384), 'é'.repeat(8192), '🌍'.repeat(4096)]) {
			expect(parseCreateGitWorkspacePullRequestRequest({ ...pullRequest, body }).body).toBe(body)
		}
		for (const body of ['a'.repeat(16385), `${'é'.repeat(8192)}a`, `${'🌍'.repeat(4096)}a`, '\u0000', '\ud800']) {
			expect(() => parseCreateGitWorkspacePullRequestRequest({ ...pullRequest, body })).toThrow()
			expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { kind: 'pull-request', request: { ...pullRequest, body } } })).toThrow()
		}
	})

	test('enforces byte bounds, path count and duplicates before effects', () => {
		const file = { kind: 'put', path: 'a', content: 'x'.repeat(65536) }
		expect(parseEditGitWorkspaceRequest({ ...edit, files: [file] }).files).toHaveLength(1)
		for (const content of ['x'.repeat(65537), 'é'.repeat(32769), '\u0000', '\ud800']) {
			expect(() => parseEditGitWorkspaceRequest({ ...edit, files: [{ ...file, content }] })).toThrow()
		}
		expect(() => parseEditGitWorkspaceRequest({ ...edit, files: [file, { ...file, path: 'b' }, { ...file, path: 'c' }, { ...file, path: 'd' }] }))
			.toThrow()
		const paths = Array.from({ length: 100 }, (_, i) => `src/${i}.ts`)
		expect(parseReadGitWorkspaceFilesRequest({ ...read, paths }).paths).toHaveLength(100)
		for (const invalid of [[], [...paths, 'extra'], ['a', 'a']]) {
			expect(() => parseReadGitWorkspaceFilesRequest({ ...read, paths: invalid })).toThrow()
			expect(() => parseEditGitWorkspaceRequest({ ...edit, files: invalid.map((path) => ({ kind: 'delete', path })) })).toThrow()
		}
		expect(() => parseListGitWorkspacesRequest({ bindingId: create.bindingId, limit: 101 })).toThrow()
	})
})

describe('Git workspace discovery', () => {
	test('discovers a binding before a workspace exists and supplies the create precondition', () => {
		const request = { bindingId: create.bindingId }
		expect(parseGetGitWorkspaceBindingRequest(request)).toEqual(request)
		const privateRequest = {
			...request,
			source: { ...authority.source, ref: authority.source.baseRef },
			registration: authority.registration,
			actor: authority.actor,
		}
		expect(parseGitWorkspaceSourceBindingRequest(privateRequest)).toEqual(privateRequest)
		const binding = {
			...request,
			repository: workspace.repository,
			baseRef: workspace.baseRef,
			baseSha: sha,
			appId: workspace.appId,
			env: workspace.env,
			previewOrigin: null,
		}
		const parsed = parseGitWorkspaceBinding(binding)
		expect(parsed).toEqual(binding)
		expect(parseCreateGitWorkspaceRequest({ bindingId: parsed.bindingId, operationId: create.operationId, expectedHeadSha: parsed.baseSha })).toEqual(
			create,
		)
		for (const field of ['workspaceId', 'workingRef', 'allowlist', 'recipe', 'unknown']) {
			expect(() => parseGetGitWorkspaceBindingRequest({ ...request, [field]: 'injected' })).toThrow()
			expect(() => parseGitWorkspaceSourceBindingRequest({ ...privateRequest, [field]: 'injected' })).toThrow()
			expect(() => parseGitWorkspaceBinding({ ...binding, [field]: 'injected' })).toThrow()
		}
		for (const baseSha of [null, 'main', 'a'.repeat(39)]) expect(() => parseGitWorkspaceBinding({ ...binding, baseSha })).toThrow()
		expect(() => parseGitWorkspaceBinding({ ...binding, baseRef: 'refs/tags/v1' })).toThrow()
		expect(() => parseGitWorkspaceBinding({ ...binding, previewOrigin: 'https://preview.example.com/path' })).toThrow()
		expect(() => parseGitWorkspaceBinding({ ...binding, repository: { ...workspace.repository, token: 'secret' } })).toThrow()
		expect(() => parseGitWorkspaceSourceBindingRequest({ ...privateRequest, registration: { ...authority.registration, provider: 'cloudflare' } }))
			.toThrow()
		expect(() => parseGitWorkspaceSourceBindingRequest({ ...privateRequest, actor: { ...authority.actor, administrator: true } })).toThrow()
	})

	test('lists root or immediate directory children with explicit unsupported entries', () => {
		expect(parseListGitWorkspaceFilesRequest(listFiles)).toEqual(listFiles)
		expect(parseListGitWorkspaceFilesRequest({ ...listFiles, directory: '.fabrika' })).toEqual({ ...listFiles, directory: '.fabrika' })
		const entries: GitWorkspaceTreeEntryDto[] = [
			{ path: 'src/app.ts', kind: 'file' },
			{ path: 'src/components', kind: 'directory' },
			{ path: 'src/link', kind: 'unsupported' },
		]
		const tree = { ...listFiles, entries }
		expect(parseGitWorkspaceTree(tree)).toEqual(tree)
		expect(assertGitWorkspaceTree({ ...listFiles, directory: 'src' }, tree)).toEqual(tree)
		expect(assertGitWorkspaceTree(listFiles, { ...listFiles, entries: [{ path: 'src', kind: 'directory' }] }).entries).toHaveLength(1)
		expect(assertGitWorkspaceTree(listFiles, { ...listFiles, entries: [] }).entries).toEqual([])
		expect(() => assertGitWorkspaceTree(listFiles, tree)).toThrow()
		expect(() => assertGitWorkspaceTree({ ...listFiles, directory: 'other' }, tree)).toThrow()
		expect(() => assertGitWorkspaceTree({ ...listFiles, directory: 'src', commitSha: otherSha }, tree)).toThrow()
		expect(() => assertGitWorkspaceTree({ ...listFiles, directory: 'src', workspaceId: 'other' }, tree)).toThrow()
		expect(() => parseGitWorkspaceTree({ ...tree, entries: [...entries, { path: 'src/components/button.ts', kind: 'file' }] })).toThrow()
		for (const kind of ['symlink', 'submodule', '100644', null]) {
			expect(() => parseGitWorkspaceTree({ ...tree, entries: [{ path: 'src/a', kind }] })).toThrow()
		}
		expect(() => parseGitWorkspaceTree({ ...tree, entries: [{ path: 'src/a', kind: 'file', content: 'extra' }] })).toThrow()
	})

	test('refuses oversized, truncated, duplicate and unsafe directory listings', () => {
		const entries: GitWorkspaceTreeEntryDto[] = Array.from({ length: 100 }, (_, i) => ({ path: `src/${i}.ts`, kind: 'file' }))
		const tree = { ...listFiles, entries }
		expect(parseGitWorkspaceTree(tree).entries).toHaveLength(100)
		expect(() => parseGitWorkspaceTree({ ...tree, entries: [...entries, { path: 'src/extra', kind: 'file' }] })).toThrow()
		expect(() => parseGitWorkspaceTree({ ...tree, truncated: true })).toThrow()
		expect(() => parseGitWorkspaceTree({ ...tree, entries: [{ path: 'a', kind: 'file' }, { path: 'a', kind: 'directory' }] })).toThrow()
		for (const directory of ['', '.', '/', '../src', '.git', '.aws', 'src/', undefined]) {
			expect(() => parseListGitWorkspaceFilesRequest({ ...listFiles, directory })).toThrow()
		}
		expect(() => parseListGitWorkspaceFilesRequest({ ...listFiles, recursive: true })).toThrow()
		expect(() => parseListGitWorkspaceFilesRequest({ ...listFiles, cursor: 'cursor' })).toThrow()
		expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { kind: 'list-files', request: { ...listFiles, workspaceId: 'other' } } }))
			.toThrow()
	})

	test('allows inspecting recipes and deployment configuration without permitting edits', () => {
		for (const path of ['.fabrika/recipe.json', 'zerops.yaml', 'fabrika.config.ts', '.github/workflows/deploy.yml', 'infra/main.tf']) {
			expect(parseGitWorkspaceReadPath(path)).toBe(path)
			expect(parseReadGitWorkspaceFilesRequest({ ...read, paths: [path] }).paths).toEqual([path])
			expect(parseGitWorkspaceFiles({ ...listFiles, files: [{ path, content: '{}' }] }).files).toEqual([{ path, content: '{}' }])
			expect(parseGitWorkspaceTree({ ...listFiles, entries: [{ path, kind: 'file' }] }).entries).toEqual([{ path, kind: 'file' }])
			for (const kind of ['put', 'delete']) {
				expect(() => parseEditGitWorkspaceRequest({ ...edit, files: [{ kind, path, ...(kind === 'put' ? { content: '{}' } : {}) }] })).toThrow()
			}
		}
		for (const path of ['.env.example', '.env.sample', '.env.template']) expect(parseGitWorkspaceReadPath(path)).toBe(path)
	})

	test('denies unsafe paths and credential files through every read boundary', () => {
		for (
			const path of [
				'',
				'/src/a',
				'../a',
				'./a',
				'a/../b',
				'a//b',
				'a\\b',
				'a\u0000b',
				'a%2fb',
				'a:b',
				'a./b',
				'.git/config',
				'src/.GiT/config',
				'.env',
				'src/.env.production',
				'.ssh/id_ed25519',
				'.aws/credentials',
				'.npmrc',
				'.netrc',
				'.pypirc',
				'.git-credentials',
				'credentials.json',
				'keys/private.pem',
				'tls/private.key',
				'certificate.pfx',
				'identity.p12',
				'id_rsa',
				'state.tfstate',
				'state.tfstate.backup',
			]
		) {
			expect(() => parseGitWorkspaceReadPath(path)).toThrow()
			expect(() => parseReadGitWorkspaceFilesRequest({ ...read, paths: [path] })).toThrow()
			expect(() => parseListGitWorkspaceFilesRequest({ ...listFiles, directory: path })).toThrow()
			expect(() => parseGitWorkspaceFiles({ ...listFiles, files: [{ path, content: 'secret' }] })).toThrow()
			expect(() => parseGitWorkspaceTree({ ...listFiles, entries: [{ path, kind: 'file' }] })).toThrow()
		}
	})
})

describe('Git workspace parsed responses', () => {
	test('keeps metadata, exact-commit contents and preview observations separate', () => {
		expect(parseGitWorkspace(workspace)).toEqual(workspace)
		expect(parseGitWorkspace({ ...workspace, headSha: null }).headSha).toBeNull()
		expect(parseGitWorkspaceList({ items: [workspace], nextCursor: null }).items).toEqual([workspace])
		expect(parseGitWorkspaceList({ items: [], nextCursor: null }).items).toEqual([])
		const files = { workspaceId: workspace.id, commitSha: sha, files: [{ path: 'src/a.ts', content: '' }, { path: 'src/b.ts', content: null }] }
		expect(parseGitWorkspaceFiles(files)).toEqual(files)
		expect(parseGitWorkspacePreview(preview)).toEqual(preview)
		expect(parseGitWorkspacePreview({ ...preview, status: 'failed', runStatus: 'failed' }).activeSha).toBe(otherSha)
		expect(parseGitWorkspacePreview({ ...preview, status: 'active', activeSha: sha }).status).toBe('active')
		expect(() => parseGitWorkspacePreview({ ...preview, status: 'active' })).toThrow()
		expect(() => parseGitWorkspacePreview({ ...preview, runId: null })).toThrow()
		for (const previewOrigin of ['https://user:pass@example.com', 'https://example.com/path', 'https://example.com/', 'http://example.com']) {
			expect(() => parseGitWorkspace({ ...workspace, previewOrigin })).toThrow()
		}
		expect(() => parseGitWorkspace({ ...workspace, workingRef: workspace.baseRef })).toThrow()
		expect(() => parseGitWorkspace({ ...workspace, repository: { ...workspace.repository, token: 'secret' } })).toThrow()
	})

	test('parses narrow operation states and rejects contradictory receipts', () => {
		const states: GitWorkspaceOperationDto['state'][] = ['not-found', 'pending', 'running', 'indeterminate']
		for (const state of states) {
			expect(parseGitWorkspaceOperation({ ...identity, state }).state).toBe(state)
			expect(() => parseGitWorkspaceOperation({ ...identity, state, result: { kind: 'edit', headSha: sha } })).toThrow()
		}
		expect(parseGitWorkspaceOperation({ ...identity, state: 'failed', failureCode: 'stale-head' }).state).toBe('failed')
		const results: GitWorkspaceResultDto[] = [
			{ kind: 'create', workspace },
			{ kind: 'edit', headSha: sha },
			{ kind: 'preview', preview },
			{ kind: 'pull-request', number: 3, url: 'https://github.com/example/app/pull/3', headSha: sha },
		]
		for (const result of results) {
			expect(parseGitWorkspaceOperation({ ...identity, state: 'completed', result })).toEqual({ ...identity, state: 'completed', result })
			expect(() => parseGitWorkspaceOperation({ ...identity, state: 'completed', result: { ...result, unknown: true } })).toThrow()
		}
		expect(() => parseGitWorkspaceOperation({ ...identity, state: 'completed', result: { kind: 'create', workspace: { ...workspace, id: 'other' } } }))
			.toThrow()
		expect(() =>
			parseGitWorkspaceOperation({ ...identity, state: 'completed', result: { kind: 'preview', preview: { ...preview, workspaceId: 'other' } } })
		).toThrow()
		expect(() => parseGitWorkspaceFiles({ workspaceId: workspace.id, commitSha: sha, files: [{ path: 'a', content: 'x'.repeat(65537) }] })).toThrow()
	})
})

describe('Git workspace private Source boundary', () => {
	test('accepts only narrow operations with matching binding and workspace authority', () => {
		const operations: GitWorkspaceSourceOperationDto[] = [
			{ kind: 'create', request: create },
			{ kind: 'get', request: { workspaceId: workspace.id } },
			{ kind: 'read-files', request: read },
			{ kind: 'list-files', request: listFiles },
			{ kind: 'edit', request: edit },
			{ kind: 'pull-request', request: pullRequest },
			{ kind: 'status', request: identity },
		]
		for (const operation of operations) {
			expect(parseGitWorkspaceSourceRequest({ authority, operation })).toEqual({ authority, operation })
			expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { ...operation, actor: authority.actor } })).toThrow()
		}
		expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { kind: 'create', request: { ...create, bindingId: 'other' } } })).toThrow()
		expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { kind: 'edit', request: { ...edit, workspaceId: 'other' } } })).toThrow()
		for (
			const invalidAuthority of [
				{ ...authority, workingRef: 'refs/heads/other' },
				{ ...authority, registration: { ...authority.registration, provider: 'cloudflare' } },
				{ ...authority, actor: { ...authority.actor, administrator: true } },
				{ ...authority, allowlist: ['*'] },
			]
		) {
			expect(() => parseGitWorkspaceSourceRequest({ authority: invalidAuthority, operation: { kind: 'edit', request: edit } })).toThrow()
		}
		for (const kind of ['preview', 'merge', 'force-push', 'shell']) {
			expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { kind, request: edit } })).toThrow()
		}
	})

	test('binds live-head reads to the workspace and rejects caller-selected authority or SHA', () => {
		expect(() => parseGitWorkspaceSourceRequest({ authority, operation: { kind: 'get', request: { workspaceId: 'other' } } })).toThrow()
		for (const field of ['actor', 'source', 'workingRef', 'commitSha', 'expectedHeadSha']) {
			expect(() =>
				parseGitWorkspaceSourceRequest({
					authority,
					operation: { kind: 'get', request: { workspaceId: workspace.id, [field]: 'injected' } },
				})
			).toThrow()
		}
	})

	test('binds idempotency digest to exact authority, actor and payload', async () => {
		const envelope = { authority, operation: { kind: 'edit', request: edit } }
		const digest = await gitWorkspaceSourceRequestSha256(parseGitWorkspaceSourceRequest(envelope))
		expect(digest).toMatch(/^[0-9a-f]{64}$/)
		for (
			const changed of [
				{ ...envelope, authority: { ...authority, actor: { ...authority.actor, actorId: 'other-actor' } } },
				{ ...envelope, authority: { ...authority, bindingId: 'other-binding' } },
				{ ...envelope, authority: { ...authority, registration: { ...authority.registration, sha256: 'd'.repeat(64) } } },
				{ ...envelope, operation: { kind: 'edit', request: { ...edit, expectedHeadSha: otherSha } } },
			]
		) {
			expect(await gitWorkspaceSourceRequestSha256(parseGitWorkspaceSourceRequest(changed))).not.toBe(digest)
		}
		expect(await gitWorkspaceSourceRequestSha256(parseGitWorkspaceSourceRequest(envelope))).toBe(digest)
	})
})
