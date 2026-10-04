import {
	DELIVERY_PUBLICATION_MAX_FILES,
	type DeliveryRegistrationIdentityDto,
	type DeliverySourceBindingDto,
	type DeliveryTrustedSourceBundleDto,
	parseDeliveryRegistrationIdentity,
	parseDeliverySourceBinding,
	parseDeliveryTrustedSourceBundle,
} from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { mutationFilePath, mutationIdentifier, mutationObject } from './mutation-codecs'
import { createSourceBindingResolver, parseSourceBuilderBindings, type SourceBindingResolver, type SourceBuilderBinding } from './mutation-config'
import { sourceMutationDigest, SourceMutationError } from './mutation-store'

export interface SourceRevisionBindingCeiling {
	readonly sourceBindingId: string
	readonly provider: DeliverySourceBindingDto['provider']
	readonly binding: SourceBuilderBinding
}

export interface SourceRevisionEnrollmentInput {
	readonly sourceBindingId: string
	readonly revisionId: string
	readonly revisionDigest: string
	readonly modelDigest: string
	readonly modelPaths: readonly string[]
	readonly compiledFilesSha256: string
	readonly trustedSourceBundleSha256: string
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
}

export interface SourceRevisionEnrollmentReceipt extends SourceRevisionEnrollmentInput {
	readonly version: 1
	readonly ceilingSha256: string
}

/** Callable only from authenticated private provisioning after compiler evidence verification. */
export interface SourceRevisionEnrollmentPort {
	enrollRevision(input: SourceRevisionEnrollmentInput): Promise<SourceRevisionEnrollmentReceipt>
}

export const SOURCE_REVISION_ENROLL_MAX_BYTES = 64 * 1024

/** Install explicitly in Source's private database. Neither enrollment nor lookup executes DDL. */
export const SOURCE_REVISION_BINDING_MIGRATIONS = Object.freeze([
	Object.freeze({
		bundle: 'source-revision-bindings',
		filename: '0001_source_revision_bindings.sql',
		statements: Object.freeze([
			`CREATE TABLE IF NOT EXISTS source_revision_bindings (
				enrollment_id TEXT PRIMARY KEY, source_sha256 TEXT NOT NULL UNIQUE,
				receipt_json TEXT NOT NULL
			)`,
		]),
	}),
])

function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new SourceMutationError('forbidden')
	return value
}

export function parseSourceRevisionEnrollmentInput(raw: unknown): SourceRevisionEnrollmentInput {
	if (new TextEncoder().encode(JSON.stringify(raw)).byteLength > SOURCE_REVISION_ENROLL_MAX_BYTES) throw new SourceMutationError('forbidden')
	const data = mutationObject(raw, [
		'sourceBindingId',
		'revisionId',
		'revisionDigest',
		'modelDigest',
		'modelPaths',
		'compiledFilesSha256',
		'trustedSourceBundleSha256',
		'source',
		'registration',
	])
	const revisionId = mutationIdentifier(Reflect.get(data, 'revisionId'))
	if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(revisionId)) throw new SourceMutationError('forbidden')
	const source = parseDeliverySourceBinding(Reflect.get(data, 'source'))
	const registration = parseDeliveryRegistrationIdentity(Reflect.get(data, 'registration'))
	if (source.provider !== registration.provider || source.ref !== `refs/heads/fabrika/${revisionId}`) throw new SourceMutationError('forbidden')
	const paths: unknown = Reflect.get(data, 'modelPaths')
	if (!Array.isArray(paths) || paths.length > DELIVERY_PUBLICATION_MAX_FILES) throw new SourceMutationError('forbidden')
	const modelPaths = paths.map((path: unknown) => mutationFilePath(path)).sort()
	if (new Set(modelPaths).size !== modelPaths.length || modelPaths.some(path => modelPaths.some(other => other.startsWith(`${path}/`)))) {
		throw new SourceMutationError('forbidden')
	}
	return Object.freeze({
		sourceBindingId: mutationIdentifier(Reflect.get(data, 'sourceBindingId')),
		revisionId,
		revisionDigest: digest(Reflect.get(data, 'revisionDigest')),
		modelDigest: digest(Reflect.get(data, 'modelDigest')),
		modelPaths: Object.freeze(modelPaths),
		compiledFilesSha256: digest(Reflect.get(data, 'compiledFilesSha256')),
		trustedSourceBundleSha256: digest(Reflect.get(data, 'trustedSourceBundleSha256')),
		source: Object.freeze(source),
		registration: Object.freeze(registration),
	})
}

