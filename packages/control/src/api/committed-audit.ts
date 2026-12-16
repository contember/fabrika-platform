import { logFailure } from '../error-label'

/**
 * Writes one audit entry of a change that already committed. A failure is logged under a reference and answered as it,
 * never thrown: the next entry and the post-commit hooks still run, and the caller still answers what committed.
 */
export function auditCommitted(what: string, write: () => Promise<void>): Promise<string | null> {
	return write().then(
		() => null,
		(cause: unknown) => logFailure(`the ${what} audit entry of a committed change`, cause),
	)
}

/** The warning a committed change answers beside its result when some of its audit entries failed (none: no field). */
export function committedAuditWarning(change: string, references: readonly (string | null)[]): { warning?: string } {
	const failed = references.filter((reference) => reference !== null)
	if (failed.length === 0) return {}
	const entries = failed.length === 1 ? 'one of its audit entries' : `${failed.length} of its audit entries`
	return {
		warning: `${change} committed, but Control could not record ${entries}; tell the operator and quote reference ${failed.join(', ')}.`,
	}
}
