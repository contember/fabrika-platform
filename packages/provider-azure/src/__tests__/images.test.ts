// The platform's images on Azure: the registry runs that build them, and the certificates the services' carries. What
// that built image holds is CI's `platform-image:check` (`helpers/platform-image-check.ts`), which needs docker.

import { platformProxySessionOwner } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import { X509Certificate } from 'node:crypto'
import { resolve } from 'node:path'
import { rootCertificates } from 'node:tls'
import {
	AZURE_PROXY_DOCKERFILE,
	AZURE_PROXY_MANIFEST_FILE,
	AZURE_PROXY_TASK,
	AZURE_SERVICES_DOCKERFILE,
	AZURE_SERVICES_TASK,
	azurePlatformImageTag,
	azureProxyBuildRun,
	azureServicesBuildRun,
} from '../installation/images'
import { AZURE_DATABASE_CA_FILE } from '../installation/platform-database'

const ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const COMMIT = '3f92bb10c0123456789abcdef0123456789abcde'
const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'

const repoFile = async (path: string): Promise<string> => await Bun.file(resolve(ROOT, path)).text()

describe("the services' build run", () => {
	test("is the constant task over the uploaded source, its image named by the commit and the run's token", () => {
		expect(azureServicesBuildRun({ commitSha: COMMIT, buildToken: TOKEN, sourcePath: 'source/202612220000/abc.tar.gz' })).toEqual({
			kind: 'encodedTask',
			sourcePath: 'source/202612220000/abc.tar.gz',
			timeoutSeconds: 1800,
			cpu: 2,
			taskYaml: AZURE_SERVICES_TASK,
			values: [{ name: 'image', value: `fabrika/platform/services:${COMMIT}-${TOKEN}`, secret: false }],
		})
	})

	test("builds the release's own recipe with BuildKit, each step within the run's limit, and pushes the one image", () => {
		expect(Bun.YAML.parse(AZURE_SERVICES_TASK)).toEqual({
			version: 'v1.1.0',
			stepTimeout: 1800,
			steps: [
				{
					build: '--file packages/provider-azure/platform.Dockerfile --tag $Registry/{{.Values.image}} .',
					env: ['DOCKER_BUILDKIT=1'],
				},
				{ push: ['$Registry/{{.Values.image}}'] },
			],
		})
	})

	test('refuses a commit or a token of another form', () => {
		for (const commit of [COMMIT.slice(0, 12), COMMIT.toUpperCase(), `${COMMIT}'`, 'main']) {
			expect(() => azurePlatformImageTag(commit, TOKEN)).toThrow('not a full commit id')
		}
		expect(() => azurePlatformImageTag(COMMIT, 'run-1')).toThrow('not a UUID')
	})
})