export function parseSourceRevisionEnrollmentReceipt(raw: unknown): SourceRevisionEnrollmentReceipt {
	if (new TextEncoder().encode(JSON.stringify(raw)).byteLength > SOURCE_REVISION_ENROLL_MAX_BYTES) throw new SourceMutationError('unavailable')
	const data = mutationObject(raw, [
		'version',
		'ceilingSha256',
		'sourceBindingId',
		'revisionId',
		'revisionDigest',
		'modelDigest',
		'modelPaths',
		'compiledFilesSha256',
		'trustedSourceBundleSha256',
		'source',
		'registration',
	])
	if (Reflect.get(data, 'version') !== 1) throw new SourceMutationError('unavailable')
	return Object.freeze({
		version: 1,
		...parseSourceRevisionEnrollmentInput({
			sourceBindingId: Reflect.get(data, 'sourceBindingId'),
			revisionId: Reflect.get(data, 'revisionId'),
			revisionDigest: Reflect.get(data, 'revisionDigest'),
			modelDigest: Reflect.get(data, 'modelDigest'),
			modelPaths: Reflect.get(data, 'modelPaths'),
			compiledFilesSha256: Reflect.get(data, 'compiledFilesSha256'),
			trustedSourceBundleSha256: Reflect.get(data, 'trustedSourceBundleSha256'),
			source: Reflect.get(data, 'source'),
			registration: Reflect.get(data, 'registration'),
		}),
		ceilingSha256: digest(Reflect.get(data, 'ceilingSha256')),
	})
}

export function sourceRevisionCompilerArtifacts(raw: DeliveryTrustedSourceBundleDto) {
	const { sha256, ...bundle } = parseDeliveryTrustedSourceBundle(raw)
	if (sourceMutationDigest(bundle) !== sha256) throw new SourceMutationError('forbidden')
	return Object.freeze({
		modelPaths: Object.freeze(bundle.modelPaths),
		compiledFilesSha256: sourceMutationDigest(bundle.compiledFiles),
		trustedSourceBundleSha256: sha256,
	})
}

function ceilingIdentity(ceiling: SourceRevisionBindingCeiling): SourceRevisionBindingCeiling {
	const [binding] = parseSourceBuilderBindings([ceiling.binding])
	if (binding === undefined || binding.ref !== 'refs/heads/fabrika/template') throw new SourceMutationError('forbidden')
	if (ceiling.provider !== 'cloudflare' && ceiling.provider !== 'zerops') throw new SourceMutationError('forbidden')
	return {
		sourceBindingId: mutationIdentifier(ceiling.sourceBindingId),
		provider: ceiling.provider,
		binding: { ...binding, requiredChecks: [...binding.requiredChecks].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) },
	}
}

/** Immutable exact-ref records supplement, but never replace, the live operator ceiling. */
export class SqlSourceRevisionBindings implements SourceRevisionEnrollmentPort {
	constructor(
		private readonly options: {
			readonly db: SqlDatabase
			readonly provider: DeliverySourceBindingDto['provider']
			readonly ceilings: () => readonly SourceRevisionBindingCeiling[]
		},
	) {}

	private ceiling(sourceBindingId: string): SourceRevisionBindingCeiling {
		const ceilings = this.options.ceilings().map(ceilingIdentity)
		if (new Set(ceilings.map(entry => entry.sourceBindingId)).size !== ceilings.length) throw new SourceMutationError('forbidden')
		const ceiling = ceilings.find(entry => entry.sourceBindingId === sourceBindingId)
		if (ceiling === undefined || ceiling.provider !== this.options.provider) throw new SourceMutationError('forbidden')
		return ceiling
	}

