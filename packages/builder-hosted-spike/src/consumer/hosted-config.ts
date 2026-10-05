import { isOAuthResourceUri } from '@fabrika/auth-core'
import { z } from 'zod'
import type { BuilderBinding } from '../bindings'
import { trustedCompilerRegistrationSchema } from '../trusted-compiler'

export const hostedCompilerRegistrationSchema = trustedCompilerRegistrationSchema.omit({ projectId: true })

export const hostedBuilderConfigurationSchema = z.object({
	organizationId: z.string().min(1).max(200),
	registrations: z.array(hostedCompilerRegistrationSchema).min(1).max(100),
	controlApp: z.string().min(1).max(200),
	controlResource: z.string().max(2048).refine(value => {
		if (!isOAuthResourceUri(value)) return false
		const url = new URL(value)
		return url.protocol === 'https:' && url.pathname === '/api/automation/rpc' && !url.search && !url.hash
	}, 'Configure the exact HTTPS Control automation resource'),
}).strict().superRefine((config, context) => {
	if (new Set(config.registrations.map(value => value.binding.id)).size !== config.registrations.length) {
		context.addIssue({ code: 'custom', message: 'Duplicate hosted compiler binding' })
	}
	if (new Set(config.registrations.map(value => value.deployment.publicHost)).size !== config.registrations.length) {
		context.addIssue({ code: 'custom', message: 'Hosted runtime registrations require separate canonical public hosts' })
	}
	for (const registration of config.registrations) {
		if (
			registration.binding.organizationId !== config.organizationId
			|| registration.deployment.mode !== 'full' || registration.deployment.iamAudience !== registration.binding.application.appId
		) {
			context.addIssue({
				code: 'custom',
				message: 'Hosted registrations require this organization and a full trusted runtime with the exact application audience',
			})
		}
	}
})
export type HostedBuilderConfiguration = z.infer<typeof hostedBuilderConfigurationSchema>

export const hostedBuilderConfigurationJsonSchema = z.string().min(2).max(1_000_000).transform((value, context) => {
	try {
		const json: unknown = JSON.parse(value)
		return hostedBuilderConfigurationSchema.parse(json)
	} catch {
		context.addIssue({ code: 'custom', message: 'Configure strict operator-owned hosted builder JSON' })
		return z.NEVER
	}
})

export const hostedCompilerKeySchema = z.string().min(32).max(4096).regex(/^[\x21-\x7e]+$/)

export function assertHostedBindings(
	config: HostedBuilderConfiguration,
	bindings: readonly BuilderBinding[],
	issuer: string,
	builderOrigin: string,
): void {
	for (const registration of config.registrations) {
		const binding = bindings.find(value => value.id === registration.binding.id)
		if (!binding || JSON.stringify(binding) !== JSON.stringify(registration.binding) || registration.deployment.iamIssuer !== issuer) {
			throw new Error('Hosted compiler configuration does not match the frozen builder bindings and IAM issuer')
		}
		if ([issuer, builderOrigin, new URL(config.controlResource).origin].includes(`https://${registration.deployment.publicHost}`)) {
			throw new Error('Hosted runtime requires a separate canonical authority')
		}
	}
}
