import { z } from 'zod/v4'
import { activities } from './src/activities/endpoints'
import { app } from './src/app-kit'
import { attachments } from './src/attachments/endpoints'
import { companies } from './src/companies/endpoints'
import { contacts } from './src/contacts/endpoints'
import { deals } from './src/deals/endpoints'
import { orgs } from './src/orgs/endpoints'
import { MAX_ATTACHMENT_BYTES } from './src/schemas'
import { overdue, tasks } from './src/tasks/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { orgs, companies, contacts, deals, tasks, activities, attachments }),
	site: c.spa('/', { dir: 'dist/web', access: { action: 'crm.read', over: 'org' } }),
	files: {
		attachments: c.files({ maxBytes: MAX_ATTACHMENT_BYTES, types: ['image/png', 'image/jpeg', 'application/pdf', 'text/plain', 'text/csv'] }),
	},
	jobs: { overdue },
	// Who has the same company open and who is editing it, for whoever may read it.
	rooms: { company: { on: 'company', action: 'crm.read', state: z.strictObject({ typing: z.boolean() }), expires: { typing: 5 } } },
	health: c.health('/healthz'),
}))
