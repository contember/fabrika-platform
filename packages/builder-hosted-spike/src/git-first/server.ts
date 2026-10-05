import { createIam, HttpIamDelegationRpc, HttpIamRpc, TokenVerifier } from '@fabrika/auth'
import { applyPostgresMigrations, definePostgresMigrationPlan, PostgresDatabase, readPostgresMigrationBundle } from '@fabrika/platform-node'
import { configurationSchema } from './config'
import { GitDelegation } from './delegation'
import { createGitBuilderHandler } from './handler'
import { GitBuilderService } from './service'

export function gitBuilderMigrationPlan() {
	return definePostgresMigrationPlan({
		ledgerTable: 'builder_git_schema_migrations',
		lockKey: 8537126410,
		bundles: [readPostgresMigrationBundle({ name: 'builder-git', directory: `${import.meta.dir}/migrations` })],
	})
}

export async function startGitBuilder(environment: unknown = process.env) {
	const config = configurationSchema.parse(environment)
	if (config.FABRIKA_BUILDER_APP_ID === config.FABRIKA_BUILDER_CONTROL_APP) throw new Error('Builder and Control must have distinct app identities')
	const sql = new Bun.SQL(config.FABRIKA_BUILDER_DATABASE_URL, { max: 1 })
	const db = new PostgresDatabase(sql)
	await applyPostgresMigrations(db, gitBuilderMigrationPlan())
	const iam = new HttpIamRpc({ origin: config.FABRIKA_IAM_RPC_ORIGIN, key: config.FABRIKA_IAM_RPC_KEY })
	const iamEnv = { IAM: iam, FABRIKA_IAM_ISSUER: config.FABRIKA_IAM_ISSUER }
	const delegation = new GitDelegation({
		db,
		sourceApp: config.FABRIKA_BUILDER_APP_ID,
		controlApp: config.FABRIKA_BUILDER_CONTROL_APP,
		resource: config.FABRIKA_BUILDER_CONTROL_RESOURCE,
		delegation: new HttpIamDelegationRpc({ origin: config.FABRIKA_IAM_RPC_ORIGIN, delegationKey: config.FABRIKA_IAM_DELEGATION_KEY }),
		verifier: new TokenVerifier(iam, config.FABRIKA_IAM_ISSUER, {
			kind: 'resource',
			app: config.FABRIKA_BUILDER_CONTROL_APP,
			resource: config.FABRIKA_BUILDER_CONTROL_RESOURCE,
		}),
	})
	const handler = createGitBuilderHandler({
		service: new GitBuilderService(config.FABRIKA_BUILDER_GIT_BINDINGS, delegation),
		origin: config.FABRIKA_BUILDER_ORIGIN,
		issuer: config.FABRIKA_IAM_ISSUER,
		mcpIam: createIam(iamEnv, {
			appId: config.FABRIKA_BUILDER_APP_ID,
			tokenAudience: { kind: 'resource', app: config.FABRIKA_BUILDER_APP_ID, resource: `${config.FABRIKA_BUILDER_ORIGIN}/mcp` },
		}),
		browserIam: createIam(iamEnv, { appId: config.FABRIKA_BUILDER_APP_ID }),
	})
	return { server: Bun.serve({ port: config.PORT, fetch: handler }), db, sql }
}

if (import.meta.main) {
	const { server } = await startGitBuilder()
	console.info(`Git-first Builder listening on port ${server.port}`)
}
