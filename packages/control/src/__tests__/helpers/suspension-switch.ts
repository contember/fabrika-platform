import type { ProviderApprovedAccess, ProviderSuspension } from '@fabrika/provider-contract'
import { notesArtifact } from '../../../../auth-core/src/__tests__/fixtures/notes-artifact'

/** Where a set of the switch stops: before the provider changed it, or after, its confirmation lost. */
export type SwitchInterruption = 'before' | 'after' | null

/**
 * A provider's suspension switch (`ProviderSuspension`) over environments on Postgres: it holds what the last set wrote,
 * confirms each set with a version, and answers `refusal` with what the test sets.
 */
export class FakeSwitch {
	holds = false
	/** Whether the environment's jobs run on the version the last set wrote: false after a set cut off once it had written. */
	jobsUpdated = true
	/** Each set, in order: `true` for a suspension. */
	readonly sets: boolean[] = []
	/** The next set fails, before or after the switch changed. */
	interrupt: SwitchInterruption = null
	/** What `refusal` answers. */
	refusal: string | null = null
	/** The next read fails. */
	unreadable = false

	readonly suspension: ProviderSuspension = {
		covers: (access: ProviderApprovedAccess) => access.storage === 'postgres',
		refusal: () => this.refusal,
		set: ({ suspended }) => {
			const interruption = this.interrupt
			this.interrupt = null
			if (interruption === 'before') return Promise.reject(new Error('cloudflare: the provider dropped the request'))
			this.sets.push(suspended)
			this.holds = suspended
			this.jobsUpdated = interruption !== 'after'
			if (interruption === 'after') return Promise.reject(new Error('cloudflare: the provider dropped the confirmation'))
			return Promise.resolve({ version: `v${this.sets.length}` })
		},
		read: () => {
			if (this.unreadable) {
				this.unreadable = false
				return Promise.reject(new Error('cloudflare: unreadable'))
			}
			return Promise.resolve(this.holds)
		},
	}
}

/** A published snapshot of the notes contract whose data is in Postgres through Hyperdrive. */
export const POSTGRES_SNAPSHOT = JSON.stringify({
	version: 1,
	contract: notesArtifact,
	migrations: [],
	storage: 'postgres',
	provisioningSecret: 'DATABASE_URL',
	checker: '0.9.0',
})

export const POSTGRES_RUN_ID = '01920000-0000-7000-8000-0000000000aa'
