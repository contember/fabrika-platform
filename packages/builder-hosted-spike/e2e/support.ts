import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { BUILDER_ORIGIN } from '../src/schema'

export const stateDirectory = resolve(import.meta.dir, '../../local-stack/.state')

export function stateCredential(file: string, name: string): string {
	const value = readFileSync(resolve(stateDirectory, file), 'utf8').split('\n').find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1)
	return z.string().min(1).parse(value)
}

export async function humanSession(): Promise<(url: string, init?: RequestInit) => Promise<Response>> {
	const cookies = new Map<string, Map<string, string>>()
	async function request(url: string, init: RequestInit = {}): Promise<Response> {
		const origin = new URL(url).origin
		const headers = new Headers(init.headers)
		const stored = cookies.get(origin)
		if (stored) headers.set('cookie', [...stored].map(([name, value]) => `${name}=${value}`).join('; '))
		const response = await fetch(url, { ...init, headers, redirect: 'manual' })
		for (const header of response.headers.getSetCookie()) {
			const pair = header.split(';')[0] ?? ''
			const separator = pair.indexOf('=')
			if (separator <= 0) continue
			const jar = cookies.get(origin) ?? new Map<string, string>()
			jar.set(pair.slice(0, separator), pair.slice(separator + 1))
			cookies.set(origin, jar)
		}
		return response
	}
	let url = `${BUILDER_ORIGIN}/`
	for (let redirects = 0; redirects < 12; redirects++) {
		const response = await request(url)
		const location = response.headers.get('location')
		if (!location) {
			if (response.status !== 200 || !cookies.get(BUILDER_ORIGIN)) throw new Error(`Human IAM sign-in failed (${response.status}).`)
			return request
		}
		url = new URL(location, url).href
	}
	throw new Error('Human IAM sign-in did not complete.')
}
