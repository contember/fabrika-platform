// Throwaway: one timed download of a database export in the runner's container, then the row-by-row check of the file.
import { mkdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseExportError, downloadDatabaseExport } from '../database-export'

export interface MeasureJob {
	accountId: string
	namespaceId: string
	objectName: string
	bookmark: string
	apiToken: string
}

const state: Record<string, unknown> = { phase: 'idle' }
export const measured = (): Record<string, unknown> => ({ ...state, at: new Date().toISOString() })

const memory = async (): Promise<number> => {
	const info = await Bun.file('/proc/meminfo').text()
	const kb = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(info)?.[1] ?? 0)
	return Math.round((kb('MemTotal') - kb('MemAvailable')) / 1000)
}

export const measure = async (job: MeasureJob, workspace: string): Promise<void> => {
	const directory = join(workspace, 'export')
	await rm(directory, { recursive: true, force: true })
	await mkdir(directory, { recursive: true })
	const used = async () => {
		const s = await statfs(workspace)
		return { used: ((s.blocks - s.bfree) * s.bsize) / 1e6, total: (s.blocks * s.bsize) / 1e6 }
	}
	const before = await used()
	state['disk_total_mb'] = Math.round(before.total)
	state['memory_before_mb'] = await memory()
	let peakRss = 0, peakMemory = 0, peakDisk = 0
	const sample = async () => {
		peakRss = Math.max(peakRss, process.memoryUsage().rss / 1e6)
		peakMemory = Math.max(peakMemory, await memory())
		peakDisk = Math.max(peakDisk, (await used()).used - before.used)
		state['peak'] = { runner_rss_mb: Math.round(peakRss), machine_memory_used_mb: peakMemory, disk_mb: Math.round(peakDisk) }
	}
	const timer = setInterval(() => void sample(), 250)
	const started = Date.now()
	const answers: number[] = []
	let bodyAt = 0
	state['phase'] = 'downloading'
	state['started'] = new Date().toISOString()
	try {
		const exported = await downloadDatabaseExport(job, directory, {
			fetch: async (url, init) => {
				const response = await fetch(url, init)
				answers.push(response.status)
				if (response.status === 200) bodyAt = Date.now()
				return response
			},
			sleep: Bun.sleep,
			now: Date.now,
		})
		const seconds = (Date.now() - bodyAt) / 1000
		await sample()
		Object.assign(state, {
			answers,
			wait_s: (bodyAt - started) / 1000,
			download_s: seconds,
			database_bytes: exported.databaseBytes,
			wal_bytes: exported.walBytes,
			mb_s: Math.round((exported.databaseBytes + exported.walBytes) / 1e5 / seconds) / 10,
			whole: true,
		})
	} catch (error) {
		await sample()
		Object.assign(state, {
			answers,
			wait_s: bodyAt === 0 ? null : (bodyAt - started) / 1000,
			download_s: bodyAt === 0 ? null : (Date.now() - bodyAt) / 1000,
			whole: false,
			code: error instanceof DatabaseExportError ? error.code : 'unknown',
			message: error instanceof DatabaseExportError ? error.message : 'unknown',
			phase: 'done',
		})
		clearInterval(timer)
		return
	}
	state['phase'] = 'checking'
	const checkStarted = Date.now()
	await Bun.write(join(directory, 'taken.json'), '{}')
	const child = Bun.spawn(['bun', join(import.meta.dir, 'check.ts'), directory, join(directory, 'taken.json')], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: { PATH: process.env['PATH'] ?? '' },
	})
	const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	clearInterval(timer)
	Object.assign(state, { check: out.trim() === '' ? err.slice(-400) : JSON.parse(out), check_s: (Date.now() - checkStarted) / 1000, phase: 'done' })
}
