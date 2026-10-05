import { z } from 'zod'

const coordinate = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/)
const common = {
	organizationId: coordinate,
	projectId: z.string().uuid(),
	appId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
	env: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/),
	publicHost: z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/),
	repoUrl: z.url().refine((value) => {
		const url = new URL(value)
		return url.protocol === 'https:' && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
	}, 'Repository must use credential-free HTTPS'),
}

export const providerBindingSchema = z.discriminatedUnion('provider', [
	z.object({
		...common,
		provider: z.literal('cloudflare'),
		stateNamespace: coordinate,
	}).strict(),
	z.object({
		...common,
		provider: z.literal('zerops'),
		namespaceId: coordinate,
		serviceId: coordinate.optional(),
	}).strict(),
])

export type ProviderBinding = z.infer<typeof providerBindingSchema>
export type CloudflareProviderBinding = Extract<ProviderBinding, { provider: 'cloudflare' }>
export type ZeropsProviderBinding = Extract<ProviderBinding, { provider: 'zerops' }>

export interface RepositoryFile {
	readonly path: string
	readonly content: string
}
