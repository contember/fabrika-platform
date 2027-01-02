import { type ControlRepositories, type MailRuleInput, type MailRuleRow } from '../../db'
import { changingMailRules } from '../../mail-relay/rules'

/** A rule written the way production writes one. */
export async function writeMailRule(repositories: ControlRepositories, input: MailRuleInput, now: number): Promise<MailRuleRow> {
	const locks = repositories.registry.namespaceLocks()
	const row = await changingMailRules(locks, new AbortController().signal, (held) => repositories.mailRules.upsert(input, now, held()))
	if (row === null) throw new Error('the lease over the mail rules was lost')
	return row
}
