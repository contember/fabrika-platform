import { zeropsRuntimeBootstrap } from '@fabrika/provider-zerops'
import type { ZeropsRuntimeBootstrapUpload } from '@fabrika/provider-zerops'
import { mutationIdentifier } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import { gzipStream, validateUploadUrl } from './service'
import type { SourceUploadFetch } from './service'
import { createBootstrapTar } from './tar'

/** Private provisioning composition only; the archive contains no repository files or credentials. */
export function createZeropsRuntimeBootstrapUpload(options: { readonly fetchImpl?: SourceUploadFetch } = {}): ZeropsRuntimeBootstrapUpload {
	const uploadFetch = options.fetchImpl ?? ((url, init) => fetch(url, init))
	return async (input) => {
		if (input.signal.aborted) throw new SourceMutationError('unavailable')
		try {
			mutationIdentifier(input.appVersionId)
			validateUploadUrl(input.uploadUrl)
			const bootstrap = zeropsRuntimeBootstrap(input.hostname, input.type)
			const body = gzipStream(createBootstrapTar(bootstrap.files))
			const signal = AbortSignal.any([input.signal, AbortSignal.timeout(10 * 60_000)])
			const response = await uploadFetch(input.uploadUrl, {
				method: 'PUT',
				body,
				redirect: 'error',
				duplex: 'half',
				signal,
				headers: { 'content-type': 'application/octet-stream' },
			})
			if (!response.ok || signal.aborted) throw new SourceMutationError('outcome-unknown')
			await response.body?.cancel()
			if (signal.aborted) throw new SourceMutationError('outcome-unknown')
			return { appVersionId: input.appVersionId, descriptorSha256: bootstrap.descriptorSha256 }
		} catch {
			throw new SourceMutationError('outcome-unknown')
		}
	}
}
