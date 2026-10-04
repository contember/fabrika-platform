import { z } from 'zod'
import { TestDatabase } from '../src/__tests__/sqlite'
import { parse, parseJson } from '../src/broker-protocol'
import { attemptSchema } from '../src/custody-schemas'
import { createSwarmVmExecutionProvider } from '../src/provider'
import { checkInput, providerConfig } from './fixtures'

try {
	const raw = Bun.argv[2]
	if (!raw) throw new Error('Missing configuration')
	const fixture = parse(z.strictObject({ database: z.string(), apiOrigin: z.string(), attempt: attemptSchema }), parseJson(raw))
	const database = new TestDatabase(fixture.database)
	try {
		const module = await createSwarmVmExecutionProvider({ database, config: { ...providerConfig, apiOrigin: fixture.apiOrigin } })
		const handle = await module.runtime.prepare({
			attempt: fixture.attempt,
			target: module.encodeTarget({ poolBindingReference: providerConfig.poolBindingReference }),
		})
		await module.runtime.dispatch(handle, checkInput(), { signal: new AbortController().signal, assertCurrent: async () => {} })
		process.stdout.write('{"state":"finished"}\n')
	} finally {
		database.sqlite.close()
	}
} catch {
	process.stdout.write('{"state":"unknown"}\n')
	process.exitCode = 1
}
