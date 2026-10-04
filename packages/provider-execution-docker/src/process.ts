import { ExecutionContractError } from '@fabrika/provider-contract'
import { z } from 'zod'

export interface CapturedOutput {
	readonly text: string
	readonly overflow: boolean
}
export interface DockerProcessRequest {
	readonly argv: readonly string[]
	readonly env: { readonly PATH: string; readonly HOME: string }
	readonly timeoutMs: number
	readonly signal: AbortSignal
}
export interface DockerProcessResult {
	readonly exitCode: number
	readonly stdout: CapturedOutput
	readonly stderr: CapturedOutput
}
export type DockerProcessRunner = (request: DockerProcessRequest) => Promise<DockerProcessResult>
export const processResultSchema = z.object({
	exitCode: z.number().int().min(0).max(255),
	stdout: z.object({ text: z.string().max(65_536), overflow: z.boolean() }).strict(),
	stderr: z.object({ text: z.string().max(65_536), overflow: z.boolean() }).strict(),
}).strict()

export async function captureOutput(stream: ReadableStream<Uint8Array>, limit = 65_536): Promise<CapturedOutput> {
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let text = ''
	let retained = 0
	let overflow = false
	try {
		for (;;) {
			const chunk = await reader.read()
			if (chunk.done) break
			const keep = Math.min(limit - retained, chunk.value.byteLength)
			text += decoder.decode(chunk.value.subarray(0, keep), { stream: true })
			retained += keep
			if (keep < chunk.value.byteLength) overflow = true
		}
		text += decoder.decode()
		return { text, overflow }
	} finally {
		reader.releaseLock()
	}
}

export const runDockerProcess: DockerProcessRunner = async (request) => {
	request.signal.throwIfAborted()
	const child = Bun.spawn([...request.argv], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: request.env,
	})
	let interrupted = false
	const kill = () => {
		interrupted = true
		child.kill()
	}
	const timer = setTimeout(kill, request.timeoutMs)
	request.signal.addEventListener('abort', kill, { once: true })
	if (request.signal.aborted) kill()
	try {
		const [stdout, stderr, exitCode] = await Promise.all([captureOutput(child.stdout), captureOutput(child.stderr), child.exited])
		if (interrupted || request.signal.aborted || exitCode < 0) throw new ExecutionContractError('transport')
		return { stdout, stderr, exitCode }
	} finally {
		clearTimeout(timer)
		request.signal.removeEventListener('abort', kill)
	}
}
