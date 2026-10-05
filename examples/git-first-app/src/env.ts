import { FABRIKA_APP_ORIGIN } from '@fabrika/auth-core'

export function readDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	const { NOTES_DATABASE_URL: value } = env
	if (!value) throw new Error('NOTES_DATABASE_URL is required')
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error('NOTES_DATABASE_URL must be a Postgres URL')
	}
	if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
		throw new Error('NOTES_DATABASE_URL must name a Postgres database')
	}
	return value
}

export function readServerEnv(env: NodeJS.ProcessEnv = process.env) {
	const { FABRIKA_IAM_ISSUER: issuer, NOTES_APP_ID: appId, PORT: rawPort } = env
	const origin = env[FABRIKA_APP_ORIGIN]
	if (!issuer || !appId?.trim()) throw new Error('FABRIKA_IAM_ISSUER and NOTES_APP_ID are required')
	if (!origin) throw new Error('FABRIKA_APP_ORIGIN is required')
	let publicUrl: URL
	try {
		publicUrl = new URL(origin)
	} catch {
		throw new Error('FABRIKA_APP_ORIGIN must be a canonical HTTPS origin (HTTP only on localhost)')
	}
	const loopbackHttp = publicUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)
	if (publicUrl.origin !== origin || (publicUrl.protocol !== 'https:' && !loopbackHttp)) {
		throw new Error('FABRIKA_APP_ORIGIN must be a canonical HTTPS origin (HTTP only on localhost)')
	}
	const port = Number(rawPort ?? '3000')
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535')
	return { databaseUrl: readDatabaseUrl(env), issuer, appId, port, publicOrigin: publicUrl.origin }
}
