import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { RegisterAppRequest } from '../../../control-contract/src/index'
import { cloudflareArtifactCodec } from '../../../provider-cloudflare/src/codec'
import type { ProviderEnvelope } from '../../../provider-contract/src/json'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor, zeropsArtifactCodec } from '../../../provider-zerops/src/manifest'
import { fileSchema, type SourceFile } from '../model'
import { type ProviderBinding, providerBindingSchema, type RepositoryFile } from './contracts'
import { cloudflareDeclaration, vocabularyFiles, zeropsDeclarationFiles, zeropsDefinition } from './declarations'
import { dependencyFiles } from './dependencies'
import { runtimeFiles } from './runtime'

export interface SourceSnapshot {
	readonly files: readonly SourceFile[]
	readonly digest: string
}

export interface CompiledSourceBundle {
	readonly binding: ProviderBinding
	readonly snapshot: SourceSnapshot
	readonly files: readonly RepositoryFile[]
	readonly repositoryDigest: string
	readonly artifact: ProviderEnvelope
	readonly registration: RegisterAppRequest | null
	readonly blockedReason: string | null
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const editableFilesSchema = z.array(fileSchema).length(4)

export function createSourceSnapshot(input: unknown): SourceSnapshot {
	const files = editableFilesSchema.parse(input).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
	if (new Set(files.map((file) => file.path)).size !== 4) throw new Error('Source must contain each editable path exactly once')
	const frozen = Object.freeze(files.map((file) => Object.freeze({ path: file.path, content: file.content })))
	return Object.freeze({ files: frozen, digest: digest(frozen) })
}

/** Only fixed provider declarations are compiled here. Source files remain opaque bytes, never imports. */
export async function compileTrustedSource(input: SourceSnapshot, bindingInput: unknown): Promise<CompiledSourceBundle> {
	const snapshot = createSourceSnapshot(input.files)
	if (snapshot.digest !== input.digest) throw new Error('Source snapshot digest mismatch')
	const binding = providerBindingSchema.parse(bindingInput)
	const providerFiles = binding.provider === 'cloudflare' ? [cloudflareDeclaration(binding)] : zeropsDeclarationFiles(binding)
	const files = [
		...snapshot.files,
		...dependencyFiles(binding.provider),
		...vocabularyFiles(),
		...runtimeFiles(binding),
		...providerFiles,
		{ path: '.fabrika/source-snapshot.json', content: `${JSON.stringify(snapshot, null, '\t')}\n` },
	].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
	let artifact: ProviderEnvelope
	if (binding.provider === 'cloudflare') {
		artifact = {
			provider: 'cloudflare',
			version: cloudflareArtifactCodec.version,
			payload: cloudflareArtifactCodec.encode({ configPath: 'fabrika.config.ts' }),
		}
	} else {
		const descriptor = files.find((file) => file.path === 'zerops.yaml')
		if (descriptor === undefined) throw new Error('Trusted Zerops descriptor missing')
		const sourceDescriptor = await createZeropsArtifactSourceDescriptor(descriptor.content)
		const manifest = compileFabrikaManifest(zeropsDefinition(binding), binding.env, sourceDescriptor)
		artifact = { provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(manifest) }
	}
	const target: ProviderEnvelope | null = binding.provider === 'cloudflare'
		? { provider: 'cloudflare', version: 1, payload: { stateNamespace: binding.stateNamespace } }
		: binding.serviceId === undefined
		? null
		: { provider: 'zerops', version: 2, payload: { serviceId: binding.serviceId } }
	const blockedReason = target === null
		? 'Provision the trusted application service in the owned Control namespace and bind its serviceId before registration.'
		: null
	const registration: RegisterAppRequest | null = target === null ? null : {
		id: binding.appId,
		repoUrl: binding.repoUrl,
		env: binding.env,
		domain: binding.publicHost,
		publicOrigin: `https://${binding.publicHost}`,
		...(binding.provider === 'zerops' ? { namespaceId: binding.namespaceId } : {}),
		target,
		artifact,
	}
	return Object.freeze({
		binding: Object.freeze(binding),
		snapshot,
		files: Object.freeze(files.map((file) => Object.freeze(file))),
		repositoryDigest: digest(files),
		artifact,
		registration,
		blockedReason,
	})
}
