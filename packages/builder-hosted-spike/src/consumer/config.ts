import { isLoopbackHost, isOAuthResourceUri } from '@fabrika/auth-core'
import { dockerExecutionConfigSchema } from '@fabrika/provider-execution-docker'
import { swarmVmConfigSchema } from '@fabrika/provider-execution-swarmvm'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { parseNodeExecutionConfiguration } from '../node-execution-config'
import { CHECK_RECIPE, RECIPE_DIGEST } from '../persistence/contracts'
import { assertHostedBindings, hostedBuilderConfigurationJsonSchema, hostedCompilerKeySchema } from './hosted-config'
import { hostedZeropsRuntimeCallersJsonSchema } from './hosted-zerops-preview'
import { configuredBindingsJsonSchema, configuredOriginSchema } from './portable-config'

export const publicConfigSchema = z.object({
	environment: z.string().min(1).max(100),
	organization: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/),
	builderOrigin: configuredOriginSchema,
	iamIssuer: configuredOriginSchema,
	controlOrigin: configuredOriginSchema,
}).strict().superRefine((config, ctx) => {
	for (
		const { name, origin } of [
			{ name: 'builderOrigin', origin: config.builderOrigin },
			{ name: 'iamIssuer', origin: config.iamIssuer },
			{ name: 'controlOrigin', origin: config.controlOrigin },
		]
	) {
		if (!isPublicOriginAllowed(origin, config.environment)) {
			ctx.addIssue({ code: 'custom', path: [name], message: 'HTTP is local-only; ENVIRONMENT=local requires loopback origins' })
		}
	}
	if (new Set([config.builderOrigin, config.iamIssuer, config.controlOrigin]).size !== 3) {
		ctx.addIssue({ code: 'custom', message: 'Builder, IAM and Control must have separate origins' })
	}
})

export type PublicConfig = z.infer<typeof publicConfigSchema>

function isPublicOriginAllowed(origin: string, environment: string): boolean {
	const url = new URL(origin)
	return environment === 'local' ? isLoopbackHost(url.hostname) : url.protocol === 'https:'
}

export function parsePreviewOrigin(value: unknown, config: PublicConfig): string {
	return configuredOriginSchema.refine(
		(origin) =>
			isPublicOriginAllowed(origin, config.environment)
			&& ![config.builderOrigin, config.iamIssuer, config.controlOrigin].includes(origin),
		'Preview requires a separate literal origin with the configured environment scheme',
	).parse(value)
}

export const serverEnvironmentSchema = z.object({
	FABRIKA_BUILDER_BINDINGS: configuredBindingsJsonSchema,
	FABRIKA_BUILDER_DATABASE_URL: z.string().url().refine((value) => ['postgres:', 'postgresql:'].includes(new URL(value).protocol)),
	FABRIKA_BUILDER_S3_BUCKET: z.string().min(1),
	FABRIKA_BUILDER_S3_ACCESS_KEY_ID: z.string().min(1),
	FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY: z.string().min(1),
	FABRIKA_BUILDER_S3_ENDPOINT: z.string().url(),
	FABRIKA_BUILDER_S3_REGION: z.string().min(1),
	FABRIKA_BUILDER_INSTALLATION_ID: z.string().uuid(),
	FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE: z.string().uuid().optional(),
	FABRIKA_BUILDER_DATA_ROOT: z.string().startsWith('/').optional(),
	FABRIKA_BUILDER_HOST_DATA_ROOT: z.string().startsWith('/').optional(),
	FABRIKA_BUILDER_DOCKER_HOST: z.string().min(1).optional(),
	FABRIKA_BUILDER_UID: z.coerce.number().int().positive().optional(),
	FABRIKA_BUILDER_GID: z.coerce.number().int().positive().optional(),
	FABRIKA_BUILDER_EXECUTION_CONFIG: z.string().min(2).max(65_536).optional(),
	FABRIKA_BUILDER_ORIGIN: configuredOriginSchema.refine(
		(origin) => isOAuthResourceUri(`${origin}/mcp`),
		'Builder must support an exact OAuth resource URI',
	),
	FABRIKA_BUILDER_PREVIEW_ORIGIN: configuredOriginSchema,
	FABRIKA_BUILDER_STAGING_ORIGIN: configuredOriginSchema,
	FABRIKA_IAM_ISSUER: configuredOriginSchema,
	FABRIKA_IAM_RPC_ORIGIN: configuredOriginSchema,
	FABRIKA_IAM_RPC_KEY: z.string().min(1),
	FABRIKA_BUILDER_HOSTED_CONFIG: hostedBuilderConfigurationJsonSchema.optional(),
	FABRIKA_BUILDER_COMPILER_KEY: hostedCompilerKeySchema.optional(),
	FABRIKA_BUILDER_CHECKED_COMPILATION_KEY: hostedCompilerKeySchema.optional(),
	FABRIKA_BUILDER_REVISION_PROVISIONING_KEY: hostedCompilerKeySchema.optional(),
	FABRIKA_BUILDER_REVISION_PROVISIONING_ORIGIN: configuredOriginSchema.optional(),
	FABRIKA_BUILDER_ZEROPS_RUNTIME_CALLERS: hostedZeropsRuntimeCallersJsonSchema.optional(),
	FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_ORIGIN: configuredOriginSchema.optional(),
	FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY: hostedCompilerKeySchema.optional(),
	FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_ORIGIN: configuredOriginSchema.optional(),
	FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_KEY: hostedCompilerKeySchema.optional(),
	FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY: hostedCompilerKeySchema.optional(),
	FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY: hostedCompilerKeySchema.optional(),
	FABRIKA_IAM_DELEGATION_KEY: hostedCompilerKeySchema.optional(),
}).superRefine((config, ctx) => {
	const origins = [
		config.FABRIKA_BUILDER_ORIGIN,
		config.FABRIKA_BUILDER_PREVIEW_ORIGIN,
		config.FABRIKA_BUILDER_STAGING_ORIGIN,
		config.FABRIKA_IAM_ISSUER,
	]
	if (new Set(origins).size !== origins.length) ctx.addIssue({ code: 'custom', message: 'Builder, IAM, preview and staging require separate origins' })
	const hosted = [config.FABRIKA_BUILDER_HOSTED_CONFIG, config.FABRIKA_BUILDER_COMPILER_KEY, config.FABRIKA_IAM_DELEGATION_KEY]
	if (hosted.some(value => value !== undefined) && hosted.some(value => value === undefined)) {
		ctx.addIssue({ code: 'custom', message: 'Hosted builder composition requires registrations, private compiler and IAM delegation credentials' })
	}
	const privateKeys = [
		config.FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY,
		config.FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_KEY,
		config.FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY,
		config.FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY,
		config.FABRIKA_BUILDER_COMPILER_KEY,
		config.FABRIKA_BUILDER_CHECKED_COMPILATION_KEY,
		config.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY,
		config.FABRIKA_IAM_DELEGATION_KEY,
		config.FABRIKA_IAM_RPC_KEY,
		...(config.FABRIKA_BUILDER_ZEROPS_RUNTIME_CALLERS?.map(caller => caller.key) ?? []),
	].filter(value => value !== undefined)
	if (new Set(privateKeys).size !== privateKeys.length) {
		ctx.addIssue({ code: 'custom', message: 'Private Builder callers require separate scoped credentials' })
	}
	if ((config.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY === undefined) !== (config.FABRIKA_BUILDER_REVISION_PROVISIONING_ORIGIN === undefined)) {
		ctx.addIssue({ code: 'custom', message: 'Configure both private Control provisioning origin and credential' })
	}
	const published = [
		config.FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_ORIGIN,
		config.FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY,
		config.FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_ORIGIN,
		config.FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_KEY,
		config.FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY,
		config.FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY,
	]
	if (published.some(value => value !== undefined) && published.some(value => value === undefined)) {
		ctx.addIssue({ code: 'custom', message: 'Configure all published custody readers and distinct private Builder read/prepare credentials' })
	}
})

