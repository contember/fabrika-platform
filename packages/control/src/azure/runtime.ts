// The Bun host (`src/bun/runtime.ts`) with the Azure provider composed in: the runtime of an Azure installation.

import { createRuntime as createBunRuntime, type Runtime, type RuntimeOverrides } from '../bun/runtime'
import { azureComposition } from './provider'

export type { Runtime, RuntimeOverrides } from '../bun/runtime'

export function createRuntime(source: Record<string, string | undefined> = process.env, overrides: RuntimeOverrides = {}): Runtime {
	return createBunRuntime(azureComposition, source, overrides)
}
