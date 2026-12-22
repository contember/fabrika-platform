// The one name form: a DNS label with a letter first, which no character of a path, a query or an escape enters.

import { describe, expect, test } from 'bun:test'
import { isKubernetesName } from '..'

describe('a Kubernetes name', () => {
	test('is a DNS label with a letter first, at most 63 characters', () => {
		for (const name of ['a', 'ns-acme-prod', 'e5-notes-production', 'a--b', `a${'b'.repeat(62)}`]) expect(isKubernetesName(name)).toBe(true)
		for (const name of ['', '1ns', '-ns', 'ns-', 'Ns', 'n_s', `a${'b'.repeat(63)}`]) expect(isKubernetesName(name)).toBe(false)
	})

	test('never leaves its path segment', () => {
		for (const name of ['a/b', 'a.b', 'a?b', 'a#b', 'a%2fb', '..', 'a b', 'a\nb']) expect(isKubernetesName(name)).toBe(false)
	})
})
