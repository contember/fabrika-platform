import { z } from 'zod'

const identifier = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/)
const origin = z.url().refine(value => new URL(value).origin === value && new URL(value).protocol === 'https:')
export const bindingSchema = z.object({
	id: identifier,
	label: z.string().min(1).max(120),
	appId: identifier,
	env: identifier,
}).strict()
export type GitBinding = z.infer<typeof bindingSchema>
export const configurationSchema = z.object({
	FABRIKA_BUILDER_ORIGIN: origin,
	FABRIKA_BUILDER_APP_ID: identifier.default('fabrika-builder-spike'),
	FABRIKA_IAM_ISSUER: origin,
	FABRIKA_IAM_RPC_ORIGIN: z.url(),
	FABRIKA_IAM_RPC_KEY: z.string().min(1),
	FABRIKA_IAM_DELEGATION_KEY: z.string().min(1),
	FABRIKA_BUILDER_DATABASE_URL: z.string().startsWith('postgres'),
	FABRIKA_BUILDER_CONTROL_APP: identifier.default('vozka'),
	FABRIKA_BUILDER_CONTROL_RESOURCE: z.url().refine(value => {
		const url = new URL(value)
		return url.protocol === 'https:' && url.pathname === '/api/automation/rpc' && !url.search && !url.hash && !url.username && !url.password
	}),
	FABRIKA_BUILDER_GIT_BINDINGS: z.string().transform((value: string) => JSON.parse(value)).pipe(z.array(bindingSchema).min(1).max(100))
		.refine(bindings => new Set(bindings.map(binding => binding.id)).size === bindings.length),
	PORT: z.coerce.number().int().min(0).max(65535).default(3000),
})
export type GitConfiguration = z.infer<typeof configurationSchema>

export class GitBuilderError extends Error {
	constructor(message: string, readonly status: number) {
		super(message)
	}
}
