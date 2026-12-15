import type { ContractArtifact } from '@fabrika/auth-core'
import { notesArtifact } from '../../../../auth-core/src/__tests__/fixtures/notes-artifact'
import type { ZeropsOwnedRuntime } from '../../types'

/** A contract that owns its database: layers 1 and 2 only, with a health endpoint for the readiness check. */
export const OWNED_CONTRACT: ContractArtifact = { ...notesArtifact, app: 'shop', database: 'owned', files: {}, jobs: {} }

/** The same contract without the declaration. */
export const { database: _database, ...UNOWNED_CONTRACT } = OWNED_CONTRACT

export const OWNED_RUNTIME: ZeropsOwnedRuntime = {
	bootstrap: 'bun run db:bootstrap',
	build: 'bun install --frozen-lockfile && bun run build',
	migrate: 'bun run db:migrate',
	start: 'bun run start',
	logins: { migrate: 'shop_migrator', serve: 'shop_runtime' },
}
