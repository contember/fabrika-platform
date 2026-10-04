import { test } from 'bun:test'
import { createPostgres, hasPostgres, skipReason } from '../../../platform-node/src/__tests__/helpers/postgres'
import { verifyRevisionBindingPersistence } from './revision-binding-fixture'

if (!hasPostgres) console.warn(`revision-binding-postgres.test.ts ${skipReason}`)

test.skipIf(!hasPostgres)(
	'Postgres executes the shared exact-ref enrollment SQL with concurrent retry and unchanged-ceiling enforcement',
	async () => {
		const fixture = await createPostgres('source_revisions')
		try {
			await verifyRevisionBindingPersistence(fixture.db)
		} finally {
			await fixture.close()
		}
	},
)
