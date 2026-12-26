// The application `fabrika app dev`'s cron schedules are tested on: a job of every minute and one of the morning that
// each record their run, a job that throws, a job that neither ends nor heeds its signal, two that wait in a query, and one that
// kicks a job that waits for its signal.

import { app } from './src/app-kit'
import { broken, deaf, dozer, every, kicker, morning, runs, sleeper, waits } from './src/runs'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { runs }),
	jobs: { every, morning, broken, deaf, sleeper, dozer, kicker, waits },
}))
