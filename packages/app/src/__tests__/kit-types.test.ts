// The type half of the staged kit (vocabulary → tables → kit → groups → contract). `kit-fixture/` is a small CRM in
// that form whose `matrix.ts` pins the API matrix; it compiles clean. Each file in `kit-mistakes/` is one mistake an
// agent makes, refused on the line after its `// mistake:` marker in at most two lines that name the fix.

import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileFixtures, expectMistakes } from './type-fixtures'

const EXPECTED: Readonly<Record<string, string>> = {
	'01-group-in-another-file/group.ts': "Types of property 'title' are incompatible.",
	'02-groups-with-different-callers.ts': 'every group of one RPC mount that names callers names the same ones, in the same order',
	'04-get-for-update-in-a-query.ts': 'getForUpdate locks the row, so it runs only in a mutation: declare the endpoint with r.mutation',
	'05-sql-without-declaration.ts': "ctx.sql needs a declaration: add sql: 'read' (or 'write' on a mutation) to this site",
	'06-unscoped-table-outside-tables.ts':
		`'invoices' does not exist in type 'UnscopedDeclaration<"orgs" | "companies" | "deals" | "deal_activities" | "countries", "read">'`,
	'07-unscoped-table-not-declared.ts': "deals is outside this site's scope: declare unscoped: { deals: 'read' } on it",
	'08-write-sql-on-a-query.ts': `Type '"write"' is not assignable to type '"read"'`,
	'09-remove-with-another-action.ts': "delete on deals needs the action 'crm.delete', and this endpoint holds 'deals.write'",
	'10-untyped-column-list.ts': 'the column list carries no row types: import columns from the generated src/db/schema.generated.ts',
	'11-declaration-only-in-a-type.ts': "Types of property 'sql' are incompatible",
	'12-container-the-vocabulary-does-not-name.ts': `Type '"org"' is not assignable to type '"company"'`,
	'13-unscoped-insert-without-its-scope.ts': "Property 'org_id' is missing in type '{ name: string; }'",
	'14-widened-capability.ts': `Property 'margin' does not exist on type 'Omit<DealsTable, "margin">'`,
	'15-reference-hidden-column.ts': `Property 'note' does not exist on type 'Omit<CountriesTable, "note">'`,
	'16-unknown-unscoped-table-beside-a-known-one.ts': 'invoices is not a table of src/db/tables.ts',
	'17-hidden-column.ts': `Property 'margin' does not exist on type 'Omit<DealsTable, "margin">'`,
	'18-missing-handle.ts': 'add .handle(…) to deals.get: every endpoint takes its handler beside it',
	'19-access-dimension-typo.ts': `Type '"deall"' is not assignable to type '"org" | "company" | "deal"'. Did you mean '"deal"'?`,
	'20-connect-widened-list.ts': "connect names its connectors as a literal list: connect: ['catalog']",
	'21-group-typed-to-admit-pending-endpoints.ts': 'add .handle(…) to group.* (its type admits an endpoint without a handler)',
	'22-job-update-outside-its-transaction.ts': 'a job writes inside ctx.transaction((tx) => …): use tx.db there',
	'23-job-unscoped-insert-outside-its-transaction.ts': 'a job writes inside ctx.transaction((tx) => …): use tx.db there',
	'24-sql-on-a-kit-without-tables.ts': 'ctx.sql runs on @fabrika/db: a kit without tables (defineApp(vocabulary)) declares no sql',
	'25-reserved-role-name.ts': 'admin is a role IAM defines itself for every application (reserved: admin): choose another name',
	// The typo is the only diagnostic: the mount does not ask for a `.handle(…)` the endpoint has.
	'26-handler-error-stays-in-the-handler.ts': "Property 'lable' does not exist on type 'UserPrincipal'. Did you mean 'label'?",
	'27-table-the-access-form-does-not-reach.ts': "deals is not under in: 'org' (it lies in company): declare access in: 'company' or on: 'deal'",
	'28-raw-row-for-a-camel-case-output.ts': `Property 'companyId' is missing in type 'Omit<DealsTable, "margin">'`,
	'29-members-without-the-list-action.ts': "listing the members of org needs the action 'crm.read'; get(principalId) checks one",
	'30-attachment-handler-returns-no-rows.ts': "is missing the following properties from type '{ title: string; stage: string; }[]': length",
	'31-job-links-without-issues.ts': "declare issues: '<link mount>' on this job to issue its share links",
	'34-unscoped-write-of-a-reference-table.ts':
		"countries is a reference table, which no site writes: its rows come from a migration, so declare unscoped: { countries: 'read' }",
	'39-unscoped-union-mode-of-a-reference-table.ts':
		"countries is a reference table, which no site writes: its rows come from a migration, so declare unscoped: { countries: 'read' }",
	'41-unscoped-get-of-a-reference-table.ts': 'countries is a reference table, which has no key: read it with list',
	'43-member-label-without-a-labels-directory.ts': "'member.label' is possibly 'null'.",
	'48-job-mail-without-mailer.ts': "declare mailer: 'installation' or 'own' on this job to send mail",
	'49-mail-in-an-endpoint.ts': 'an endpoint sends no mail: write an outbox row and kick a job that declares mailer',
	'50-mail-in-a-webhook.ts': 'an endpoint sends no mail: write an outbox row and kick a job that declares mailer',
	'52-app-capability-in-a-bound-webhook.ts': 'a webhook bound to a dimension acts on its bound value: use ctx.refs and ctx.db.on(ref)',
	'53-target-of-several-capabilities.ts': 'an endpoint of several capabilities binds each: ctx.db.on(ctx.capabilities.<name>), .in or .over',
	'54-kick-an-undeclared-job.ts': `Argument of type '"digest"' is not assignable to parameter of type '"close"'`,
	'55-kick-without-kicks.ts': "declare kicks: ['<cron job>'] on this site to kick a job after its commit",
	'56-kicks-on-a-query.ts': 'a query kicks no job: declare kicks on a mutation',
	'57-binds-on-a-query.ts': 'a query binds no webhook: declare binds on a mutation',
	'58-webhooks-without-binds.ts': "declare binds: '<webhook>' on this mutation to create and remove its bindings",
	'59-input-field-removed-by-capabilities.ts': "Property 'companyId' does not exist on type",
	'60-public-egress-on-a-mutation.ts': "egress: 'public' is a cron job's only: record a row and kick a job that declares it",
	'61-caller-without-declaration.ts': "declare caller in defineApp's options: { caller: { table, principal, missing } }",
	'62-caller-opt-out-without-declaration.ts': 'the kit declares no caller: defineApp(vocabulary, tables, { caller })',
	'63-notify-without-notifications.ts': 'the vocabulary declares no notifications: add notifications: true to defineVocabulary',
	'64-notify-in-a-query.ts': 'a query writes nothing, so it notifies no one: notify from a mutation',
	'65-relay-step-input-of-another-type.ts':
		"Argument of type 'string' is not assignable to parameter of type '{ token: string; method: string; path: string; }'",
	'66-relay-run-of-an-undeclared-step.ts': "Property 'record' does not exist on type",
	'67-data-in-a-relay-handler.ts': 'a relay handler runs outside any transaction: read and write the data in a step, ctx.run.<step>(input)',
	'68-relay-method-no-relay-serves.ts': `Type '"HEAD"' is not assignable to type '"GET" | "POST" | "PUT" | "PATCH" | "DELETE"'`,
	'69-relay-without-steps.ts': 'a relay reaches the data only through its steps: declare at least one',
	'70-relay-verify-without-issuers.ts': "declare the token's issuer on the relay: issuers: { <name>: { issuer: 'https://…', jwks: 'https://…' } }",
	'71-relay-verify-of-an-undeclared-issuer.ts': "Property 'edge' does not exist on type",
	'72-relay-verify-without-audience.ts': "Property 'audience' is missing in type '{}' but required in type 'RelayVerifyOptions'",
	'73-close-connections-without-realtime.ts': 'the vocabulary declares no live connections: add realtime: true to defineVocabulary',
	'74-close-connections-in-a-query.ts': "Property 'close' does not exist on type 'LiveAnswerContext<\"letter\">'",
	'75-live-without-realtime.ts': 'the vocabulary declares no live connections: add realtime: true to defineVocabulary',
	'76-live-on-a-mutation.ts': 'only a query answers a page that waits for changes: remove live',
	'77-live-reads-of-an-unknown-table.ts': `Type '"parcels"' is not assignable to type 'LiveRead<"letters">'`,
	'78-live-on-a-public-query.ts': 'nobody who calls a public procedure holds a live connection: remove live',
	'79-live-nodes-of-an-unknown-dimension.ts': `Argument of type '"parcel"' is not assignable to parameter of type '"letter"'`,
	'80-tool-of-a-group-without-agent.ts': "no agent calls this group: a tool needs callers: ['human', 'agent']",
	'81-destructive-on-a-query-tool.ts': "'destructive' does not exist in type 'McpQueryTool'",
	'82-untrusted-number.ts': "Argument of type 'ZodNumber' is not assignable to parameter of type",
	'83-member-changes-without-declaration.ts': 'declare memberChanges: true on this job to learn who loses access to the application',
	'84-member-change-marked-outside-its-transaction.ts': "Property 'done' does not exist on type 'PendingMemberChanges'",
}

