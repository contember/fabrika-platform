#!/usr/bin/env bun
// The process a database export job runs in, apart from the server's: SQLite blocks its thread for minutes, and the
// server has to answer the job's status meanwhile. The job comes on stdin, the outcome goes to stdout as one JSON line
// and progress to stderr, which is the container's log.

import { databaseExportJobSchema } from '@fabrika/provider-cloudflare/runner'
import { freeBytes, runDatabaseExport } from './export-job'

const job = databaseExportJobSchema.parse(await Bun.stdin.json())
const status = await runDatabaseExport(job, {
	fetch: (url, init) => fetch(url, init),
	sleep: (ms) => Bun.sleep(ms),
	now: () => Date.now(),
	workspace: process.argv[2] ?? '/workspace',
	freeBytes,
	log: (line) => console.error(`export ${job.dump}: ${line}`),
})
console.info(JSON.stringify(status))
