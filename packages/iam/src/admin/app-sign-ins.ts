import type { AppSignInsDto, AppSignInsInput, ListResponse } from '@fabrika/iam-contract'
import { unixNow } from '../repositories/sql'
import type { AdminContext } from './context'
import { managesApp } from './user-admin'

/**
 * The sign-ins to each named application the caller administers (`managesApp`), in the order named. An application out
 * of its reach is left out; one nobody signed in to, or IAM has never heard of, answers null and zeros.
 */
export async function listAppSignInsUseCase(c: AdminContext, input: AppSignInsInput): Promise<ListResponse<AppSignInsDto>> {
	const apps = [...new Set(input.apps)].filter((app) => managesApp(c.services, c.administration, app))
	if (apps.length === 0) return { items: [] }
	const totals = new Map((await c.services.repositories.sessions.appSignInTotals(unixNow())).map((row) => [row.app, row]))
	return {
		items: apps.map((app) => {
			const row = totals.get(app)
			return { app, lastSignInAt: row?.lastSignedInAt ?? null, people30d: row?.people30d ?? 0, people90d: row?.people90d ?? 0 }
		}),
	}
}
