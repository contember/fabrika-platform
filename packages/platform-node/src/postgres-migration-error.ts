/** A refusal or failure of the runner itself. Its message names no credential; a driver error is its `cause`. */
export class PostgresMigrationError extends Error {
	override readonly name = 'PostgresMigrationError'
	readonly #sql: string | undefined

	/** `sql` is the migration the server was running, when it failed there. */
	constructor(message: string, options: { readonly cause?: unknown; readonly sql?: string } = {}) {
		super(message, options)
		this.#sql = options.sql
	}

	/** The migration the server was running; a getter, so an error that is printed prints no file. */
	get sql(): string | undefined {
		return this.#sql
	}
}
