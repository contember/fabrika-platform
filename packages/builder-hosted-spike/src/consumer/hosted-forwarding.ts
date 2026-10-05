import { type FetchLike, type IamRpc, PROXY_TOKEN_HEADER, TokenVerifier } from '@fabrika/auth'
import { withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import { readBoundedBody } from '../../../data-core/src/data-http'
import { BuilderError } from '../model'
import { admitRequestOrigin, MAX_REQUEST_BODY_BYTES, previewRequestHeaders, previewResponseHeaders, requireBrowserOrigin } from './http'

export function createHostedRuntimeForwarder(options: { iam: IamRpc; issuer: string; fetch?: FetchLike }) {
	return async (target: { origin: string; appId: string }, request: Request): Promise<Response> => {
		const origin = new URL(target.origin)
		if (
			origin.protocol !== 'https:' || origin.origin !== target.origin || new URL(request.url).origin !== target.origin
		) throw new BuilderError('Preview authority changed.', 403)
		admitRequestOrigin(request, target.origin)
		if (!['GET', 'HEAD'].includes(request.method)) requireBrowserOrigin(request, target.origin)
		const supplied = request.headers.get(PROXY_TOKEN_HEADER)
		if (!supplied || supplied.length > 32_768) throw new BuilderError('Verified application credential required.', 401)
		const verified = await withPrivateRpcDeadline(
			5000,
			request.signal,
			() => new TokenVerifier(options.iam, options.issuer, { kind: 'app', app: target.appId }).verify(supplied),
		).catch(() => {
			throw new BuilderError('Application credential verification unavailable.', 503)
		})
		if (!verified.ok) {
			throw new BuilderError('Application credential verification refused.', verified.reason === 'unavailable' ? 503 : 401)
		}
		const headers = previewRequestHeaders(request)
		for (const name of ['origin', 'sec-fetch-site']) {
			const value = request.headers.get(name)
			if (value !== null) headers.set(name, value)
		}
		headers.set('authorization', `Bearer ${supplied}`)
		try {
			const body = request.body ? new Uint8Array(await readBoundedBody(request.body, MAX_REQUEST_BODY_BYTES, request.signal)) : undefined
			const response = await (options.fetch ?? fetch)(request.url, {
				method: request.method,
				headers,
				body,
				redirect: 'manual',
				credentials: 'omit',
				signal: request.signal,
			})
			return new Response(response.body, { status: response.status, statusText: response.statusText, headers: previewResponseHeaders(response) })
		} catch {
			throw new BuilderError('Preview request could not complete.', 503)
		}
	}
}
