// The names of an application environment's files bucket (ADR-0065 §6, ADR-0070 §12): the one it was created with, and
// the one a relocation moved it to. oblaka-free, so the control provider and the deployer share them.

import type { LocationHint } from './runner-protocol'

/** R2's bucket names: 3 to 63 lowercase letters, digits and hyphens, starting and ending with a letter or a digit. */
export const R2_BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

/** The files bucket before oblaka's environment prefix: `<app>-files`, or `<app>-files-<location>` once relocated. */
export const filesBucketName = (appId: string, location: LocationHint | null): string =>
	location === null ? `${appId}-files` : `${appId}-files-${location}`

/** The remote name oblaka gives it, prefixed with the environment (`local` included); null when R2 would refuse it. */
export const filesBucketRemote = (appId: string, env: string, location: LocationHint | null): string | null => {
	const remote = `${env}-${filesBucketName(appId, location)}`
	return R2_BUCKET_NAME.test(remote) ? remote : null
}
