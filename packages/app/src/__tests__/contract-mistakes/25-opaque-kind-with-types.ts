import { defineContract } from '@fabrika/app/contract'

export const contract = defineContract({
	app: 'notes',
	dimensions: { workspace: {} },
	actions: { 'notes.read': 'Read notes' },
	roles: { reader: { grants: ['notes.read'] } },
}, (c) => ({
	health: c.health('/healthz'),
	// mistake: an opaque kind verifies no type, so it names none
	files: { originals: c.files({ opaque: true, types: ['text/html'], maxBytes: 1024 }) },
}))
