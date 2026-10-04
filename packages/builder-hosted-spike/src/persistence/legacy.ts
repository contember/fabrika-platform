import { Database } from 'bun:sqlite'
import { z } from 'zod'
import { BuilderError, projectSchema, reviewSchema } from '../model'
import { type BuilderBackup, validateBuilderBackup } from './backup'
import { validateRevision } from './contracts'

/** Read-only export preserves source, plan and review evidence without reviving legacy containers. */
export function exportLegacyBuilder(path: string): BuilderBackup {
	const db = new Database(path, { readonly: true, strict: true })
	try {
		const rows: unknown[] = db.query('SELECT kind, document FROM records ORDER BY rowid').all()
		const projects: BuilderBackup['projects'] = []
		const revisions: BuilderBackup['revisions'] = []
		const reviews: BuilderBackup['reviews'] = []
		for (const value of rows) {
			const row = z.object({ kind: z.string(), document: z.string() }).parse(value)
			const record: unknown = JSON.parse(row.document)
			if (row.kind === 'project') projects.push(projectSchema.parse(record))
			else if (row.kind === 'revision') revisions.push(validateRevision(record))
			else if (row.kind === 'review') reviews.push(reviewSchema.parse(record))
			else if (row.kind !== 'job' && row.kind !== 'runtime') throw new BuilderError('Unknown legacy record kind', 400)
		}
		return validateBuilderBackup({
			format: 1,
			createdAt: new Date().toISOString(),
			projects,
			revisions,
			reviews,
			operations: [],
			policyEvidence: [],
			artifacts: [],
		})
	} finally {
		db.close()
	}
}
