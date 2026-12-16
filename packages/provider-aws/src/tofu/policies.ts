// The OpenTofu bootstrap module's IAM policy documents, `tofu/bootstrap/policies/*.json.tftpl`, are rendered from the
// CloudFormation renderers (`awsCeilingsStack`, `awsDeployerStack`), so the two paths hold the same ceilings by
// construction. `bun run tofu:policies` rewrites them; `policies.test.ts` fails while a committed one is stale, and the
// module's parity test (`tofu.live.test.ts`) checks what OpenTofu makes of them.

import type { JsonValue } from '@fabrika/provider-contract'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { awsCeilingsStack } from '../installation/ceilings'
import { awsDeployerStack } from '../installation/deployer'

/** Where the module reads its documents with `templatefile`. */
export const BOOTSTRAP_POLICY_DIR = resolve(import.meta.dir, '../../tofu/bootstrap/policies')

/** The values the documents depend on, as the module's variables name them. */
export interface BootstrapPolicyInput {
	readonly account_id: string
	readonly region: string
	readonly repository_owner_id: string
	readonly repository_id: string
	readonly environment: string
}

type PolicyName = 'platform-boundary' | 'apps-boundary' | 'trail-bucket-policy' | 'audit-bucket-policy' | 'deployer-trust'

/** A value inside a rendered template, reached by its keys and indexes; a renderer change that moves it fails here. */
export function at(value: JsonValue, path: readonly (string | number)[]): JsonValue {
	let current = value
	for (const key of path) {
		const next = typeof key === 'number'
			? (Array.isArray(current) ? current[key] : undefined)
			: (typeof current === 'object' && current !== null && !Array.isArray(current) && Object.hasOwn(current, key) ? current[key] : undefined)
		if (next === undefined) throw new Error(`tofu: the rendered template has no ${path.join('.')}`)
		current = next
	}
	return current
}

/** Every policy document the bootstrap module applies, as the CloudFormation path renders it for `input`. */
export function awsBootstrapPolicies(input: BootstrapPolicyInput): Readonly<Record<PolicyName, JsonValue>> {
	const accountId = input.account_id
	const ceilings = awsCeilingsStack({ accountId, region: input.region, auditBucketDays: 1, cloudTrail: true }).template
	const deployer = awsDeployerStack({
		accountId,
		repository: 'operator/sidecar',
		repositoryOwnerId: input.repository_owner_id,
		repositoryId: input.repository_id,
		environment: input.environment,
	}).template
	const document = (resource: string): JsonValue => at(ceilings, ['Resources', resource, 'Properties', 'PolicyDocument'])
	return {
		'platform-boundary': document('PlatformBoundary'),
		'apps-boundary': document('AppsBoundary'),
		'trail-bucket-policy': document('TrailBucketPolicy'),
		'audit-bucket-policy': document('AuditBucketPolicy'),
		'deployer-trust': at(deployer, ['Resources', 'DeployerRole', 'Properties', 'AssumeRolePolicyDocument']),
	}
}

// Two inputs that differ in every value and share no substring: a template is made from the first and proven on the
// second, so a value that also occurs as a literal, or one a renderer transforms, cannot pass as a placeholder.
const SENTINEL: BootstrapPolicyInput = {
	account_id: '210987654321',
	region: 'zz-sentinel-1',
	repository_owner_id: '7000000001',
	repository_id: '7000000002',
	environment: 'sentinel-environment',
}
const WITNESS: BootstrapPolicyInput = {
	account_id: '345678901234',
	region: 'yy-witness-2',
	repository_owner_id: '8000000003',
	repository_id: '8000000004',
	environment: 'witness-env',
}
const VARIABLES = Object.keys(SENTINEL).filter((name): name is keyof BootstrapPolicyInput => Object.hasOwn(SENTINEL, name))

/** `templatefile`'s own syntax in a literal is escaped; each sentinel value becomes its variable. */
function toTemplate(rendered: string): string {
	let template = rendered.replaceAll('${', '$${').replaceAll('%{', '%%{')
	for (const name of VARIABLES) template = template.replaceAll(SENTINEL[name], `\${${name}}`)
	return template
}

/** What `templatefile` makes of a template for `input`, for the check below; the module's live test runs OpenTofu itself. */
function renderTemplate(template: string, input: BootstrapPolicyInput): string {
	return template.replace(/\$\$\{|%%\{|\$\{([a-z_]+)\}/g, (match, name: string | undefined) => {
		if (match === '$${') return '${'
		if (match === '%%{') return '%{'
		const variable = VARIABLES.find((candidate) => candidate === name)
		if (variable === undefined) throw new Error(`tofu: a template names an unknown variable ${match}`)
		return input[variable]
	})
}

/** Each committed file's name and content. */
export function bootstrapPolicyTemplates(): Readonly<Record<string, string>> {
	const sentinel = awsBootstrapPolicies(SENTINEL)
	const witness = awsBootstrapPolicies(WITNESS)
	const files: Record<string, string> = {}
	for (const name of Object.keys(sentinel).filter((key): key is PolicyName => Object.hasOwn(sentinel, key))) {
		const template = toTemplate(`${JSON.stringify(sentinel[name], null, 2)}\n`)
		if (!isDeepStrictEqual(JSON.parse(renderTemplate(template, WITNESS)), witness[name])) {
			throw new Error(`tofu: ${name}'s template does not render the witness input as the renderer does`)
		}
		files[`${name}.json.tftpl`] = template
	}
	return files
}

/** Writes the templates, or with `check` names each file that differs from what the renderers make. */
async function sync(check: boolean): Promise<string[]> {
	const expected = bootstrapPolicyTemplates()
	if (!check) await mkdir(BOOTSTRAP_POLICY_DIR, { recursive: true })
	const present = (await readdir(BOOTSTRAP_POLICY_DIR)).filter((name) => name.endsWith('.json.tftpl'))
	const stale: string[] = []
	for (const name of present) {
		if (Object.hasOwn(expected, name)) continue
		stale.push(name)
		if (!check) await rm(resolve(BOOTSTRAP_POLICY_DIR, name))
	}
	for (const [name, content] of Object.entries(expected)) {
		const path = resolve(BOOTSTRAP_POLICY_DIR, name)
		const current = present.includes(name) ? await readFile(path, 'utf8') : null
		if (current === content) continue
		stale.push(name)
		if (!check) await writeFile(path, content)
	}
	return stale
}

export async function staleBootstrapPolicies(): Promise<string[]> {
	return await sync(true)
}

if (import.meta.main) {
	const check = process.argv.includes('--check')
	const stale = await sync(check)
	if (check && stale.length > 0) {
		console.error(`tofu: stale policy templates (run bun run tofu:policies): ${stale.join(', ')}`)
		process.exit(1)
	}
	console.info(stale.length === 0 ? 'tofu: the policy templates are current' : `tofu: wrote ${stale.join(', ')}`)
}
