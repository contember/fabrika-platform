import { PublicJwksReader, TokenVerifier } from '@fabrika/auth'
import { SQL } from 'bun'
import { createHandler } from './app'
import { readServerEnv } from './env'
import { Notes } from './notes'

const env = readServerEnv()
const keys = new PublicJwksReader({ origin: env.issuer })
const sql = new SQL(env.databaseUrl)
const verifier = new TokenVerifier(keys, keys.issuer, env.appId)
const server = Bun.serve({
	hostname: '0.0.0.0',
	port: env.port,
	maxRequestBodySize: 65_536,
	fetch: createHandler(new Notes(sql), verifier, env.publicOrigin),
})
console.info(`Notes listening on ${server.port}`)

const shutdown = async () => {
	await server.stop(false)
	await sql.close()
}
process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
