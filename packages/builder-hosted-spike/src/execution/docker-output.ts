import { z } from 'zod'
import { BuilderError } from '../model'

// Covers the default project/operation quotas, including abandoned attempts; larger inventories fail explicitly.
export const DOCKER_INVENTORY_OUTPUT_LIMIT = 32_000_000
const containerNameSchema = z.string().regex(/^fabrika-builder-[a-f0-9-]+-\d+$/)

export interface CapturedDockerOutput {
	text: string
	truncated: boolean
}

export async function captureDockerOutput(stream: ReadableStream<Uint8Array>, limit: number): Promise<CapturedDockerOutput> {
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let text = ''
	let bytes = 0
	let truncated = false
	try {
		for (;;) {
			const chunk = await reader.read()
			if (chunk.done) break
			const remaining = Math.max(0, limit - bytes)
			text += decoder.decode(chunk.value.subarray(0, remaining), { stream: true })
			bytes += chunk.value.byteLength
			if (bytes > limit) truncated = true
		}
		text += decoder.decode()
	} finally {
		reader.releaseLock()
	}
	return { text, truncated }
}

export function dockerContainerNames(output: CapturedDockerOutput): string[] {
	if (output.truncated) throw new BuilderError('Execution host container inventory exceeds output bound', 503)
	return output.text.trim() ? output.text.trim().split('\n').map((name) => containerNameSchema.parse(name)) : []
}
