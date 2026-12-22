import { describe, expect, test } from 'bun:test'
import { AZURE_BUILD_TASK, AZURE_BUILD_TASK_WITH_SECRET, type AzureBuildInput, azureBuildRun, azureImageTag, MAX_DOCKERFILE_BYTES } from '../build'

const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const DOCKERFILE = 'FROM oven/bun:1.4.4@sha256:abc\nRUN echo \'{{.Values.image}}\' "$HOME"\n'
const BEARER = 'source-map-bearer_0123456789.~'

const input = (over: Partial<AzureBuildInput> = {}): AzureBuildInput => ({
	buildToken: TOKEN,
	sourcePath: 'source/201912010000/abc.tar.gz',
	dockerfile: DOCKERFILE,
	repository: 'fabrika/apps/notes/prod',
	sourceMapKey: null,
	...over,
})

const refusal = (over: Partial<AzureBuildInput>): string => {
	try {
		azureBuildRun(input(over))
	} catch (error) {
		return error instanceof Error ? error.message : 'not an error'
	}
	return 'scheduled'
}

describe('the build run', () => {
	test('is the constant task with the image and the Dockerfile as values', () => {
		expect(azureBuildRun(input())).toEqual({
			kind: 'encodedTask',
			sourcePath: 'source/201912010000/abc.tar.gz',
			timeoutSeconds: 3600,
			cpu: 2,
			taskYaml: AZURE_BUILD_TASK,
			values: [
				{ name: 'dockerfile', value: Buffer.from(DOCKERFILE).toString('base64'), secret: false },
				{ name: 'image', value: `fabrika/apps/notes/prod:run-${TOKEN}`, secret: false },
			],
		})
	})

	test('hands the source-map bearer to the build as a secret value, never in the task or the image name', () => {
		const run = azureBuildRun(input({ sourceMapKey: BEARER }))
		expect(run.taskYaml).toBe(AZURE_BUILD_TASK_WITH_SECRET)
		expect(run.taskYaml).not.toContain(BEARER)
		expect(run.values.filter((value) => value.value.includes(BEARER))).toEqual([{ name: 'sourceMapKey', value: BEARER, secret: true }])
	})

	test('nothing a run carries can leave the quotes the task holds it in', () => {
		const run = azureBuildRun(input({ sourceMapKey: BEARER }))
		for (const { value } of run.values) expect(value).toMatch(/^[A-Za-z0-9._~:/+=-]+$/)
		// The Dockerfile's own text, template braces and quotes included, travels encoded.
		expect(run.taskYaml).not.toContain('oven/bun')
	})

	test('refuses what it cannot build with, naming the argument only', () => {
		expect(refusal({ repository: 'Fabrika/Apps' })).toContain('the repository')
		expect(refusal({ repository: "fabrika/apps'" })).toContain('the repository')
		expect(refusal({ dockerfile: '' })).toContain('the Dockerfile')
		expect(refusal({ dockerfile: 'x'.repeat(MAX_DOCKERFILE_BYTES + 1) })).toContain('the Dockerfile')
		expect(refusal({ buildToken: 'run-1' })).toBe('Azure build: the build token is not a UUID')
		const keys = ['short', "bearer'with-a-quote-0123", 'bearer with spaces 0123456', 'bearer{{.Values.image}}0123', 'bearer\nline-0123456789']
		for (const key of keys) {
			const message = refusal({ sourceMapKey: key })
			expect(message).toBe('Azure build: the source-map key is not one this provider builds with')
		}
	})
})

describe('the task', () => {
	test('builds with BuildKit from the written Dockerfile and pushes the one image', () => {
		expect(AZURE_BUILD_TASK).toBe(
			[
				'version: v1.1.0',
				'stepTimeout: 3600',
				'steps:',
				'  - cmd: bash -c \'rm -rf -- fabrika.generated.Dockerfile fabrika.generated.Dockerfile.dockerignore && printf "%s\\n" "fabrika.generated.Dockerfile" "fabrika.generated.Dockerfile.dockerignore" > fabrika.generated.Dockerfile.dockerignore && printf "%s" "$FABRIKA_DOCKERFILE" | base64 -d > fabrika.generated.Dockerfile\'',
				'    env:',
				"      - 'FABRIKA_DOCKERFILE={{.Values.dockerfile}}'",
				'  - build: --file fabrika.generated.Dockerfile --tag $Registry/{{.Values.image}} .',
				'    env:',
				'      - DOCKER_BUILDKIT=1',
				'  - push:',
				"      - '$Registry/{{.Values.image}}'",
				'',
			].join('\n'),
		)
	})

	test('with the bearer, names it as a BuildKit secret read from the step environment', () => {
		expect(AZURE_BUILD_TASK_WITH_SECRET).toContain(
			'  - build: --secret id=fabrika-source-map-upload-key,env=FABRIKA_SOURCE_MAP_UPLOAD_KEY --file fabrika.generated.Dockerfile',
		)
		expect(AZURE_BUILD_TASK_WITH_SECRET).toContain("      - 'FABRIKA_SOURCE_MAP_UPLOAD_KEY={{.Values.sourceMapKey}}'")
		expect(AZURE_BUILD_TASK).not.toContain('secret')
	})

	test("a run's tag is its build token", () => {
		expect(azureImageTag(TOKEN)).toBe(`run-${TOKEN}`)
	})
})
