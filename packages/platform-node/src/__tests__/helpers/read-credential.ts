// Run by credential-proxy.test.ts in a process of its own, because Bun reads the proxy variables from the process's
// environment: reads one credential from the endpoint at the origin given, and prints who answered it. `plain` is a
// request without a credential and without an option of ours, which shows that the proxy variables are in force.

import { containerCredentials } from '@fabrika/aws-signing'
import { ARM_TOKEN_RESOURCE, managedIdentityTokens } from '../../azure-identity'

const [kind, origin = ''] = process.argv.slice(2)
const plain = await (await fetch(`${origin}/plain`)).text()
const credential = kind === 'aws'
	? (await containerCredentials('/v2/credentials/task', { origin }).current()).accessKeyId
	: await managedIdentityTokens({ resource: ARM_TOKEN_RESOURCE }).token()
console.log(JSON.stringify({ plain, credential }))
