# references/dev.md — previewing the application with `fabrika app dev`

`bunx fabrika app dev` serves the application on `http://127.0.0.1:3000/` through its test kit: the proxy decision,
the stand-in IAM, a throwaway schema of `FABRIKA_TEST_POSTGRES_URL` (on Cloudflare over SQLite an in-memory SQLite
database, without a URL), and each SPA from its build (run
`bun run build:web` first). Use it to look at the screens, never in place of a test.

## The seed

`dev/seed.ts` runs once, before the first request. It receives the kit, the API the tests use, writes through the
endpoints, and answers whom and what the picker offers. `--seed=<module>` names another file.

```ts dev/seed.ts
import { createClient } from '@fabrika/app/client'
import type { DevSeed } from '@fabrika/app/testing'
import { contract } from '../fabrika.contract'

const seed: DevSeed<typeof contract> = async (dev) => {
	const acme = dev.scope('org', 'acme')
	const ada = dev.testCaller([{ role: 'owner', scope: acme }], {
		label: 'Ada Lovelace',
		email: 'ada@acme.example',
	})
	const ben = dev.testCaller([{ role: 'member', scope: acme }], {
		label: 'Ben Okafor',
		email: 'ben@acme.example',
	})
	const api = createClient(contract, 'api', { fetch: dev.browser(ada) })
	await api.projects.create({ orgId: acme.value, name: 'Website relaunch' })
	await api.members.invite({
		orgId: acme.value,
		email: 'cleo@acme.example',
		role: 'member',
	})
	return {
		personas: [
			{ name: 'Ada', description: 'Owns Acme: invites and assigns', caller: ada },
			{ name: 'Ben', description: 'A member who works the tasks', caller: ben },
		],
		scopes: { org: [{ value: acme.value, label: 'Acme' }] },
	}
}

export default seed
```

- A persona is a person the seed made with `dev.testCaller` (a session, never `via: 'key'`), with a unique `name` and
  a one-line `description`. The picker shows its roles, the scope values it holds them in, and `external`.
- `links` lists pages a link holder opens: `{ title, description, url }`, where `url` is what the application's own
  endpoint answered from `ctx.links.issue` (`/s/#<key>`). Never build a link URL by hand.
- `scopes` names the values the seed made, by dimension, with the label a person knows them by; the picker offers
  them for a membership role.
- Check every call the seed makes: an endpoint that refuses answers a status, and the seed goes on without its data.
  Throw when one does: a seed that throws stops `app dev` and prints its error with the stack.
- `dev.runJob('<job>')` runs a cron job from the seed, before the schedules start (`Cron jobs` below). A job's `ctx.links` works:
  the stand-in IAM takes the job's own key. What a request's 5xx or a job attempt threw is printed with its stack, here
  only, after the log line that names its code and reason: your handler's own error, or a framework refusal with its
  own message (a refused `ctx.sql` names its line).

## Cron jobs

Once the seed is done, every `c.cron` job runs in the minute its schedule names, in UTC, as `dev.runJob` runs it: under
its lease, with its own key and the same `ctx`. `ctx.kick` starts its job at once, as deployed.

```sh
fabrika app dev                    # every cron job on its schedule
fabrika app dev --cron=mail_sync   # that job only; repeat it for more
fabrika app dev --no-cron          # none: only the seed and a kick start a job
```

- One run of a job at a time: a minute that comes while the last run is still going is skipped. At most two jobs run at
  once; another one due waits for a place until its minute ends.
- A minute the machine slept through does not come back.
- Each run prints one line, `cron mail_sync ok 1.2 s`; a job of every minute stops printing its successes after three in
  a row. A run that fails prints its stack too, and the server goes on.
- `Ctrl-C` waits up to five seconds for the runs its schedules started, then cancels them (`ctx.signal`). The command
  ends within six seconds, whatever still runs. A run a kick started is not waited for.
- A job calls the outside services its variables name whenever its minute comes: put stand-in values in `dev/dev.env`,
  which win over real ones in your shell.
