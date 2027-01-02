// The rooms of the hubs that tests run in a runtime of their own (ADR-0112).

import type { RoomRules } from '../../live/rooms'

export const RULES: RoomRules = {
	rooms: {
		thread: {
			on: 'thread',
			action: 'chat.open',
			state: {
				type: 'object',
				fields: {
					typing: { type: 'boolean' },
					at: {
						type: 'optional',
						inner: { type: 'string', format: null, minLength: null, maxLength: null, pattern: null, startsWith: null, endsWith: null, includes: null },
					},
				},
			},
			expires: { typing: 5 },
		},
	},
	online: { action: 'people.list' },
}