export function parseServerConfiguration(value: unknown) {
	const env = serverEnvironmentSchema.parse(value)
	if (env.FABRIKA_BUILDER_HOSTED_CONFIG) {
		assertHostedBindings(env.FABRIKA_BUILDER_HOSTED_CONFIG, env.FABRIKA_BUILDER_BINDINGS, env.FABRIKA_IAM_ISSUER, env.FABRIKA_BUILDER_ORIGIN)
	}
	const localExecution = () =>
		dockerExecutionConfigSchema.parse({
			installationId: env.FABRIKA_BUILDER_INSTALLATION_ID,
			operatorPresetReference: env.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE,
			dataRoot: env.FABRIKA_BUILDER_DATA_ROOT,
			hostDataRoot: env.FABRIKA_BUILDER_HOST_DATA_ROOT,
			dockerHost: env.FABRIKA_BUILDER_DOCKER_HOST,
			uid: env.FABRIKA_BUILDER_UID,
			gid: env.FABRIKA_BUILDER_GID,
			recipe: CHECK_RECIPE,
			recipeDigest: RECIPE_DIGEST,
		})
	let selection: unknown
	if (env.FABRIKA_BUILDER_EXECUTION_CONFIG === undefined) selection = { provider: 'docker-execution', config: localExecution() }
	else {
		try {
			const parsed = z.object({ provider: z.enum(['docker-execution', 'swarmvm-execution']), config: z.unknown() }).strict()
				.parse(JSON.parse(env.FABRIKA_BUILDER_EXECUTION_CONFIG))
			selection = parsed.provider === 'swarmvm-execution'
				? { provider: parsed.provider, config: swarmOperatorConfigurationSchema.parse(parsed.config) }
				: parsed
		} catch {
			throw new Error('Node execution startup configuration is invalid')
		}
	}
	const executionConfiguration = parseNodeExecutionConfiguration(selection, {
		installationId: env.FABRIKA_BUILDER_INSTALLATION_ID,
		targets: env.FABRIKA_BUILDER_BINDINGS.map(binding => binding.executionTarget),
	})
	return { env, execution: executionConfiguration.config, executionConfiguration }
}

const swarmOperatorConfigurationSchema = swarmVmConfigSchema.omit({ encryptionKey: true }).extend({
	recipe: z.json(),
	encryptionKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/).transform((value, context) => {
		const bytes = new Uint8Array(Buffer.from(value, 'base64'))
		if (bytes.byteLength !== 32 || Buffer.from(bytes).toString('base64') !== value) {
			context.addIssue({ code: 'custom', message: 'Configure a canonical 32-byte Swarm custody key' })
			return z.NEVER
		}
		return bytes
	}),
}).strict()
