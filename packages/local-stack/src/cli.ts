import { rmSync } from 'node:fs'
import { compose } from './compose'
import { STATE_DIR } from './prepare'
import { RECORDED_COMPOSE_PROJECT } from './project'
import { upLocalComposition } from './up'

const command = Bun.argv[2] ?? ''

try {
	if (command === 'up') {
		await upLocalComposition()
	} else if (command === 'status') {
		await compose(['ps'])
	} else if (command === 'down') {
		await compose(['down', '--remove-orphans'])
	} else if (command === 'reset') {
		// The project the stack was prepared as: a reset that names a new one moves the stack, so the old volumes go.
		await compose(['down', '--volumes', '--remove-orphans'], { project: RECORDED_COMPOSE_PROJECT })
		rmSync(STATE_DIR, { recursive: true, force: true })
		await upLocalComposition()
	} else {
		throw new Error('usage: bun src/cli.ts <up|status|reset|down>')
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : 'local stack command failed')
	process.exit(1)
}