	private resolver(receipt: SourceRevisionEnrollmentReceipt, bundle?: DeliveryTrustedSourceBundleDto, modelDigest?: string): SourceBindingResolver {
		const serialized = JSON.stringify(receipt)
		return Object.freeze({
			provider: this.options.provider,
			resolve: (source: DeliverySourceBindingDto, registration: DeliveryRegistrationIdentityDto) => {
				const stored = parseSourceRevisionEnrollmentReceipt(JSON.parse(serialized))
				const ceiling = this.ceiling(stored.sourceBindingId)
				if (
					sourceMutationDigest(ceiling) !== stored.ceilingSha256
					|| JSON.stringify(parseDeliverySourceBinding(source)) !== JSON.stringify(stored.source)
					|| JSON.stringify(parseDeliveryRegistrationIdentity(registration)) !== JSON.stringify(stored.registration)
				) throw new SourceMutationError('forbidden')
				if (stored.modelPaths.some(path => !ceiling.binding.allowedPaths.includes(path))) throw new SourceMutationError('forbidden')
				if (bundle !== undefined) {
					if (modelDigest !== stored.modelDigest) throw new SourceMutationError('forbidden')
					const parsed = parseDeliveryTrustedSourceBundle(bundle)
					const artifacts = sourceRevisionCompilerArtifacts(parsed)
					if (
						parsed.bundleId !== stored.revisionId || JSON.stringify(parsed.source) !== JSON.stringify(stored.source)
						|| JSON.stringify(parsed.registration) !== JSON.stringify(stored.registration)
						|| JSON.stringify(artifacts.modelPaths) !== JSON.stringify(stored.modelPaths)
						|| artifacts.compiledFilesSha256 !== stored.compiledFilesSha256 || artifacts.trustedSourceBundleSha256 !== stored.trustedSourceBundleSha256
					) throw new SourceMutationError('forbidden')
				}
				return createSourceBindingResolver({
					provider: this.options.provider,
					bindings: [{ ...ceiling.binding, ref: stored.source.ref }],
				}).resolve(source, registration)
			},
		})
	}

	async enrollRevision(raw: SourceRevisionEnrollmentInput): Promise<SourceRevisionEnrollmentReceipt> {
		try {
			const input = parseSourceRevisionEnrollmentInput(raw)
			const ceiling = this.ceiling(input.sourceBindingId)
			const receipt = parseSourceRevisionEnrollmentReceipt({ version: 1, ...input, ceilingSha256: sourceMutationDigest(ceiling) })
			// Only ref changes. The existing binding parser checks every other source/registration coordinate.
			this.resolver(receipt).resolve(input.source, input.registration)
			const enrollmentId = `${input.sourceBindingId}:${input.revisionId}`
			await this.options.db.prepare(`INSERT INTO source_revision_bindings (enrollment_id, source_sha256, receipt_json)
				VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).bind(enrollmentId, sourceMutationDigest(input.source), JSON.stringify(receipt)).run()
			const stored = await this.read(input.source)
			if (stored === null || JSON.stringify(stored) !== JSON.stringify(receipt)) throw new SourceMutationError('conflict')
			this.resolver(stored).resolve(input.source, input.registration)
			return stored
		} catch (error) {
			throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'unavailable')
		}
	}

	private async read(source: DeliverySourceBindingDto): Promise<SourceRevisionEnrollmentReceipt | null> {
		const raw = await this.options.db.prepare('SELECT enrollment_id, source_sha256, receipt_json FROM source_revision_bindings WHERE source_sha256 = ?')
			.bind(sourceMutationDigest(source)).first<unknown>()
		if (raw === null) return null
		const row = mutationObject(raw, ['enrollment_id', 'source_sha256', 'receipt_json'])
		const serialized: unknown = Reflect.get(row, 'receipt_json')
		if (typeof serialized !== 'string') throw new SourceMutationError('unavailable')
		const receipt = parseSourceRevisionEnrollmentReceipt(JSON.parse(serialized))
		if (
			Reflect.get(row, 'enrollment_id') !== `${receipt.sourceBindingId}:${receipt.revisionId}`
			|| Reflect.get(row, 'source_sha256') !== sourceMutationDigest(receipt.source)
			|| JSON.stringify(receipt.source) !== JSON.stringify(source)
		) throw new SourceMutationError('unavailable')
		return receipt
	}

	/** Load once before an operation; resolve stays synchronous for the final GitHub send guard. */
	async resolverFor(
		raw: DeliverySourceBindingDto,
		revisionId?: string,
		bundle?: DeliveryTrustedSourceBundleDto,
		staticResolver?: SourceBindingResolver,
		modelDigest?: string,
	): Promise<SourceBindingResolver> {
		try {
			const source = parseDeliverySourceBinding(raw)
			if (source.provider !== this.options.provider) throw new SourceMutationError('forbidden')
			const receipt = await this.read(source)
			if (receipt === null) {
				if (staticResolver !== undefined) return staticResolver
				throw new SourceMutationError('forbidden')
			}
			if (revisionId !== undefined && receipt.revisionId !== revisionId) throw new SourceMutationError('forbidden')
			const resolver = this.resolver(receipt, bundle, modelDigest)
			resolver.resolve(source, receipt.registration)
			return resolver
		} catch (error) {
			throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'unavailable')
		}
	}
}
