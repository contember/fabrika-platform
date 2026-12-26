// The publish floors: the first framework release whose source enforces a field an artifact may state (ADR-0062,
// ADR-0073 §5), or serves an operation Control drives (ADR-0099). A floor is the release after the source version when its enforcement lands, since the source version
// names the last release cut. `enforcement-floors.test.ts` holds that, and `scripts/release.ts` refuses a tag below a
// floor of its own source and a hotfix whose tag reaches a floor its base is below. Type imports only: the release
// script loads this module.

import type { Release } from './readers'

/**
 * The first framework release whose data layer and dispatch enforce relations, `via`, `confers` and `when`. Compared
 * with its prerelease: every earlier `0.9.0-*` release reads none of them and would widen access.
 */
export const RELATION_GRANTS_SINCE: Release = { text: '0.9.0-dev.13', major: 0, minor: 9, patch: 0 }

/**
 * The first framework release that ANDs a table's `relationWhen` onto its relation's terms, and reads a table's access
 * views (ADR-0076). An earlier one ignores `relationWhen` and refuses `access` at build and boot.
 */
export const RELATION_WHEN_SINCE: Release = { text: '0.9.0-dev.14', major: 0, minor: 9, patch: 0 }

/**
 * The first framework release whose importer takes an import's approved digest on every step and answers the hash of
 * the rows its migrations wrote (ADR-0099). An earlier one refuses both keys with the uniform refusal, which Control
 * reads as an unreachable object, so an import into it would keep the environment frozen.
 */
export const DATA_IMPORT_SINCE: Release = { text: '0.9.0-dev.96', major: 0, minor: 9, patch: 0 }

/**
 * The first framework release that refuses a direct hold of an action held through a relation only (ADR-0103). An
 * earlier one does not know the field: it would build the contract without it, and IAM would grant the action to anyone.
 */
export const RELATION_ACTIONS_SINCE: Release = { text: '0.9.0-dev.114', major: 0, minor: 9, patch: 0 }

/**
 * The first framework release that refuses a request without a browser session at an endpoint declared `session: 'live'`
 * (ADR-0104). An earlier one does not know the field, and its handler would find no `ctx.session`.
 */
export const LIVE_SESSION_SINCE: Release = { text: '0.9.0-dev.115', major: 0, minor: 9, patch: 0 }

/**
 * The first framework release that knows `signsOut` and `members.signOut` (ADR-0104 §6). An earlier one builds the
 * contract without them, so nothing would ask IAM, and its reader would show the approver no such reach.
 */
export const SIGN_OUTS_SINCE: Release = { text: '0.9.0-dev.114', major: 0, minor: 9, patch: 0 }

/** Every publish floor, in ascending order. */
export const PUBLISH_FLOORS: readonly Release[] = [
	RELATION_GRANTS_SINCE,
	RELATION_WHEN_SINCE,
	DATA_IMPORT_SINCE,
	RELATION_ACTIONS_SINCE,
	LIVE_SESSION_SINCE,
	SIGN_OUTS_SINCE,
]