describe("the proxy's build run", () => {
	const input = { commitSha: COMMIT, buildToken: TOKEN, sourcePath: 'source/202612220000/abc.tar.gz', issuerHost: 'iam.example.com' }

	test("is the constant task over the uploaded source, in the proxy's repository, with IAM's host", () => {
		expect(azureProxyBuildRun(input)).toEqual({
			kind: 'encodedTask',
			sourcePath: 'source/202612220000/abc.tar.gz',
			timeoutSeconds: 1800,
			cpu: 2,
			taskYaml: AZURE_PROXY_TASK,
			values: [
				{ name: 'image', value: `fabrika/platform/proxy:${COMMIT}-${TOKEN}`, secret: false },
				{ name: 'issuerHost', value: 'iam.example.com', secret: false },
			],
		})
	})

	test("builds the proxy's own recipe, with the session's owner as the proxy's variable has it", () => {
		const owner = JSON.stringify(platformProxySessionOwner({
			scheme: 'https',
			hosts: { iam: 'iam.example.com', control: 'control.example.com', operations: 'operations.example.com' },
			iamUpstream: 'iam:3000',
		}))
		expect(Bun.YAML.parse(AZURE_PROXY_TASK.replace('{{.Values.issuerHost}}', 'iam.example.com'))).toEqual({
			version: 'v1.1.0',
			stepTimeout: 1800,
			steps: [
				{
					build:
						'--platform linux/amd64 --build-arg FABRIKA_PROXY_SESSION_OWNER_JSON --file packages/proxy/Dockerfile --tag $Registry/{{.Values.image}} .',
					env: ['DOCKER_BUILDKIT=1', `FABRIKA_PROXY_SESSION_OWNER_JSON=${owner}`],
				},
				{ push: ['$Registry/{{.Values.image}}'] },
			],
		})
	})

	test('names the build argument and the manifest the recipe reads', async () => {
		const recipe = await repoFile(AZURE_PROXY_DOCKERFILE)
		expect(recipe).toContain('\nARG FABRIKA_PROXY_SESSION_OWNER_JSON=null\n')
		expect(recipe).toContain(` ./${AZURE_PROXY_MANIFEST_FILE} `)
	})

	test("refuses a host that is another form, so nothing leaves the task's quotes", () => {
		for (
			const issuerHost of [
				'',
				'localhost',
				'example.com',
				'IAM.example.com',
				'iam.example.com:443',
				'iam.example.com.',
				'https://iam.example.com',
				"iam.example.com'",
				'iam.example.com\n',
				'10.0.0.1',
			]
		) {
			expect(() => azureProxyBuildRun({ ...input, issuerHost })).toThrow('public host')
		}
	})
})

describe("the services' recipe", () => {
	test("differs from AWS's by the database's certificates alone, its context not at all", async () => {
		const steps = async (path: string): Promise<string[]> => (await repoFile(path)).split('\n').filter((line) => line !== '' && !line.startsWith('#'))
		const azure = await steps(AZURE_SERVICES_DOCKERFILE)
		const certificates = ['RUN mkdir -p /etc/fabrika', `COPY --chmod=0444 packages/provider-azure/database-ca.pem ${AZURE_DATABASE_CA_FILE}`]
		expect(azure.filter((line) => certificates.includes(line))).toEqual(certificates)
		expect(azure.filter((line) => !certificates.includes(line))).toEqual(await steps('packages/provider-aws/platform.Dockerfile'))
		expect(await steps(`${AZURE_SERVICES_DOCKERFILE}.dockerignore`)).toEqual(await steps('packages/provider-aws/platform.Dockerfile.dockerignore'))
	})

	test("carries exactly the two roots Microsoft names for Azure's PostgreSQL servers", async () => {
		// The SHA-1 thumbprints are the ones Microsoft publishes ("Azure Certificate Authority details"); the SHA-256 ones
		// identify the certificates.
		const pem = await repoFile('packages/provider-azure/database-ca.pem')
		const blocks = pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []
		const certificates = blocks.map((block) => new X509Certificate(block))
		expect(certificates.map((certificate) => [certificate.fingerprint.replaceAll(':', ''), certificate.fingerprint256.replaceAll(':', '')])).toEqual([
			// DigiCert Global Root G2, valid until 2038-01-15.
			['DF3C24F9BFD666761B268073FE06D1CC8D4F82A4', 'CB3CCBB76031E5E0138F8DD39A23F9DE47FFC35E43C1144CEA27D46A5AB1CB5F'],
			// Microsoft RSA Root Certificate Authority 2017, valid until 2042-07-18.
			['73A5E64A3BFF8316FF0EDCCC618A906E4EAE4D74', 'C741F70F4B2A8D88BF2E71C14122EF53EF10EBA0CFA5E64CFA20F418853073E0'],
		])
		// Both are among the roots Bun itself trusts: a second source for the same bytes.
		const trusted = new Set(rootCertificates.map((root) => new X509Certificate(root).fingerprint256))
		for (const certificate of certificates) expect(trusted.has(certificate.fingerprint256)).toBe(true)
	})
})
