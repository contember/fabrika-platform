import type { AuthContext, FetchLike, IamDelegationRpc, TokenVerifier } from '@fabrika/auth'
import { fitsDownstreamDelegationGrant, parseDelegateAccessResult, permits, permitsDelegationTarget, uuidv7 } from '@fabrika/auth-core'
import type { DownstreamDelegationGrant } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { createRpcClient } from '../../../app/src/client'
import type { GitWorkspaceControlRpcContract } from '../../../control-contract/src/git-workspace'
import { type GitBinding, GitBuilderError } from './config'

const rowSchema = z.object({
	id: z.string().uuid(),
	identity: z.string().regex(/^[a-f0-9]{64}$/),
	status: z.enum(['admitted', 'ready', 'unknown', 'expired']),
	delegation_id: z.string().nullable(),
	expires_at: z.number().int().positive().nullable(),
	generation: z.number().int().nonnegative(),
})
export interface DelegationOptions {
	db: SqlDatabase
	sourceApp: string
	controlApp: string
	resource: string
	delegation: IamDelegationRpc
	verifier: TokenVerifier
	fetch?: FetchLike
}

export class GitDelegation {
	constructor(readonly options: DelegationOptions) {}
	async connect(auth: AuthContext, credential: string, binding: GitBinding, operationId: string, action: string, payload: object, observer = false) {
		if (auth.principal?.type !== 'user' || !credential || credential.length > 32768) throw new GitBuilderError('User authority required.', 403)
		const grant: DownstreamDelegationGrant = {
			app: this.options.controlApp,
			resource: this.options.resource,
			permissions: [{ action, scope: { type: 'app', value: binding.appId } }],
			targets: [{ action, target: { appId: binding.appId, env: binding.env } }],
		}
		if (
			auth.authentication?.kind !== 'session'
			&& (auth.authentication?.kind !== 'oauth' || !fitsDownstreamDelegationGrant(grant, auth.authentication.downstream))
		) {
			throw new GitBuilderError('Exact downstream consent required.', 403)
		}
		if (!observer && auth.authentication?.kind !== 'oauth') throw new GitBuilderError('OAuth required for mutations.', 403)
		const identity = createHash('sha256').update(JSON.stringify({ binding, payload, grant, source: auth.authentication })).digest('hex')
		const purpose = observer ? `observer:${action}` : 'mutation'
		const key = [auth.principal.id, binding.id, operationId, purpose]
		const previousRaw = await this.options.db.prepare(
			'SELECT * FROM builder_git_delegations WHERE actor = ? AND binding_id = ? AND operation_id = ? AND purpose = ? ORDER BY generation DESC LIMIT 1',
		).bind(...key).first<unknown>()
		const previous = previousRaw ? rowSchema.parse(previousRaw) : null
		const now = Math.floor(Date.now() / 1000)
		const generation = observer && previous
				&& (previous.identity !== identity || previous.status === 'expired' || previous.expires_at !== null && previous.expires_at <= now)
			? previous.generation + 1
			: previous?.generation ?? 0
		await this.options.db.prepare(
			"INSERT INTO builder_git_delegations (id, actor, binding_id, operation_id, purpose, generation, identity, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'admitted') ON CONFLICT (actor, binding_id, operation_id, purpose, generation) DO NOTHING",
		)
			.bind(uuidv7(), ...key, generation, identity).run()
		const saved = rowSchema.parse(
			await this.options.db.prepare(
				'SELECT * FROM builder_git_delegations WHERE actor = ? AND binding_id = ? AND operation_id = ? AND purpose = ? AND generation = ?',
			).bind(...key, generation).first<unknown>(),
		)
		if (saved.identity !== identity) throw new GitBuilderError('Operation identity changed.', 409)
		if (saved.expires_at !== null && saved.expires_at <= now) throw new GitBuilderError('Original delegation expired; inspect operation status.', 403)
		let token: string
		try {
			const result = parseDelegateAccessResult(
				await this.options.delegation.delegateAccess({
					sourceApp: this.options.sourceApp,
					targetApp: grant.app,
					resource: grant.resource,
					permissions: grant.permissions,
					targets: grant.targets,
					requestId: saved.id,
					credential,
				}),
			)
			if (!result) throw new Error('Invalid IAM response')
			if (!result.ok) {
				if (observer && result.reason === 'authority_lost') {
					await this.options.db.prepare("UPDATE builder_git_delegations SET status = 'expired' WHERE id = ?").bind(saved.id).run()
				}
				throw new GitBuilderError('Live IAM delegation refused.', 403)
			}
			if (
				saved.delegation_id !== null && saved.delegation_id !== result.delegationId || saved.expires_at !== null && result.expiresAt > saved.expires_at
			) throw new GitBuilderError('Original delegation identity or expiry changed.', 409)
			const verified = await this.options.verifier.verify(result.token)
			if (
				!verified.ok || verified.claims.sub !== auth.principal.id || verified.claims.ptype !== 'user' || verified.claims.exp !== result.expiresAt
				|| verified.claims.app !== grant.app || verified.claims.aud !== grant.resource
				|| verified.claims.authentication?.kind !== 'delegation' || verified.claims.authentication.delegationId !== result.delegationId
				|| verified.claims.authentication.sourceApp !== this.options.sourceApp
				|| JSON.stringify(verified.claims.authentication.source) !== JSON.stringify(auth.authentication)
				|| !grant.permissions.every(permission => permits(verified.claims.perms, permission.action, permission.scope))
				|| !permitsDelegationTarget(verified.claims.authentication.targets, action, { appId: binding.appId, env: binding.env })
			) throw new GitBuilderError('Invalid delegated identity.', 403)
			const updated = await this.options.db.prepare(
				"UPDATE builder_git_delegations SET status = 'ready', delegation_id = ?, expires_at = ? WHERE id = ? AND (delegation_id IS NULL OR delegation_id = ?) AND (expires_at IS NULL OR expires_at >= ?)",
			).bind(result.delegationId, result.expiresAt, saved.id, result.delegationId, result.expiresAt).run()
			if (updated.meta.changes !== 1) throw new GitBuilderError('Concurrent delegation identity changed.', 409)
			token = result.token
		} catch (error) {
			if (error instanceof GitBuilderError) throw error
			await this.options.db.prepare("UPDATE builder_git_delegations SET status = 'unknown' WHERE id = ? AND delegation_id IS NULL").bind(saved.id).run()
			throw new GitBuilderError('IAM exchange outcome unknown; preserve the operation ID.', 503)
		}
		const rpc = createRpcClient<GitWorkspaceControlRpcContract>({
			baseUrl: this.options.resource,
			fetch: async (_url, init) => {
				const signal = AbortSignal.timeout(15000)
				const response = await (this.options.fetch ?? fetch)(this.options.resource, {
					...init,
					headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
					credentials: 'omit',
					redirect: 'manual',
					signal,
				})
				if (response.redirected || response.status >= 300 && response.status < 400 || !response.body) {
					await response.body?.cancel()
					throw new GitBuilderError('Control response refused.', 503)
				}
				const reader = response.body.getReader()
				const decoder = new TextDecoder('utf-8', { fatal: true })
				let bytes = 0
				let text = ''
				try {
					while (true) {
						signal.throwIfAborted()
						const chunk = await reader.read()
						if (chunk.done) break
						bytes += chunk.value.byteLength
						if (bytes > 2 * 1024 * 1024) throw new GitBuilderError('Control response too large.', 503)
						text += decoder.decode(chunk.value, { stream: true })
					}
					text += decoder.decode()
				} finally {
					await reader.cancel()
					reader.releaseLock()
				}
				return new Response(text, { status: response.status, headers: { 'content-type': 'application/json' } })
			},
		})
		return { rpc }
	}
}
