import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import { z } from 'zod'

export interface NamespaceInvocation {
	readonly namespaceId: string
	readonly holder: string
}

export interface NamespaceResourceIdentity {
	readonly provider: string
	readonly kind: string
	readonly id: string
}

const ownershipSchema = z.object({
	namespace_id: z.string(),
	writer: z.enum(['ordinary', 'runtime']),
	generation: z.number().int().nonnegative(),
	operation_id: z.string().nullable(),
	invocation_holder: z.string(),
})

export class NamespaceEffectRepository {
	constructor(private readonly sql: SqlDatabase, private readonly now: () => number = Date.now) {}

	async read(namespaceId: string) {
		const row = await this.sql.prepare('SELECT * FROM namespace_effect_ownership WHERE namespace_id = ?').bind(namespaceId).first<unknown>()
		return row === null ? null : ownershipSchema.parse(row)
	}

	private lock(invocation: NamespaceInvocation, now: number): SqlStatement {
		return this.sql.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?')
			.bind(`namespace:${invocation.namespaceId}`, invocation.holder, now)
	}

	async begin(input: {
		invocation: NamespaceInvocation
		writer: 'ordinary' | 'runtime'
		operationId: string
		resources: readonly NamespaceResourceIdentity[]
		resume?: boolean
	}): Promise<string> {
		const { invocation, writer, operationId } = input, now = this.now()
		const result = await this.sql.batch<unknown>([
			this.lock(invocation, now),
			this.sql.prepare(`INSERT INTO namespace_effect_ownership (namespace_id, writer, operation_id, invocation_holder)
				SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
				ON CONFLICT (namespace_id) DO UPDATE SET invocation_holder = excluded.invocation_holder,
					operation_id = COALESCE(namespace_effect_ownership.operation_id, excluded.operation_id)
				WHERE namespace_effect_ownership.writer = excluded.writer AND
					(namespace_effect_ownership.operation_id IS NULL OR namespace_effect_ownership.operation_id = excluded.operation_id OR ? = 1)
				RETURNING *`).bind(
				invocation.namespaceId,
				writer,
				operationId,
				invocation.holder,
				`namespace:${invocation.namespaceId}`,
				invocation.holder,
				now,
				input.resume === true ? 1 : 0,
			),
			...input.resources.map(resource =>
				this.sql.prepare(`INSERT INTO namespace_resource_ownership (provider, resource_kind, resource_id, namespace_id)
				SELECT ?, ?, ?, namespace_id FROM namespace_effect_ownership WHERE namespace_id = ? AND writer = ? AND invocation_holder = ?
					AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
				ON CONFLICT (provider, resource_kind, resource_id) DO UPDATE SET namespace_id =
					CASE WHEN namespace_resource_ownership.namespace_id = excluded.namespace_id THEN excluded.namespace_id ELSE NULL END`)
					.bind(
						resource.provider,
						resource.kind,
						resource.id,
						invocation.namespaceId,
						writer,
						invocation.holder,
						`namespace:${invocation.namespaceId}`,
						invocation.holder,
						now,
					)
			),
		])
		const row = result[1]?.results[0]
		if (row === undefined) throw new Error('namespace effect ownership conflict')
		const ownership = ownershipSchema.parse(row)
		if (ownership.operation_id === null) throw new Error('namespace effect intent was not retained')
		return ownership.operation_id
	}

	async finish(invocation: NamespaceInvocation, operationId: string): Promise<void> {
		const now = this.now()
		const results = await this.sql.batch([
			this.lock(invocation, now),
			this.sql.prepare(`UPDATE namespace_effect_ownership SET operation_id = NULL WHERE namespace_id = ? AND operation_id = ?
				AND invocation_holder = ? AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
				RETURNING namespace_id`).bind(
				invocation.namespaceId,
				operationId,
				invocation.holder,
				`namespace:${invocation.namespaceId}`,
				invocation.holder,
				now,
			),
		])
		if (results[1]?.results.length !== 1) throw new Error('namespace effect settlement lost ownership')
	}

	async enroll(invocation: NamespaceInvocation, expectedTarget: string, enrollment: readonly SqlStatement[]): Promise<void> {
		const now = this.now()
		const results = await this.sql.batch([
			this.lock(invocation, now),
			this.sql.prepare(`UPDATE namespace_effect_ownership SET writer = 'runtime', generation = generation + 1
				WHERE namespace_id = ? AND operation_id IS NULL AND invocation_holder = ?
				AND EXISTS (SELECT 1 FROM deployment_namespaces WHERE id = ? AND state = 'ready' AND provider_target_json = ?)
				AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
				RETURNING namespace_id`).bind(
				invocation.namespaceId,
				invocation.holder,
				invocation.namespaceId,
				expectedTarget,
				`namespace:${invocation.namespaceId}`,
				invocation.holder,
				now,
			),
			this.sql.prepare(`INSERT INTO namespace_effect_ownership (namespace_id, writer, invocation_holder)
				SELECT ?, 'runtime', NULL WHERE NOT EXISTS (
					SELECT 1 FROM namespace_effect_ownership o JOIN deployment_namespaces n ON n.id = o.namespace_id
					JOIN deploy_locks l ON l.lock_key = 'namespace:' || n.id
					WHERE o.namespace_id = ? AND o.writer = 'runtime' AND o.operation_id IS NULL AND o.invocation_holder = ?
					AND n.state = 'ready' AND n.provider_target_json = ? AND l.holder = ? AND l.expires_at > ?
				)`).bind(invocation.namespaceId, invocation.namespaceId, invocation.holder, expectedTarget, invocation.holder, now),
			...enrollment,
		])
		if (results[1]?.results.length !== 1) throw new Error('namespace enrollment requires settled ownership')
	}
}
