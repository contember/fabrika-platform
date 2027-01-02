import type { TypedColumnList } from '@fabrika/db'

export interface MediaTable {
	id: string
	workspace_id: string
	recording: string | null
	original: string | null
	clip: string | null
	version: number
}

export interface DB {
	media: MediaTable
}

export const columns: TypedColumnList<DB> = {
	media: { columns: ['id', 'workspace_id', 'recording', 'original', 'clip', 'version'], foreignKeys: [] },
}
