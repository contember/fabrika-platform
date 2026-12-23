import { describe, expect, test } from 'bun:test'
import { azureEnvironmentFiles, azureEnvironmentResources, azureImageReference, azureRevisionSuffix } from '../resources'

const DIGEST = `sha256:${'ab'.repeat(32)}`

describe('an environment names its own resources', () => {
	test('from its application id and environment alone', () => {
		expect(azureEnvironmentResources('notes', 'prod')).toEqual({
			containerApp: 'e5-notes-prod',
			job: 'j5-notes-prod',
			repository: 'fabrika/apps/notes/prod',
			identity: 'fabrika-app-5-notes-prod',
		})
	})

	test("its files' container and identity are its own in one namespace: the same application elsewhere finds neither", () => {
		const files = azureEnvironmentFiles({ id: 'shared', env: 'prod' }, 'notes', 'prod')
		expect(files.container).toMatch(/^e5-notes-prod-[0-9a-f]{16}$/)
		expect(files.identity).toMatch(/^fabrika-files-5-notes-prod-[0-9a-f]{16}$/)
		// Registered again in the same namespace it finds its files.
		expect(azureEnvironmentFiles({ id: 'shared', env: 'prod' }, 'notes', 'prod')).toEqual(files)
		for (const namespace of [{ id: 'other', env: 'prod' }, { id: 'shared', env: 'stage' }]) {
			const elsewhere = azureEnvironmentFiles(namespace, 'notes', 'prod')
			expect(elsewhere.container).not.toBe(files.container)
			expect(elsewhere.identity).not.toBe(files.identity)
		}
		// The longest names fit a container's 63 characters.
		expect(azureEnvironmentFiles({ id: 'a'.repeat(20), env: 'b'.repeat(7) }, 'a'.repeat(20), 'b'.repeat(7)).container).toHaveLength(49)
	})

	test('no two environments derive one name, whatever hyphens their parts hold', () => {
		const first = azureEnvironmentResources('a-b', 'c')
		const second = azureEnvironmentResources('a', 'b-c')
		expect(first.containerApp).toBe('e3-a-b-c')
		expect(second.containerApp).toBe('e1-a-b-c')
		expect(first.job).not.toBe(second.job)
		expect(first.identity).not.toBe(second.identity)
		expect(first.repository).not.toBe(second.repository)
	})

	test('a part the names cannot hold is refused', () => {
		const refused = ['', 'Notes', 'no_tes', 'no.tes', 'no/tes', '-notes', 'notes-', 'no--tes', 'a'.repeat(63)]
		for (const part of refused) {
			expect(() => azureEnvironmentResources(part, 'prod')).toThrow('not one this provider names resources by')
			expect(() => azureEnvironmentResources('notes', part)).toThrow('not one this provider names resources by')
		}
	})

	test("a pair is held to a container app's 32 characters, never shortened", () => {
		// `e` + `20` + `-` + 20 + `-` + 7 = 32
		const longest = azureEnvironmentResources('a'.repeat(20), 'b'.repeat(7))
		expect(longest.containerApp).toHaveLength(32)
		expect(longest.job).toHaveLength(32)
		expect(() => azureEnvironmentResources('a'.repeat(20), 'b'.repeat(8))).toThrow('too long for a container app name')
	})
})

describe("a run's revision suffix", () => {
	test('is derived from the run token alone', () => {
		const suffix = azureRevisionSuffix('019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07')
		expect(suffix).toBe('r019b0d2e7c4a7f3e9a615d2')
		expect(suffix).toHaveLength(24)
		expect(azureRevisionSuffix('019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07')).toBe(suffix)
	})

	test('refuses what is not a UUID', () => {
		for (const token of ['', 'run-1', '019B0D2E-7C4A-7F3E-9A61-5D2C8E4B1F07', '019b0d2e7c4a7f3e9a615d2c8e4b1f07']) {
			expect(() => azureRevisionSuffix(token)).toThrow('not a UUID')
		}
	})
})

describe('an image reference', () => {
	test('names a digest in the registry', () => {
		const { repository } = azureEnvironmentResources('notes', 'prod')
		expect(azureImageReference('fabrikaprod', repository, DIGEST)).toBe(`fabrikaprod.azurecr.io/fabrika/apps/notes/prod@${DIGEST}`)
	})

	test('refuses another registry form and a tag', () => {
		expect(() => azureImageReference('fabrika.azurecr.io', 'fabrika/apps/notes/prod', DIGEST)).toThrow('not a registry name')
		expect(() => azureImageReference('Fabrikaprod', 'fabrika/apps/notes/prod', DIGEST)).toThrow('not a registry name')
		expect(() => azureImageReference('fabrikaprod', 'fabrika/apps/notes@prod', DIGEST)).toThrow('not a repository name')
		expect(() => azureImageReference('fabrikaprod', 'fabrika/apps/notes/prod', 'latest')).toThrow('not a sha256 digest')
	})
})