/**
 * The compiler elaborates these through the declaration's own types, so each is held to its line and text only: an
 * optional field an annotation allows, an `unscoped` object typed apart from its call, whose whole type the compiler
 * prints, an input field the access form removed, where the compiler prints the input that is left, a handler's
 * return that does not fit the output, where the compiler prints the handler's type, and a schema `untrusted()` does not
 * take, where the compiler prints zod's.
 */
const ELABORATED = [
	'01-group-in-another-file/group.ts',
	'11-declaration-only-in-a-type.ts',
	'28-raw-row-for-a-camel-case-output.ts',
	'30-attachment-handler-returns-no-rows.ts',
	'39-unscoped-union-mode-of-a-reference-table.ts',
	'59-input-field-removed-by-capabilities.ts',
	'66-relay-run-of-an-undeclared-step.ts',
	'71-relay-verify-of-an-undeclared-issuer.ts',
	'82-untrusted-number.ts',
]

describe('the staged kit', () => {
	test('the kit fixture and its API matrix compile clean', () => {
		const diagnostics = [...compileFixtures(join(import.meta.dir, 'kit-fixture')).entries()].flatMap(([file, found]) =>
			found.map((diagnostic) => `${file}:${diagnostic.line + 1} ${diagnostic.text}`)
		)
		expect(diagnostics).toEqual([])
	}, 60_000)

	describe('the kit mistakes are type errors at their line', () => {
		expectMistakes(join(import.meta.dir, 'kit-mistakes'), EXPECTED, { plain: true, elaborated: ELABORATED })
	})
})
