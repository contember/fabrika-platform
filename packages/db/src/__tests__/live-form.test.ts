// The platform's release may write the triggers of an application that is built on another one (ADR-0106), and all that
// both know of it is the number of the form.

import { canonicalJson, sha256Hex } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { liveTables } from '../live-tables'
import { liveStanding, postgresLiveTriggers, readsStanding, sqliteLiveTriggers } from '../live-triggers'
import { liveWorld } from './fixtures/live-world'

const live = liveTables(liveWorld)

describe('the form of the live triggers', () => {
	test('it is the one that this release writes and reads', () => {
		const made = [postgresLiveTriggers('app_live', live).map(({ body }) => body), sqliteLiveTriggers(live).map(({ sql }) => sql)]
		// What the triggers of one contract write down changed. Raise `LIVE_FORM` too if either is so:
		// - a release from before it would miss a change by the new ones, or read one as something else;
		// - this release relies on what the old ones do not write down, such as an end of somebody's access that is new. It
		//   may meet them, where the application is newer than the platform, and would grant what nothing takes back.
		// Neither release then tells of a change until both are of one form, and each says so. What only runs faster, or is
		// said in other words, moves the digest alone.
		expect({ form: liveStanding(live).split('.')[0], triggers: made.map((of) => sha256Hex(canonicalJson(of))) }).toEqual({
			form: '!1',
			triggers: [
				'd1f1e83a0e81fbb587c8d0341d86ab5e6a6e118bdb326aaed060aa5aad1e4f65',
				'2d943b26e7950863cbf31dc24f9c694355416e61bbe3c26e7c9659b3f135c33e',
			],
		})
	})

	test('another contract is of the same form, and another form is read by nobody', () => {
		const { projects: _left, ...fewer } = live
		expect(liveStanding(fewer)).not.toBe(liveStanding(live))
		expect([liveStanding(live), liveStanding(fewer), '!2.abc', '!10.abc', '!1', '!', ''].map(readsStanding)).toEqual([
			true,
			true,
			false,
			false,
			false,
			false,
			false,
		])
	})
})
