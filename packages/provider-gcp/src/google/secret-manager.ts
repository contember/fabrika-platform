// The two calls of Secret Manager an installation takes: the newest version of a secret, and a new one. The OpenTofu module
// makes the secret itself (`tofu/installation/credentials.tf`), so nothing here creates or deletes one.
//
// A value is a credential: it is in no error, and the client logs nothing.
//
// UNVERIFIED: that `latest` stays the newest version when that one is disabled or destroyed, which Google refuses to read,
// and never falls back to an older one. The first refuses a run; the second would show it older credentials.

import { z } from 'zod'
import { SECRET_NAME } from './forms'
import { googleClient, type GoogleClientOptions, GoogleError, isNotFound } from './rest'

/** What Google takes in one version. */
export const MAX_SECRET_BYTES = 64 * 1024

export interface SecretManagerClient {
	/** The newest version's text, or `null` when the secret has none. */
	readLatest(secret: string, signal?: AbortSignal): Promise<string | null>
	addVersion(secret: string, text: string, signal?: AbortSignal): Promise<void>
}

const versionSchema = z.object({ payload: z.object({ data: z.string().base64() }) })

/** Secret Manager in `projectId`. */
export function secretManagerClient(options: GoogleClientOptions, projectId: string): SecretManagerClient {
	const google = googleClient(options)
	const pathOf = (secret: string): readonly string[] => {
		if (!SECRET_NAME.test(secret)) throw new Error("Secret Manager: the secret's name is not one this provider sends")
		return ['projects', projectId, 'secrets', secret]
	}
	return {
		async readLatest(secret, signal) {
			const operation = 'SecretManager.AccessVersion'
			const path = [...pathOf(secret), 'versions', 'latest']
			try {
				const request = { method: 'GET', service: 'secretManager', path, customMethod: 'access' } as const
				const { payload } = await google.call(operation, request, versionSchema, signal)
				return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(payload.data, 'base64'))
			} catch (error) {
				if (isNotFound(error)) return null
				if (error instanceof TypeError) throw new GoogleError(operation, 'invalid_answer', 200, false, 'payload')
				throw error
			}
		},

		async addVersion(secret, text, signal) {
			const data = Buffer.from(text, 'utf8')
			if (data.byteLength === 0 || data.byteLength > MAX_SECRET_BYTES) throw new Error('Secret Manager: the value is empty or over 64 KiB')
			const body = { payload: { data: data.toString('base64') } }
			const request = { method: 'POST', service: 'secretManager', path: pathOf(secret), customMethod: 'addVersion', body } as const
			await google.call('SecretManager.AddVersion', request, z.object({}), signal)
		},
	}
}
