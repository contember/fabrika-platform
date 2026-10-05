import { decodeZeropsTrustedStartupManifest, ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '@fabrika/provider-zerops/trusted-startup'
import type { ZeropsTrustedStartupManifest } from '@fabrika/provider-zerops/trusted-startup'
import { SourceMutationError } from './mutation-store'
import { safeRepositoryPath, SOURCE_MAX_TREE_ENTRIES, tarHeader } from './tar'

/** A native source archive has no Git identity or pax commit header. */
export function createPreparedRoleArchive(
	originalFiles: readonly { readonly path: string; readonly content: string }[],
	installationManifest?: ZeropsTrustedStartupManifest,
): {
	readonly body: ReadableStream<Uint8Array<ArrayBuffer>>
	readonly completed: Promise<void>
	dispose(): void
} {
	if (
		originalFiles.length === 0 || originalFiles.length > 256 || new Set(originalFiles.map(file => file.path)).size !== originalFiles.length
		|| originalFiles.some(file =>
			!safeRepositoryPath(file.path) || new TextEncoder().encode(file.path).byteLength > 100
			|| file.path === ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH || file.path.startsWith(`${ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH}/`)
		)
	) throw new SourceMutationError('refused')
	const files = originalFiles.map(file => ({ ...file }))
	if (installationManifest !== undefined) {
		const manifest = decodeZeropsTrustedStartupManifest(JSON.stringify(installationManifest))
		files.push({ path: ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, content: JSON.stringify(manifest) })
	}
	const paths = new Set(files.map(file => file.path)), directories = new Set<string>()
	for (const file of files) {
		const segments = file.path.split('/')
		for (let depth = 1; depth < segments.length; depth++) {
			if (paths.has(segments.slice(0, depth).join('/'))) throw new SourceMutationError('refused')
		}
	}
	const completion = Promise.withResolvers<void>()
	completion.promise.catch(() => {})
	let index = 0, done = false
	const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
		pull(controller) {
			const file = files[index++]
			if (file === undefined) {
				controller.enqueue(new Uint8Array(1024))
				controller.close()
				done = true
				completion.resolve()
				return
			}
			const segments = file.path.split('/')
			for (let depth = 1; depth < segments.length; depth++) {
				const directory = segments.slice(0, depth).join('/')
				if (directories.has(directory)) continue
				directories.add(directory)
				if (directories.size + files.length > SOURCE_MAX_TREE_ENTRIES) throw new SourceMutationError('refused')
				controller.enqueue(tarHeader(`${directory}/`, 0o755, 0, '5'))
			}
			const bytes = new TextEncoder().encode(file.content)
			controller.enqueue(tarHeader(file.path, 0o644, bytes.byteLength, '0'))
			controller.enqueue(bytes)
			if (bytes.length % 512 !== 0) controller.enqueue(new Uint8Array(512 - bytes.length % 512))
		},
		cancel() {
			if (!done) completion.reject(new SourceMutationError('outcome-unknown'))
		},
	})
	return {
		body,
		completed: completion.promise,
		dispose() {
			if (!done) completion.reject(new SourceMutationError('outcome-unknown'))
		},
	}
}
