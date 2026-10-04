import { expect, test } from 'bun:test'
import { canonicalJson, type CursorPayload, digest, signCursor, verifyCursor } from '../cursor.js'
import { cursorKey, id } from './sql-harness.js'

test('signed cursors bind query authority, parent paths and typed positions', async () => {
	const key = await cursorKey()
	const binding = await digest({ actor: 'alice', fields: [id(11)] })
	const payload: CursorPayload = { version: 1, binding, parents: [id(10)], ancestorSelectors: [null], position: [null, '12.30', id(90)] }
	const token = await signCursor({ ...payload, version: 1 }, key)
	expect(await verifyCursor(token, binding, key)).toEqual(payload)
	await expect(verifyCursor(token, await digest({ actor: 'bob' }), key)).rejects.toMatchObject({ code: 'invalid_input' })
	await expect(verifyCursor(`${token.slice(0, -2)}AA`, binding, key)).rejects.toMatchObject({ code: 'invalid_input' })
})

test('canonical digests retain prototype-like JSON keys and ignore object key order', async () => {
	const raw: unknown = JSON.parse('{"__proto__":{"x":1},"constructor":null}')
	expect(await digest(raw)).toBe(await digest({ constructor: null, ['__proto__']: { x: 1 } }))
	expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
})
