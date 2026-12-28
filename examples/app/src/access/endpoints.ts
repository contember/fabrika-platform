import { app } from '../app-kit'
import { DimensionValues, Me, Readable } from '../schemas'
import { organizationValues, readable } from './logic'

export const access = app.group({ callers: ['human', 'machine', 'agent'] }, (r) => ({
	me: r.query({ output: Me, access: { member: true } })
		.handle(({ ctx }) => ({ id: ctx.principal.id, label: ctx.principal.label })),
	projects: r.query({
		output: Readable,
		access: { action: 'example.read', over: 'project' },
		mcp: { name: 'list_projects', description: 'Lists the ids of the projects you may read. `all` means every project, by whatever id.' },
	})
		.handle(({ ctx }) => readable(ctx.within.values)),
	organizations: r.query({ output: Readable, access: { action: 'example.read', over: 'organization' } })
		.handle(({ ctx }) => readable(ctx.within.values)),
	// The console lists a grant's organizations from here, called as the granting administrator (ADR-0085 §4).
	organizationValues: r.query({ output: DimensionValues, access: { action: 'example.read', over: 'organization' } })
		.handle(({ ctx }) => organizationValues(ctx.within.values)),
}))
