// The application `fabrika app dev`'s cron schedules are tested on: a job of every minute and one of the morning that
// each record their run, a job that throws, and a job that neither ends nor heeds its signal.

import { app } from './src/app-kit'
import { broken, deaf, every, morning, runs } from './src/runs'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { runs }),
	jobs: { every, morning, broken, deaf },
}))
