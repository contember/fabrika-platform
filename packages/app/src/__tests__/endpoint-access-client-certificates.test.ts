// An application that declares a client certificate (`clientCertificates`, ADR-0093) under the endpoint access kit. Boot
// refuses to start without the variables a certificate names, so the kit fills them with a placeholder PEM, as it fills a
// challenge's secret: no case presents the certificate, and a handler that calls the partner answers 500 there, as any
// handler that calls out does (the partner here never resolves, so the case shows the answer, not where the call stops).
// Skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset.

import { defineApp } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { endpointAccessKit } from '@fabrika/app/testing/isolation'
import { scoped } from '@fabrika/db'
import { testDatabase } from '@fabrika/db/testing'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { tables } from './kit-fixture/src/db/tables'
import { vocabulary } from './kit-fixture/src/vocabulary'
import { migration } from './orm-fixture/migration'

const migrations = mkdtempSync(join(tmpdir(), 'fabrika-endpoint-access-certificates-'))
writeFileSync(join(migrations, '20261207120000_init.sql'), migration)
const postgres = await testDatabase({ migrations, label: 'endpoint-access-client-certificates.test.ts' })

afterAll(async () => {
	await postgres?.close()
	rmSync(migrations, { recursive: true, force: true })
})

// `.invalid` never resolves (RFC 6761): a request the placeholder would go with reaches no one.
const PARTNER = 'https://partner.invalid'

const app = defineApp(vocabulary, tables)
const Deal = z.strictObject({ id: z.string() })
const Done = z.strictObject({ ok: z.boolean() })

const deals = app.group({ callers: ['human'] }, (r) => ({
	/** Records the call in the request's transaction, as the outbox rule asks; a job presents the certificate. */
	sync: r.mutation({
		input: Deal,
		output: Done,
		access: { action: 'deals.write', on: 'deal', from: 'id' },
		egress: [PARTNER],
		clientCertificates: { [PARTNER]: { cert: 'PARTNER_TLS_CERT', key: 'PARTNER_TLS_KEY', passphrase: 'PARTNER_TLS_PASSPHRASE', ca: 'PARTNER_TLS_CA' } },
	}).handle(async ({ ctx }) => {
		await ctx.db.target.deal_activities.insert({ body: 'sync with the partner' })
		return { ok: true }
	}),
	/** Calls the partner from the handler. */
	syncNow: r.mutation({
		input: Deal,
		output: Done,
		access: { action: 'deals.write', on: 'deal', from: 'id' },
		egress: [PARTNER],
		clientCertificates: { [PARTNER]: { cert: 'PARTNER_TLS_CERT', key: 'PARTNER_TLS_KEY' } },
	}).handle(async ({ ctx }) => {
		await fetch(`${PARTNER}/deals`, { method: 'POST', signal: ctx.signal })
		return { ok: true }
	}),
}))
const contract = app.contract((c) => ({ api: c.rpc('/api', { deals }), health: c.health('/healthz') }))

if (postgres !== null) {
	describe('the endpoint access kit of an application that declares a client certificate', () => {
		const kit = endpointAccessKit(serve(contract, { database: scoped(tables) }), tables, postgres)

		test('boots it, and its endpoints answer their cases', async () => {
			expect(await kit.own('api.deals.sync', { id: 'x' })).toEqual({ status: 200 })
			expect(await kit.denied('api.deals.sync', { id: 'x' })).toEqual({ status: 404 })
		})

		test('a handler that calls the partner answers 500 under the kit', async () => {
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				expect(await kit.own('api.deals.syncNow', { id: 'x' })).toEqual({ status: 500 })
			} finally {
				log.mockRestore()
			}
		})
	})
}
