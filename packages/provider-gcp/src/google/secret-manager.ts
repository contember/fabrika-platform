// The two calls of Secret Manager an installation takes: one version of a secret, and a new one. The OpenTofu module makes
// the secret itself (`tofu/installation/credentials.tf`), so nothing here creates or deletes one.
//
// **Only a read by a version's number is current.** Google promises that one right after a write, and says that `latest`
// may lag for minutes, up to a few hours. So `latest` is no more than a version that exists, never proof that there is no
// newer one or none at all. The numbers start at 1 and grow with each version.
//
// A value is a credential: it is in no error, and the client logs nothing.
//
// UNVERIFIED: that the numbers grow by one, and that a disabled or destroyed version is refused with another status than
// the 404 of one that was never made.

import { z } from 'zod'
import { SECRET_NAME } from './forms'
import { googleClient, type GoogleClientOptions, GoogleError, isNotFound } from './rest'

/** What Google takes in one version. */
export const MAX_SECRET_BYTES = 64 * 1024

export interface SecretVersion {
	readonly number: number
	readonly text: string
}

export interface SecretManagerClient {
	/** A version by its number, or the one `latest` names at the moment. `null` when Google has none. */
	readVersion(secret: string, version: number | 'latest', signal?: AbortSignal): Promise<SecretVersion | null>
	/** Writes a new version and answers its number. */
	addVersion(secret: string, text: string, signal?: AbortSignal): Promise<number>
}

/** A version's number, the end of its resource name. */
const numberOf = (name: string): number => Number(name.slice(name.lastIndexOf('/') + 1))
const nameSchema = z.string().max(1024).regex(/\/versions\/[1-9][0-9]{0,8}$/)
const accessedSchema = z.object({ name: nameSchema, payload: z.object({ data: z.string().base64() }) })
const addedSchema = z.object({ name: nameSchema })

/** Secret Manager in `projectId`. */
export function secretManagerClient(options: GoogleClientOptions, projectId: string): SecretManagerClient {
	const google = googleClient(options)
	const pathOf = (secret: string): readonly string[] => {
		if (!SECRET_NAME.test(secret)) throw new Error("Secret Manager: the secret's name is not one this provider sends")
		return ['projects', projectId, 'secrets', secret]
	}
	return {
		async readVersion(secret, version, signal) {
			const operation = 'SecretManager.AccessVersion'
			const path = [...pathOf(secret), 'versions', String(version)]
			try {
				const request = { method: 'GET', service: 'secretManager', path, customMethod: 'access' } as const
				const { name, payload } = await google.call(operation, request, accessedSchema, signal)
				const number = numberOf(name)
				if (version !== 'latest' && number !== version) throw new GoogleError(operation, 'invalid_answer', 200, false, 'name')
				return { number, text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(payload.data, 'base64')) }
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
			return numberOf((await google.call('SecretManager.AddVersion', request, addedSchema, signal)).name)
		},
	}
}
