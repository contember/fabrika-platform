import { z } from 'zod'
import { parseZeropsProxyArtifactBinding } from '../../provider-zerops/src/proxy-artifact-inspector'
import type { ZeropsProxyArtifactBinding } from '../../provider-zerops/src/proxy-artifact-inspector'
import { digestSchema } from './persistence/contracts'

export const hostedZeropsProxyArtifactBindingLookupSchema = z.object({
	bindingId: z.string().uuid(),
	operationId: z.string().uuid(),
	revisionId: z.string().uuid(),
	revisionDigest: digestSchema,
	appId: z.string().min(1).max(200),
	env: z.string().min(1).max(200),
	allocationSha256: digestSchema,
	proxyArtifactBinding: z.unknown().transform(parseZeropsProxyArtifactBinding),
}).strict()

export type HostedZeropsProxyArtifactBindingLookup = z.infer<typeof hostedZeropsProxyArtifactBindingLookupSchema>

/** Reads only the exact reserved allocation and fixed registered Control namespace; never provisions or selects. */
export interface HostedZeropsProxyArtifactBindingReader {
	resolveProxyArtifactBinding(input: HostedZeropsProxyArtifactBindingLookup, signal: AbortSignal): Promise<ZeropsProxyArtifactBinding>
}
