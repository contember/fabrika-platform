// A kit application whose files are played and handed over (`file-ranges.test.ts`): a kind that answers byte ranges, an
// opaque one, and one that declares neither. Its migration is SQLite's, so it runs without a database service.

import { app } from './src/app-kit'
import { media } from './src/media/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { media }),
	health: c.health('/healthz'),
	files: {
		recordings: c.files({ types: ['video/mp4', 'video/webm'], maxBytes: 4194304, ranges: true }),
		originals: c.files({ opaque: true, maxBytes: 4194304, ranges: true }),
		clips: c.files({ types: ['video/mp4', 'image/png'], maxBytes: 4194304 }),
	},
}))
