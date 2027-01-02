import type { DeployLocks } from '@fabrika/platform'
import { ControlApiError } from '../api/domain'
import { exclusively, type Lease } from '../lease'

/**
 * Every write of a mail rule runs in here, a person's direct one included: what a request's page says of a message takes
 * the rules around the one it changes, so no other rule may change between their check and the write.
 */
export const changingMailRules = <T>(locks: DeployLocks, signal: AbortSignal, change: (lease: Lease) => Promise<T>): Promise<T> =>
	exclusively(locks, 'mail-rules', signal, () => new ControlApiError(409, 'another mail rule is being changed; try again'), change)
