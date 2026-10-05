import { expect, spyOn, test } from 'bun:test'
import { defaultBuilderLimits } from '../persistence/repository'
import { captureDockerOutput, DOCKER_INVENTORY_OUTPUT_LIMIT, dockerContainerNames } from './docker-output'
import { DockerExecutionHost } from './host'

function stream(text: string): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text)
	return new ReadableStream({
		start(controller) {
			for (let offset = 0; offset < bytes.byteLength; offset += 37) controller.enqueue(bytes.subarray(offset, offset + 37))
			controller.close()
		},
	})
}

test('inventory returns all 300 names beyond the diagnostic cap and covers default project/attempt quotas', async () => {
	const names = Array.from({ length: 300 }, () => `fabrika-builder-${Bun.randomUUIDv7()}-1`)
	const text = `${names.join('\n')}\n`
	expect(text.length).toBeGreaterThan(16_000)
	expect(dockerContainerNames(await captureDockerOutput(stream(text), DOCKER_INVENTORY_OUTPUT_LIMIT))).toEqual(names)
	const maxNameBytes = 'fabrika-builder-'.length + 36 + 1 + String(2_147_483_647).length + 1
	const maxDefaultNames = defaultBuilderLimits.maxProjects * 2 + defaultBuilderLimits.maxOperations * (defaultBuilderLimits.maxAttempts + 1)
	expect(DOCKER_INVENTORY_OUTPUT_LIMIT).toBeGreaterThanOrEqual(maxNameBytes * maxDefaultNames)
	const child = Bun.spawn([process.execPath, '-e', `process.stdout.write(${JSON.stringify(text)}); process.stderr.write('diagnostic warning')`], {
		stdout: 'pipe',
		stderr: 'pipe',
		stdin: 'ignore',
	})
	const spawn = spyOn(Bun, 'spawn').mockReturnValue(child)
	try {
		const host = new DockerExecutionHost({
			dataRoot: '/unused-data',
			hostDataRoot: '/unused-data',
			dockerHost: 'unix:///var/run/docker.sock',
			uid: 1000,
			gid: 1000,
			forwarderContainer: 'forwarder',
			networkPrefix: 'builder',
			checkTimeoutMs: 60_000,
			publicOriginTemplate: 'https://{projectId}-{environment}.example.test',
		})
		expect(await host.containers()).toEqual(names)
	} finally {
		spawn.mockRestore()
		await child.exited
	}
})

test('inventory overflow rejects a truncated partial name and a complete-line prefix instead of omitting names', async () => {
	const names = Array.from({ length: 3 }, () => `fabrika-builder-${Bun.randomUUIDv7()}-1`)
	const first = names[0]
	if (!first) throw new Error('Expected container name')
	const text = `${names.join('\n')}\n`
	for (const limit of [first.length - 1, first.length + 1]) {
		const captured = await captureDockerOutput(stream(text), limit)
		expect(() => dockerContainerNames(captured)).toThrow('inventory exceeds output bound')
	}
	expect(dockerContainerNames(await captureDockerOutput(stream(text), new TextEncoder().encode(text).byteLength))).toEqual(names)
})
