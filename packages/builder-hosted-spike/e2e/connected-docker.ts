export async function connectedDockerResult(args: string[], input?: string) {
	const child = Bun.spawn(['docker', ...args], {
		stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	return { exitCode, stdout, stderr }
}

export async function connectedDocker(args: string[], input?: string): Promise<string> {
	const result = await connectedDockerResult(args, input)
	if (result.exitCode !== 0) throw new Error(`Offline execution container ${args[0]} failed (exit ${result.exitCode})`)
	return result.stdout.trim()
}
