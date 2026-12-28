// The names of an application environment's files bucket (ADR-0065 §6, ADR-0070 §12): the one it was created with, and
// the one a relocation moved it to. oblaka-free, so the control provider and the deployer share them.

import { type DataJurisdiction, isDataJurisdiction } from './data-jurisdiction'
import { isLocationHint, type LocationHint } from './runner-protocol'

/**
 * Where Control records an environment's files bucket was moved to: near a location hint (ADR-0070 §12), or into a data
 * jurisdiction (ADR-0113 §5). Either names the bucket, so the bucket moved from and the one moved to never share a name.
 */
export type FilesLocation = LocationHint | DataJurisdiction

export const isFilesLocation = (value: string): value is FilesLocation => isLocationHint(value) || isDataJurisdiction(value)

/** The location as a hint a bucket or an object may be created near; undefined for a jurisdiction, which takes none. */
export const hintOf = (location: FilesLocation | undefined): LocationHint | undefined =>
	location === undefined || isDataJurisdiction(location) ? undefined : location

/** R2's bucket names: 3 to 63 lowercase letters, digits and hyphens, starting and ending with a letter or a digit. */
export const R2_BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

/** The files bucket before oblaka's environment prefix: `<app>-files`, or `<app>-files-<location>` once relocated. */
export const filesBucketName = (appId: string, location: FilesLocation | null): string =>
	location === null ? `${appId}-files` : `${appId}-files-${location}`

/** The remote name oblaka gives it, prefixed with the environment (`local` included); null when R2 would refuse it. */
export const filesBucketRemote = (appId: string, env: string, location: FilesLocation | null): string | null => {
	const remote = `${env}-${filesBucketName(appId, location)}`
	return R2_BUCKET_NAME.test(remote) ? remote : null
}
