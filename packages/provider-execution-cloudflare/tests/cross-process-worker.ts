import { Database } from 'bun:sqlite'
import { CloudflareCustody } from '../src/custody'
import { approvedConfiguration } from '../src/index'
import { attemptSchema, configSchema, parse } from '../src/schemas'
import { SqliteDatabase } from './harness'

const [filename, configurationJson, attemptJson] = Bun.argv.slice(2)
if (!filename || !configurationJson || !attemptJson) throw new Error('Missing cross-process fixture input')
const { config, configurationDigest } = await approvedConfiguration(parse(configSchema, JSON.parse(configurationJson)))
const database = new Database(filename)
database.exec('PRAGMA foreign_keys = ON')
database.exec('PRAGMA busy_timeout = 5000')
const custody = new CloudflareCustody(new SqliteDatabase(database), config.installationId, configurationDigest)
const attempt = parse(attemptSchema, JSON.parse(attemptJson))
const reference = await custody.prepare(attempt, JSON.stringify({ operatorPresetReference: config.operatorPresetReference }))
const owner = await custody.admit(reference, 'e'.repeat(64))
console.log(JSON.stringify({ admitted: owner !== null }))
database.close()
