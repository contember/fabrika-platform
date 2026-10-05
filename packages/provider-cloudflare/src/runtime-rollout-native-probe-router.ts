import type { NativeCandidateProbeService } from './runtime-rollout-native'

export interface NativePrivateProbeRouterEnv {
	readonly FABRIKA_PROBE_KEY: string
	readonly ROUTER_NAME: string
	readonly ROUTER_VERSION: { readonly id: string }
	readonly APP: NativeCandidateProbeService
}

// Keep the deployed source self-contained: no generated module or credentials enter this routing realm.
export const NATIVE_PRIVATE_PROBE_ROUTER_SOURCE = `export default {
 async fetch(request, env) {
  const url = new URL(request.url)
  if (url.pathname !== '/__fabrika/private/candidate-probe' || request.method !== 'POST' || url.search) return new Response(null, { status: 404 })
  try {
   const supplied = request.headers.get('x-fabrika-rollout-key')
   if (typeof env.FABRIKA_PROBE_KEY !== 'string' || env.FABRIKA_PROBE_KEY.length < 32 || typeof supplied !== 'string' || supplied.length < 32 || supplied.length > 1024) throw new Error()
   const left = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.FABRIKA_PROBE_KEY)))
   const right = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(supplied)))
   let difference = 0
   for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i]
   if (difference !== 0 || request.headers.get('content-type')?.split(';')[0] !== 'application/json' || !request.body) throw new Error()
   const reader = request.body.getReader()
   const chunks = []
   let size = 0
   try {
    for (;;) {
     const { done, value } = await reader.read()
     if (done) break
     size += value.byteLength
     if (size > 16384) throw new Error()
     chunks.push(value)
    }
   } catch { await reader.cancel().catch(() => {}); throw new Error() }
   finally { reader.releaseLock() }
   const bytes = new Uint8Array(size)
   let offset = 0
   for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
   const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
   const input = JSON.parse(source)
   const response = await env.APP.fetch(new Request('https://candidate.invalid/__fabrika/private/candidate-probe', {
    method: 'POST', redirect: 'error', signal: request.signal,
    headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': env.FABRIKA_PROBE_KEY }, body: JSON.stringify(input)
   }))
   if (typeof env.ROUTER_NAME !== 'string' || typeof env.ROUTER_VERSION?.id !== 'string' || !env.ROUTER_VERSION.id) throw new Error()
   const headers = new Headers(response.headers)
   headers.set('x-fabrika-probe-router-name', env.ROUTER_NAME)
   headers.set('x-fabrika-probe-router-version', env.ROUTER_VERSION.id)
   return new Response(response.body, { status: response.status, headers })
  } catch { return new Response(null, { status: 403 }) }
 }
}
`
