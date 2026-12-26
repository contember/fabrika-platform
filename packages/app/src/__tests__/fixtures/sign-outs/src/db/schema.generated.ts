import type { TypedColumnList } from '@fabrika/db'

export interface DB {
	departures: { id: string; request_id: string; person_id: string; state: string; confirmed_at: number | null }
}

export const columns: TypedColumnList<DB> = {
	departures: {
		columns: ['id', 'request_id', 'person_id', 'state', 'confirmed_at'],
		foreignKeys: [],
		notNull: ['id', 'request_id', 'person_id', 'state'],
	},
}
