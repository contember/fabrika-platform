// The Bun host (`src/bun/runtime.ts`) with the Google Cloud provider composed in: the runtime of a Google Cloud installation.

import { createRuntime as createBunRuntime, type Runtime, type RuntimeOverrides } from '../bun/runtime'
import { gcpComposition } from './provider'

export type { Runtime, RuntimeOverrides } from '../bun/runtime'

export function createRuntime(source: Record<string, string | undefined> = process.env, overrides: RuntimeOverrides = {}): Runtime {
	return createBunRuntime(gcpComposition, source, overrides)
}
