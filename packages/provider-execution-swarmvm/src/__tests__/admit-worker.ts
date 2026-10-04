import { CustodyStore } from '../custody'
import { CustodyError } from '../errors'
import { attemptFixture, inputFixture, leaseKey } from './fixtures'
import { TestDatabase } from './sqlite'

const path = Bun.argv[2]
const gate = Bun.argv[3]
const attemptId = Bun.argv[4] ?? attemptFixture.attemptId
if (path === undefined || gate === undefined) throw new Error('Missing test worker path')
const db = new TestDatabase(path)
const store = new CustodyStore({ db, installationId: 'installation-one', poolBindingId: 'pool-one', leaseKey: await leaseKey() })
const handle = await store.prepare({ attempt: { ...attemptFixture, attemptId }, target: { poolBindingId: 'pool-one' }, input: inputFixture })
while (!(await Bun.file(gate).exists())) await Bun.sleep(2)
try {
	await store.admit(handle, 'allocate', 'a'.repeat(64))
	process.stdout.write('admitted')
} catch (error) {
	if (!(error instanceof CustodyError)) throw error
	process.stdout.write(error.category)
} finally {
	db.sqlite.close()
}
