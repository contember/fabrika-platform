// The module's text against what Control reads, without OpenTofu: its variables take the forms the provider holds the
// same names to. What a plan of it makes is `tofu.live.test.ts`'s.

import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { NAMESPACE_DATABASE_VERSION } from '../../google/cloud-sql'
import { ARTIFACT_REPOSITORY, CERTIFICATE_RESOURCE, CLUSTER, PROJECT_ID, REGION, SQL_INSTANCE } from '../../google/forms'

const VARIABLES = await Bun.file(resolve(import.meta.dir, '../../../tofu/installation/variables.tf')).text()

/** The text of one variable's block. */
function block(name: string): string {
	const text = VARIABLES.split(/^variable /m).find((part) => part.startsWith(`"${name}" {`))
	if (text === undefined) throw new Error(`the module has no variable ${name}`)
	return text
}

describe("the module's variables", () => {
	test.each([
		['project_id', PROJECT_ID],
		['region', REGION],
		['cluster', CLUSTER],
		['repository', ARTIFACT_REPOSITORY],
		['certificate_map', CERTIFICATE_RESOURCE],
		['database_instance', SQL_INSTANCE],
	])('%s takes the form Control holds it to', (name, form) => {
		expect(block(name)).toContain(`regex("${form.source}", var.${name})`)
	})
})

test("the platform's database runs the version the namespaces' do", async () => {
	const database = await Bun.file(resolve(import.meta.dir, '../../../tofu/installation/database.tf')).text()
	expect(database).toContain(`database_version = "${NAMESPACE_DATABASE_VERSION}"`)
})