- The framework's own file jobs do not run: `app dev` has no scanner, so a file of a `scan: true` kind stays
  quarantined.

## Outside the application

- `dev/dev.env` holds the application's variables for `app dev`, one `NAME=value` per line (`#` comments, quotes
  optional). They win over the shell's; a `FABRIKA_*` name is refused. Commit it: it holds stand-in values, never a
  real secret.
- A public procedure's ALTCHA challenge works in `app dev` as deployed, only cheaper: set the challenge's `secret`
  variable in `dev/dev.env` to any value of at least 32 characters, as deployed, and the page's widget solves the challenge `app dev` issues in moments,
  whatever the contract's `cost`. A solved challenge passes once, as deployed; the widget fetches a new one.
- A Turnstile challenge passes in `app dev`: the stand-in answers Turnstile's siteverify for any token. Set its
  `secret` variable to any value, and send a fresh `challengeToken` with each submission, as a test does: a token is
  single use. For the widget on a page, set the `siteKey` variable to Turnstile's always-passing test key
  `1x00000000000000000000AA`. Its token is the same every time, and `app dev` admits that one token again at each
  submission; a deployed application records it like any other, so there it passes once.
- A job's e-mail goes to the kit's mail stand-in (`dev.mail`, as `kit.mail` in a test): nothing is delivered, and no
  mail variable is needed. The mail view lists each message, newest first, beside IAM's invitations: the recipient,
  the subject, the key the job passed, the time and the transport's answer. It opens to every field, the text, and the
  HTML in a sandboxed frame that runs no script and loads nothing. `dev.mail.refuse('provider_rejected')` in the seed
  previews a refused one; `dev.mail.heal()` ends it.
- An invitation's row shows the subject IAM would send, its role, scope value and the e-mail's language, and opens to
  the e-mail as IAM writes it: in the invitation's `locale`, else the language the person kept from an invitation they
  accepted, else the application's `locale`, from the application's `mail` template of that language or IAM's own
  wording. To preview what an invitee in another language receives, have the seed call an endpoint that passes
  `{ locale: 'uk' }` to `ctx.members.assign`. The page around it stays in the application's language, and its button
  accepts the invitation (the link inside the frame opens nothing). There is no password mail to preview: the stand-in
  signs no password.
- The seed's second argument reads what left the application: `outside.mails()` is every message a job handed to the
  stand-in, oldest first (`{ id, at, to, subject, text, html, key, transportKey, answer, outcome, delivered, … }`), so
  the seed can open a link the application mailed. Run the job first (`dev.runJob('<job>')`), or let a mutation's
  `ctx.kick` start it and `await dev.drain()`.
- Point another outside service at the dev outbox: `app dev` captures every request the process sends to
  `https://outbox.invalid` (`DEV_OUTBOX_ORIGIN` of `@fabrika/app/testing`) and answers `200 {"id": …}`. A section of
  its own lists each one, by the `to` and `subject` of a JSON body, and opens its body; its headers are not kept.
  `outside.outbox()` is every captured request, oldest first (`{ id, method, path, contentType, body }`).

```text dev/dev.env
# Stand-in values for fabrika app dev.
ALTCHA_HMAC_KEY=dev-altcha-hmac-key-of-32-characters
ARCHIVE_URL=https://outbox.invalid/archive
ARCHIVE_KEY=dev
```

## In the browser

- `/__fabrika/dev` is the picker: the personas, another role of the vocabulary (a membership role with a scope value),
  anonymous, the link pages, the mail IAM and the application's jobs sent, and the dev outbox. It speaks the vocabulary's `locale` and shows its `displayName`.
- Every SPA page carries a toolbar in the bottom corner: who you are, the personas to switch to (the page reloads as
  that caller), the picker, the link pages, the mail and the dev outbox. An invitation's link accepts it; the browser
  is the invited person from then on. A job's message and an invitation's e-mail open at `/__fabrika/dev/mail/<id>`.
- The choice stays in a cookie the application never sees. The data is gone when the command stops.
- It serves this machine only (`--host` is a loopback address, `--port=0` picks a free port), answers no request
  addressed to another host name.
