import { PostgresDatabase, S3BlobStore } from '@fabrika/platform-node'
import { chmod } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { BuilderError } from '../model'
import { exportBuilderBackup, readBuilderBackup, restoreBuilderBackup, writeBuilderBackup } from './backup'
import { exportLegacyBuilder } from './legacy'
import { migrateBuilder } from './migrate'
import { SqlBuilderStore } from './repository'

const connectionSchema = z.object({
	databaseUrl: z.string().url(),
	bucket: z.string().min(1),
	accessKeyId: z.string().min(1),
	secretAccessKey: z.string().min(1),
	endpoint: z.string().url().optional(),
	region: z.string().optional(),
})
function connection(restore: boolean) {
	const prefix = restore ? 'FABRIKA_BUILDER_RESTORE_' : 'FABRIKA_BUILDER_'
	return connectionSchema.parse({
		databaseUrl: process.env[`${prefix}DATABASE_URL`],
		bucket: process.env[`${prefix}S3_BUCKET`],
		accessKeyId: process.env[`${prefix}S3_ACCESS_KEY_ID`],
		secretAccessKey: process.env[`${prefix}S3_SECRET_ACCESS_KEY`],
		endpoint: process.env[`${prefix}S3_ENDPOINT`],
		region: process.env[`${prefix}S3_REGION`],
	})
}
const help = `Builder persistence maintenance (JSON output; never prompts)
Usage: bun src/persistence/cli.ts <noun> <verb> --file <backup.json> [--json] [--dry-run]

  backup export     Create a repeatable-read SQL snapshot and verified artifact inventory.
  backup validate   Validate every source digest, reference and artifact byte before any connection.
  backup restore    Restore to a fresh isolated database and bucket; never replay external effects.
  legacy export     Export source, plans and reviews from --source <state.sqlite>.
  commands          Print the command catalog.

--file is required for backup commands and legacy export. --source is required for legacy export.
--dry-run is supported for restore and validates the file without opening database or object storage.
No command reads stdin. Exit 2 means invalid input/conflict; exit 4 means storage/maintenance failure.
Export requires FABRIKA_BUILDER_DATABASE_URL and FABRIKA_BUILDER_S3_BUCKET,
FABRIKA_BUILDER_S3_ACCESS_KEY_ID, FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY;
optional FABRIKA_BUILDER_S3_ENDPOINT and FABRIKA_BUILDER_S3_REGION.
Restore uses the same suffixes under FABRIKA_BUILDER_RESTORE_ and refuses source coordinates.
Stop destination consumers before restore. Apply migrations before starting normal service consumers.
Example: bun src/persistence/cli.ts backup validate --file backup.json --json
`

export async function builderPersistenceMain(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			file: { type: 'string' },
			source: { type: 'string' },
			json: { type: 'boolean' },
			help: { type: 'boolean' },
			'dry-run': { type: 'boolean' },
		},
	})
	if (values.help) {
		console.log(help)
		return
	}
	const [noun, verb, ...extra] = positionals
	if (noun === 'commands') {
		console.log(JSON.stringify({ commands: ['backup export', 'backup validate', 'backup restore', 'legacy export'] }))
		return
	}
	if (extra.length || !values.file) throw new BuilderError('Invalid command arguments', 400)
	if (noun === 'legacy' && verb === 'export') {
		if (!values.source) throw new BuilderError('Legacy source is required', 400)
		const backup = exportLegacyBuilder(values.source)
		await writeBuilderBackup(values.file, backup)
		await chmod(values.file, 0o600)
		console.log(
			JSON.stringify({ file: values.file, projects: backup.projects.length, revisions: backup.revisions.length, reviews: backup.reviews.length }),
		)
		return
	}
	if (noun !== 'backup' || !['export', 'validate', 'restore'].includes(verb ?? '')) throw new BuilderError('Unknown command', 400)
	if (verb === 'validate' || verb === 'restore') {
		const backup = await readBuilderBackup(values.file)
		if (verb === 'validate' || values['dry-run']) {
			console.log(
				JSON.stringify({
					valid: true,
					projects: backup.projects.length,
					revisions: backup.revisions.length,
					artifacts: backup.artifacts.length,
					externalReplays: 0,
				}),
			)
			return
		}
		const config = connection(true)
		const { FABRIKA_BUILDER_DATABASE_URL, FABRIKA_BUILDER_S3_BUCKET, FABRIKA_BUILDER_S3_ENDPOINT } = process.env
		if (
			config.databaseUrl === FABRIKA_BUILDER_DATABASE_URL
			|| (config.bucket === FABRIKA_BUILDER_S3_BUCKET && config.endpoint === FABRIKA_BUILDER_S3_ENDPOINT)
		) throw new BuilderError('Restore coordinates must be isolated', 400)
		const db = PostgresDatabase.connect(config.databaseUrl, { max: 1 })
		try {
			await migrateBuilder(db)
			await restoreBuilderBackup(new SqlBuilderStore(db), S3BlobStore.connect(config), backup)
		} finally {
			await db.close()
		}
		console.log(JSON.stringify({ restored: true, projects: backup.projects.length, externalReplays: 0 }))
		return
	}
	const config = connection(false)
	const db = PostgresDatabase.connect(config.databaseUrl, { max: 1 })
	try {
		const backup = await exportBuilderBackup(new SqlBuilderStore(db), S3BlobStore.connect(config), 'postgres')
		await writeBuilderBackup(values.file, backup)
		await chmod(values.file, 0o600)
		console.log(JSON.stringify({ file: values.file, projects: backup.projects.length, artifacts: backup.artifacts.length }))
	} finally {
		await db.close()
	}
}

if (import.meta.main) {
	try {
		await builderPersistenceMain(Bun.argv.slice(2))
	} catch (error) {
		const invalid = error instanceof BuilderError || error instanceof z.ZodError || error instanceof TypeError
		console.error(
			JSON.stringify({
				error: {
					code: invalid ? 'INVALID_INPUT' : 'MAINTENANCE_FAILED',
					message: invalid ? 'Invalid input or destination conflict. Use --help.' : 'Persistence maintenance failed; inspect storage availability.',
				},
			}),
		)
		process.exitCode = invalid ? 2 : 4
	}
}
