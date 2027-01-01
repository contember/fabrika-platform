# Human authentication

IAM composes OIDC and password authentication as independent capabilities. The
combination is derived from two switches; there is no separate hybrid mode. A third
method, [an e-mailed link or code](#signing-in-by-e-mail), stands beside either.

| OIDC | Password | Login behavior                                                 |
| ---- | -------- | -------------------------------------------------------------- |
| on   | off      | `/auth/login` continues directly to OIDC.                      |
| off  | on       | `/auth/login` renders the password form.                       |
| on   | on       | The form offers both password and OIDC continuation.           |
| off  | off      | Configuration is invalid and startup or materialization fails. |

The runtime switches are `OIDC_ENABLED` and `PASSWORD_ENABLED`. An installation
sets them through `FABRIKA_IAM_OIDC_ENABLED` and
`FABRIKA_IAM_PASSWORD_ENABLED`. Missing switches retain the compatibility mode:
OIDC enabled and password disabled. New installations write both explicitly.

With OIDC enabled, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET` are all
required and startup fails without any of them, on **both** runtimes. Refusing to
boot beats serving a method that can only fail at the redirect. A local
`wrangler dev` therefore runs password-only.

Where they are set depends on the installation. On Zerops they are variables of the
`iam` service: `FABRIKA_IAM_OIDC_ENABLED`, `FABRIKA_IAM_PASSWORD_ENABLED`, and the
unprefixed `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (sensitive), which
is what IAM's Bun runtime reads (`packages/iam/src/node/runtime.ts`). `platform install`
writes them from `--auth-methods`, `--oidc-issuer`, `--oidc-client-id` and
`FABRIKA_IAM_OIDC_CLIENT_SECRET`, password only when none is given. Only the bring-up
writes them: `platform deploy` and `platform upgrade` neither write nor remove any, so a
change by hand survives both. IAM reads them at boot, so a change takes effect when `iam`
restarts. The human-admission allowlist below is unprefixed there too: `HUMAN_EMAIL_DOMAINS`
and `HUMAN_EMAILS`, each a JSON array of strings; the `FABRIKA_IAM_` spellings have no effect
on Zerops. The Zerops installer does not write them (it offers no `--human-email-domains`),
so they are set by hand. The redirect URI to register at the provider is `https://<iam host>/auth/callback`
(`ISSUER` + `/auth/callback`). The operator's procedure is the Zerops guide's "Turn on
single sign-on" (`fabrika platform guide --provider=zerops`).

The human-admission allowlist (`FABRIKA_IAM_HUMAN_EMAIL_DOMAINS` /
`FABRIKA_IAM_HUMAN_EMAILS`, a `*` in either meaning admit-all) governs
self-provisioning at the OIDC callback only, and is matched against the
IdP-verified email. It is not required configuration: empty and without a `*` it
admits only already-known or invited principals and bootstrap admins, which is
fail-closed. Password login never self-provisions, so it does not consult the list.

Enabling an email sender does not enable password login, and enabling password
login does not provision a credential for any user.

## Offering the identity provider first

With both methods on, the sign-in page shows the password form and, under it, a button for single sign-on. Two optional
settings change that:

| Variable                        | Default | What it does                                                                                                 |
| ------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `FABRIKA_IAM_OIDC_FIRST`        | `false` | `true` puts the provider's button first and folds the password form behind "Sign in with a password".        |
| `FABRIKA_IAM_OIDC_DISPLAY_NAME` | unset   | The provider's name on its button: `Microsoft` gives "Sign in with Microsoft". Unset, the words are generic. |

- **This is presentation only.** Password sign-in stays allowed for everyone who has a password, and the form is in the
  page, one press away and without JavaScript. To end password sign-in, turn the method off.
- A refused password brings the page back with the form unfolded and the error over it. Signing in by e-mail, where it is
  on, stays in sight under the provider's button.
- The name works without the first setting too. It is 1 to 40 letters, digits, spaces and `. & + -`, and starts with a
  letter or a digit.
- Named exactly `Microsoft`, with an issuer on Microsoft's own host (such as `login.microsoftonline.com`), the button
  carries Microsoft's mark and colours, after its
  [branding guidelines](https://learn.microsoft.com/entra/identity-platform/howto-add-branding-in-apps). Every other
  provider and name has a button without a mark.
- `FABRIKA_IAM_OIDC_FIRST=true` with OIDC off is refused: IAM does not start (on Cloudflare the deploy fails), and an
  installer stops before it writes anything. **Remove it before you turn OIDC off.**
- Every way back to signing in (another account, an invitation, the console, a refused account) opens this same page.

Where they are set, under the same names everywhere:

- **Cloudflare:** variables of the account's GitHub Environment, which the workflow passes to IAM's deploy; `platform
  init` does not write them. An installation from before them first raises `fabrika.ref` and re-runs `platform init`,
  because its older workflow does not pass them.
- **Zerops:** variables of the `iam` service; restart it.
- **AWS:** parameters under `/fabrika/platform/iam/`, then `platform upgrade`.
- **Azure:** among the values of `iam` in the record's `bringUp`, then `platform upgrade`.
- **Google Cloud:** in the environment of `platform install`, run again with every choice named.

`platform install` on Zerops, AWS and Azure takes them from its environment too.

To go back to a release from before them, take them out first on Azure (from the record) and Google Cloud (by an `install`
without them), whose older releases refuse a name they do not know. Elsewhere the older release ignores them and shows
the page as it was. They change nothing in the database.

## When the identity provider ends a sign-in or does not answer

The person gets a page that says single sign-on did not work, with a link to the sign-in page, where a password or
a sign-in by mail is if it is on. The link keeps the application they came from; after an expired attempt (10 minutes)
nothing says which one that was, so it opens the plain sign-in page. The page never repeats what the provider said, nor
why IAM refuses an account. The reason is in IAM's log under the request's id, without a code, a token or the provider's
`error_description`, and a sign-in that came back is also a row in `auth_log`:

| What happened                                                                  | Status | Reason in `auth_log`                          |
| ------------------------------------------------------------------------------ | ------ | --------------------------------------------- |
| The person cancelled, or the provider refused them (`access_denied`)           | 403    | `oidc_provider_refused`                       |
| The attempt expired, or began in another browser                               | 400    | `oidc_invalid_state`                          |
| The provider does not answer within 10 seconds, or answers 5xx or 429          | 503    | `oidc_provider_unavailable`                   |
| The provider refuses IAM itself, such as an expired client secret              | 502    | `oidc_code_exchange_failed`                   |
| The provider's identity does not verify, or its address is not marked verified | 401    | `oidc_invalid_id_token`                       |
| The account may not sign in here                                               | 403    | `oidc_not_admitted`, `oidc_unknown_principal` |

A provider that fails before the browser leaves for it (its discovery document) has no row in `auth_log`: nobody tried to
sign in yet.

## Admitting one organization's accounts

The allowlist above reads the address only, and only for a person IAM does not know yet. An address does not say which
organization an account belongs to: a Google account can be opened on a company's address outside its Workspace, and
closing the Workspace account does not close that one. Providers that host many organizations therefore name it in a
claim of its own and ask for that one to be checked: Google
[`hd`](https://developers.google.com/identity/openid-connect/openid-connect#id_token-hd), Microsoft Entra ID `tid`.

`OIDC_REQUIRED_CLAIMS` names the claims a sign-in must carry, as a JSON object from a top-level claim to its allowed
value, or to a list of 1 to 20:

| Value                                            | Who signs in                                      |
| ------------------------------------------------ | ------------------------------------------------- |
| `{"hd":"example.com"}`                           | accounts of the Google organization `example.com` |
| `{"hd":["example.com","example.org"]}`           | accounts of either organization                   |
| `{"tid":"11111111-2222-3333-4444-555555555555"}` | accounts of one Entra ID tenant                   |

- IAM compares the claims of the id_token it verified, never the address or a parameter of the URL. The claim must be a
  string equal to an allowed value, case included. Every claim named must match.
- It holds for **every** OIDC sign-in: a new person, one IAM knows, an invited one and a bootstrap administrator. The
  allowlist still decides who may self-provision.
- An account without the claim, or with another value, gets a 403 that offers the same sign-in with another account, and
  the sign-in page where another method is on.
  `auth_log` records the reason `oidc_claim_mismatch`, without the claim's value, and the proxy's access log redacts the
  `hd` parameter of the URLs on the way to the provider and back.
- With `hd` required to be one value, IAM also sends it to the provider, which then offers that organization's accounts
  first. That is a convenience, not the check. With several values it sends none.
- Unset or empty, nothing is checked. Anything IAM cannot read stops its start (on Cloudflare the deploy): text that is
  no JSON, an empty object, a value of another shape, and `sub`, `iss`, `aud`, `exp` or `email`, which IAM checks itself.

Password sign-in is not affected; turn it off, or give nobody a password, where only the organization's accounts may
sign in.

**Sessions already open are not checked again.** They end at the cap below at the latest. To end one sooner, sign the
person out in the console. A sign-in that waits for its second factor is no session yet: when the required
claims changed since it proved its first factor, it is refused as expired and the person starts again.

**A person who signed in with another account before the claims were required is locked out, with the right account
too.** IAM links a person to the provider's subject at the first sign-in, not to the address. When Alice signed in with a
private account opened on `alice@example.com`, that account now gets the 403 of a missing claim. Her account in the
organization has the same address and another subject, so IAM refuses it as well: a 403, and `oidc_unknown_principal` in
`auth_log`. IAM does this on purpose, since a new subject on a known address may be another person, and no operation of
the console moves a person to another subject
([backlog 342](../backlog/342-an-administrator-cannot-link-a-person-to-another-account-of-the-provider.md)). What an
installation administrator can do today:

1. Look for `oidc_unknown_principal` in `auth_log`, and make sure that the person really holds the organization's account.
2. Note the person's grants, disable the account in the console and erase it, which IAM allows six minutes later.
3. Invite the same address again and give the grants back. The next sign-in links the organization's account.

The person is then a new principal with a new id: sessions, keys and second factors are gone, keys they issued for
others are revoked, invitations they sent are deleted, and what applications recorded under the old id stays under it. An address in `IAM_BOOTSTRAP_ADMINS`
cannot be erased while it is listed there, and nobody erases their own account, so keep a second administrator who can
sign in. Where password sign-in is on, the person can also go on with a password. To avoid all of this, require the claims
before anybody signs in.

Where it is set:

- **Cloudflare:** `FABRIKA_IAM_OIDC_REQUIRED_CLAIMS` in the environment of `platform init`, which writes it as a variable
  of the account's GitHub Environment; the workflow passes it to IAM's deploy. An installation from before it needs two
  steps, in this order: raise `fabrika.ref` to a release that reads the variable, because an older one ignores it, then
  re-run `platform init` with that release's CLI and the variable set, because the older workflow does not pass it. Read
  [what a re-run writes](release-process.md#deployment-boundary) first: it needs the installer env file. A later `init`
  without the variable keeps what the Environment holds, and stops where an earlier run saved another value on the
  operator's machine: name the claims for that run. To require none again, delete the variable from the Environment and
  its line from the installer env file, and re-run the workflow.
- **Zerops:** `platform install` takes the same variable. Later, set `OIDC_REQUIRED_CLAIMS` on the `iam` service and
  restart it, as for the other `OIDC_*` names.
- **AWS, Google Cloud, Azure:** `platform install` takes the same variable; the provider's guide says how to change how
  people sign in later.

**No run takes the claims away by leaving the variable out.** On Google Cloud, where `install` runs again to change the
installation's choices, and on Azure, where it goes on with an install that stopped before its services, a run that names
none is refused, `--yes` or not, until `--remove-oidc-required-claims` says that they go. On AWS an install that stopped
keeps the claims its first run wrote, also when a later run names others; change or delete the parameter by hand and run
`platform upgrade`. On Zerops `install` runs once, and no later command writes or removes the variable. Cloudflare's
`init` keeps what the Environment holds, as above.

On a Bun runtime the name is `OIDC_REQUIRED_CLAIMS`, without the prefix: IAM refuses to start with the prefixed one,
because a check that is silently off would look like one that is on. A release from before this check ignores the
variable, so after a rollback nothing checks the claims; where the provider can restrict its client to the organization
as well (Google's "Internal" user type), keep that on.

**To verify it**, sign in once with an account of the organization and once with a private account whose address the
allowlist admits. The second must get the 403, and `auth_log` the reason `oidc_claim_mismatch`. A provider that refuses
the private account itself, as Google does for an "Internal" client, never sends IAM its token, so that refusal says
nothing about this check: verify it before the client is restricted, or on an installation whose client is not.

## How long an OIDC login lasts

An organization blocks a person at its identity provider, so IAM asks the provider
again on a fixed cap: an OIDC login, and every application session derived from it
(the console's included), is usable for `FABRIKA_IAM_OIDC_SESSION_HOURS` after its
sign-in, 12 hours when unset. Then the proxy's next token renewal is refused and IAM's
sign-in no longer honours the login, so the browser goes back to the provider (straight
there when OIDC is the only method). A provider that still holds its own session for
the person signs them in again without a prompt; one that blocked them refuses. A
token minted from the login ends at the cap too. The value is a whole number of hours
from 1 to 720 (the 30 days every IAM login lasts); anything else fails the boot.

The cap is measured at use from the sign-in, so lowering it, or upgrading to a release
that has it, also ends older logins on their next use. A new OIDC login stores the cap
as its expiry and cookie lifetime, so raising the cap later does not lengthen a login
already issued. Password logins are not capped: they keep 30 days. A key the person
issued or approved is not a login and is not capped by this; revoke it, or disable the
person in IAM, to end it.

Where it is set: on Zerops, a variable of the `iam` service under that name; on
Cloudflare, a deploy variable of IAM's Worker (`pipeline.vars` in
`packages/iam/fabrika.config.ts`), which the deploy passes as `OIDC_SESSION_HOURS`. No
installer writes it. IAM reads it at boot, so a change takes effect when `iam` restarts
or redeploys.

## Signing in by e-mail

A person asks for a message and signs in with its link or its eight-digit code
([ADR-0102](../decisions/0102-an-e-mail-signs-a-person-in.md)). It is for people who come rarely and would forget a
password, and it is off by default.

### Turning it on

| Variable of the installation        | Default    | Meaning                                                                                                    |
| ----------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------- |
| `FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED` | `false`    | `true` turns the method on. IAM refuses to boot without an e-mail provider, and without OIDC or passwords. |
| `FABRIKA_IAM_EMAIL_SIGN_IN_FOR`     | `external` | `everyone` includes people of the organization.                                                            |
| `FABRIKA_IAM_EMAIL_SESSION_DAYS`    | `90`       | How long a session lasts after the person's last visit, 1 to 365 whole days.                               |

A new installation gets it from `--auth-methods`: `password,email`, `oidc,email` or `oidc,password,email`. `email` alone is
refused, and so is `email` without a mail provider. The other two variables have no flag. IAM reads all three at boot, and a
value it does not know fails the boot.

On an installation that runs, turn it on where the next upgrade keeps it:

- **Cloudflare:** run `platform init` again with `email` in `--auth-methods` and the other two variables in its environment;
  it also brings a workflow that passes them. A bump of `fabrika.ref` keeps the choice. Every `init` writes all three
  variables to the GitHub Environment, over a change by hand too: one left out goes back to its default, and `init` says
  whom the method serves before it asks. Read [what a re-run writes](release-process.md#deployment-boundary) first.
- **Zerops:** set the variables on the `iam` service and restart it. `platform deploy` and `platform upgrade` neither write
  nor remove them.
- **Azure:** add the variables to the values of `iam` in the `bringUp` of the installation's record, the secret
  `installation-record` in the setup's key vault, and run `platform upgrade`. A variable changed on the container app is
  overwritten by the next upgrade.
- **Google Cloud:** run `platform install` again, naming every choice, with `email` in `--auth-methods` and the other two
  variables in its environment. It keeps the choices in the installation's secret, which every upgrade applies again, over
  a change of the Deployment by hand; what a later `install` leaves out goes back to its default.
- **AWS:** write the variables as parameters under `/fabrika/platform/iam/` and run `platform upgrade`, which starts IAM with
  them and never changes them. An `install` that is run again after it stopped keeps the parameters its first run wrote,
  also when it names others: change or delete them by hand.

Turning the method on lets nobody in by itself. Each person needs a permission of their own
(`principals.email_sign_in_at`), as with a password. A person an [invitation](#an-invitation-that-creates-its-principal)
creates while the method is on has it. Turning the method off, or narrowing it to external people, ends the sessions it
opened at their next use; the permissions stay for when it is on again. A person whom "Enter" created has no password,
and "forgot password" sends them nothing: while the method is off, only an administrator can let them in, with a password
setup link. A person loses the permission, with their sign-ins by mail and the messages still open, when the identity
provider names another mailbox for them and when they are promoted from external to internal.

### What an administrator does

- **Settings → Sign-in by e-mail** says whether the method is on, for whom and for how long, how many people may use it,
  and lets every external person use it at once. The administrator confirms how many there are; if the number changed
  meanwhile, nobody gets it and the page asks again. It is an installation administrator's.
- **A person's Sign-in tab** allows the method and withdraws it. Withdrawing ends the person's sign-ins of this method,
  their application sessions, the messages still open and a sign-in that waits for its second factor, and nothing else.
  Allowing it again revives none of them. It works with the method off too. Inviting a person can allow it from the
  start.
- **"Send sign-in link"** mails a person a link nobody asked for, 5 in 15 minutes to one person. It works like the one they
  ask for, without a code, because no browser waits for one. It lands in an application the person has access to, or in the
  console. A newer one ends the one before; opened too late, it offers a new message.

An administrator of one application's people does this for the people they administer. The administration API has the same as
`emailSignIn.get`, `enable`, `disable`, `send` and `enableExternals`; each change and each mail is in the audit log
(`iam.email_sign_in.*`).

### What the person sees

1. The sign-in page asks for an address, above the password form and the single sign-on button where those are on (under
   the button, where the installation [offers the provider first](#offering-the-identity-provider-first)). A
   browser the person signed in with before offers their address, masked, and "Use another address".
2. The answer is always the same page: if IAM knows the address, a message is on its way. It has a field for the code.
3. The message holds a link and a code. Both work once, for 15 minutes, and using one ends the other.
4. The link opens a page of IAM with a button. The button signs in the browser it is pressed in, whichever that is.
   In a browser that did not ask, the page also says which browser asked and when, and shows the code for it: an
   installed web app on a phone has its own cookies, and a link never opens in it.
5. The sign-in lands on the page of the application the person came from. A login that browser already held, theirs or
   somebody else's, ends with it; the link's page says so, and whose it is, before the button.

Opening the link, and the page reading what it is, change nothing, so a mail scanner cannot spend it. The page needs
JavaScript to read the link; without it the person types the code.

"This is not my computer" makes a sign-in of 8 hours in cookies that end with the browser, and the browser is not
remembered. Every page that asks for a message or opens a sign-in offers it, except where the browser is already known.

### Who gets what message

| The address belongs to                                                       | Message                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------- |
| a person the method is on for                                                | the link and the code                       |
| a person who signs in another way (internal under `external`, not permitted) | which way they sign in, no link and no code |
| nobody, with an open invitation that would create them                       | the invitation again, with a new link       |
| nobody else, or a disabled person                                            | none                                        |

The invitation sent again is the one of the application the person came from, else the newest. Its earlier link stops
working, unless the message could not be sent, and it lasts as long as it had left. The mail counts to the address'
limits like a sign-in mail.

The page never says which it was, and neither does the time it takes. Who the address belongs to is looked up after
the answer. An administrator sees a message that could not be sent as `email_send_failed` in the sign-in log.

An application words the subject and an introduction as `signIn` in its `mail` ([below](#language-and-the-application)).
The link, the code, how long they last and the advice to read the code to nobody are IAM's words, in every message.

### Limits

| What                                                   | Limit                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| messages to one address                                | 5 in 15 minutes, 20 a day, 5 of them for one client address                    |
| requests from one client address                       | 30 in 15 minutes                                                               |
| requests of all clients whose address IAM does not see | 300 in 15 minutes                                                              |
| messages of the installation                           | 1000 in 15 minutes, limits of one's own aside                                  |
| wrong codes                                            | 5 for one message, 20 a day for one address, 100 a day from one client address |

Over a limit the page is the same and no message goes out; the last one sent still works. The refusal lasts 15 minutes
from the first refused request, however often the person asks meanwhile, and a day's limit then refuses until its day is
over. Strangers who use up an address' limits do not lock its owner out: a browser the person signed in with before has
limits of its own, and so does asking for a message from an invitation's link, or from a sign-in link that arrived in
the last day. Used-up codes never close the link, and their page looks like the one after a wrong code. Refused codes
count towards the unusual sign-in activity an administrator sees.

Which clients IAM sees is the installation's `CLIENT_ADDRESS_HEADER`. Without it no limit of one client address applies,
so one client can use up the day's messages and codes of an address.

### How long it lasts

A session ends `FABRIKA_IAM_EMAIL_SESSION_DAYS` after the person last used an application, and 365 days after the
sign-in whatever happens. IAM moves the end at most once a day (twice with a setting of one day), when an application's
proxy renews its token; the same write records the day of the last use, for every method. A lower value counts for the
sessions that exist too, at their next use. A confirmed second factor is asked for after the link and after the code.

"Sign out everywhere", also where an application asks for it (`signsOut`), disabling the person and moving their mailbox
end the messages already sent, and a sign-in that still waits for its second factor. An identity provider moves the
mailbox over SCIM, or at a sign-in that names another address; the permission then goes with the old one. It goes too,
with the sign-ins by mail, when another account holds the new address: the person keeps the old one, SCIM is answered
409, and the audit log says `iam.email_sign_in.disable` with the cause `mailbox_move_refused`.

## Where a person is signed in

IAM's account page (`/auth/account`, the section `#sign-ins`) lists the person's own logins that still work, whatever the
method, the one the page is open in first:

- the browser and its system, as IAM read them from the `User-Agent` at sign-in ("Safari, iPhone"); a sign-in from before
  IAM recorded them says "Unknown device";
- the country, from Cloudflare's word about the request. Elsewhere IAM has no source for it and shows none. The address
  is never shown;
- when the person signed in and the day they last used an application under it. The day is written at most once in 24 hours,
  so a sign-in from before that was recorded says so.

The person signs out one, all the others, or all of them. Each ends its application sessions and the command-line and agent
connections approved under it. "All the others" and "everywhere" also end the sign-in mails already sent and every sign-in
that waits for its second factor. The page names nobody else's sign-ins, and a post with an id that is none of the
person's live ones, another person's included, answers that the sign-in had already ended. The page shows at most 50; "all
the others" ends the ones it does not show too.

An application links the page with its own id (`/auth/account?app=<app>`): the page then speaks the person's language, else
the application's, and offers a way back to it.

## Two-step sign-in for administrators

An administrator can add a second factor: a time-based code from an authenticator app (TOTP, RFC 6238: HMAC-SHA1,
30-second steps, 6 digits). An administrator is anyone IAM lets administer people: `iam.admin`, or `iam.users.manage`
in any scope. Enrolment is the person's own choice. IAM does not require it, so an administrator who has not enrolled
still signs in with one factor.

**Enrolment** is on IAM's `/auth/second-factor/enrol`, which the console's account menu links to as "Two-step sign-in".
It needs a current IAM login. A person who administers nothing gets a refusal page. The page shows a QR code (an SVG
`data:` image) and the same key as text. The authenticator is enrolled only when the person enters a first valid code.
IAM then shows ten recovery codes, once, and records `iam.second_factor.enrol`. While a person has an authenticator,
the page shows nothing to enrol. Setting up another one needs a reset first (below).

**At sign-in**, IAM asks a person with an enrolled authenticator for a code before it opens the session. The check sits
in `issueSession` (`auth/sessions.ts`), so it covers every way a person signs in:

- a password;
- an OIDC callback;
- an e-mailed link or code;
- a completed password setup or reset link;
- an invitation that creates the person.

An OIDC sign-in is asked too. IAM cannot see whether the identity provider asked for a second factor of its own, and
an administrator's account is the one worth the extra step. Two sign-ins are not asked: the local development bypass
(`local_dev`), and a person a terminal's application asserts
([Terminals](#terminals)). That assertion reaches only the asserting application, never IAM's administration.

The pending sign-in rides in a signed cookie, `__Host-fabrika_second_factor` (audience `fabrika:iam:second-factor`),
for 5 minutes. After that the person signs in again. The code form is `POST /auth/second-factor`. A code is accepted
within one step either side of now, and only once: IAM keeps the last accepted step, and refuses that step and every
earlier one.

A pending sign-in ends when the account changes under it, whichever way it began. The changes are:

- a sign-out from every session, or from every other one, also where an application asks for it;
- a new, reset or switched-off password, or a removed second factor;
- a disabled account, or a person enabled by provisioning;
- a mailbox moved by the identity provider. The sign-in that brought the new address goes on;
- an external person made internal.

The person then starts again. IAM checks before it takes the code, so a code entered on the old page is not spent, unless
the change came in that very moment. IAM decides by `principals.sign_in_revision`, a number each of these changes raises:
the pending sign-in carries the number its first step saw, and the session is written only while the account still has it.
A sign-in by e-mail also ends with its message (above). Two sign-ins pending at once do not end each other.

**Wrong codes** are counted per account. The sixth code from the app within 15 minutes is refused, and so is every
code from the app for the next 15 minutes, a valid one included. A recovery code is neither counted nor blocked: at 80
bits guessing one is hopeless, and the block would otherwise let anyone who knows the password lock the person out. A
successful code clears the count. Each refusal writes `auth_log` with
reason `second_factor_invalid`, `second_factor_throttled` or `second_factor_expired`. The attempt that starts a block
also records `iam.second_factor.throttle`.

**Recovery.** Without the phone, the person can enter any unused recovery code in place of a code. Each code works once
and records `iam.second_factor.recovery_code.use`. For a lost phone with no recovery codes left, an installation
administrator resets the person's two-step sign-in. In the console this is "Reset two-step sign-in" on the person's
Sign-in tab; over `/admin/rpc` it is `secondFactor.reset`. The status is `secondFactor.get`. Both require `iam.admin`,
so a user administrator can do neither. The reset removes the authenticator and every recovery code, and records
`iam.second_factor.reset`. The person's next sign-in asks for no code until they enrol again. Confirm who is asking
before you reset.

**Storage.** IAM keeps the authenticator's secret sealed: AES-256-GCM under a fresh data key per value, with that data
key wrapped by the installation's `FABRIKA_IAM_DATA_KEY`. This is Control's vault construction, with the person's
principal id as associated data on both layers. A recovery code is stored only as a hash bound to its principal.

**The data key** is base64 of 32 random bytes, or a comma-separated list of such keys during a rotation. Where it
comes from:

- **Zerops:** `platform install` writes it to the `iam` service as a sensitive variable. On an installation from
  before it, the next `platform deploy` or `upgrade` writes one once, because `iam` lacks the name. After that, no
  deploy writes it again.
- **Cloudflare:** `platform init` generates it into the account's GitHub Environment, and the workflow passes it to IAM's
  deploy. On an existing installation, re-run `fabrika platform init --provider=cloudflare <account>` with the same
  flags. That run writes the key and the workflow line that passes it, as for any sidecar workflow change. Until
  then, IAM's deploy declares no such secret.
- **Local stack:** `local:up` writes it into `.state/iam.env`.

Without the key, IAM boots and signs people in as before, and the enrolment page says two-step sign-in is unavailable.
A person who enrolled while the key was set is still asked for a code at sign-in. Their app code is then refused as
unavailable, but a recovery code still works, and so does an operator reset. Never replace the key outright: a new key
opens nothing sealed under the old one. Rotate it instead ([Rotating keys](key-rotation.md#iams-data-key)): list the
new key first and the old one after it. Every sealed secret names the key that wraps it. IAM seals with the first key,
opens with any listed key, and re-wraps a secret under the first key at its owner's next sign-in. The daily maintenance
re-wraps the rest and logs how many are left, so the old key can be dropped the next day. Nobody enrols again.

A stolen administrator session can enrol an authenticator of its own for an administrator who has none. The
enrolment is audited, and a reset removes it. Asking for a fresh sign-in before enrolment is not built. A passkey
step-up is ([Passkeys](#passkeys)), but it does not guard TOTP enrolment.

## Passkeys

Any person can keep passkeys (WebAuthn credentials) at IAM. A passkey confirms a sensitive step: a **step-up** in the
console, and on IAM's device page the approval of an agent's `write` grant where the environment's `agent-write` gate
takes one (ADR-0090 §5; the binding is `iam:device:` and the SHA-256 of the attempt, the scope and the lifetime). It
does not sign anyone in. Sign-in stays as above.

**The relying party is IAM.** The RP ID is the host of IAM's issuer and the origin is the issuer's, so every ceremony runs
on IAM's own pages, where the person signs in, and a passkey answers there and nowhere else. A person who uses only
applications, never the console, registers there too. If IAM moves to another host, every passkey stops answering, and
each person registers a new one.

**On IAM's account page** (`/auth/account`, the section `#passkeys`, first on the page) a person lists their passkeys (label, added, last
used), adds one and removes one. In the console, the account menu's "Passkeys" links there. Each ceremony is a page of
its own: a form posts the step, the page runs `navigator.credentials` under its nonce, puts the answer in a hidden field
and posts it. No page fetches anything, so the pages' `connect-src` stays closed. Every POST is same-origin and needs
the person's IAM login; a browser without one is sent to sign in.

**Each ceremony** asks for attestation `none`, user presence and user verification. IAM verifies the answer with
`@simplewebauthn/server`: the client data's type, challenge and origin, the RP ID hash, the flags, the attestation or
the signature, and the signature counter. A counter must move past the stored one; an authenticator that keeps none
reports 0 every time, which is accepted. The new counter is stored by compare-and-set, so two answers that race on one
counter accept one.

**A challenge** lives five minutes and is issued to one person. A ceremony on the account page spends it with the read
that finds it, before anything is compared, so a wrong answer spends it too. A person holds at most ten open challenges,
and the cron removes expired ones. An assertion challenge carries a **binding**, an opaque string its issuer sets.
Verification takes the binding it expects and refuses any other. A challenge for one purpose never verifies for
another. Bindings starting with `iam:` are IAM's own pages': `passkeys.challenge` and `passkeys.verify` refuse one, and
the step-up page never answers one.

**Changing the set of passkeys takes a passkey already held.** The first passkey is registered with the session alone.
Another one is registered only after an assertion bound to `iam:passkeys.register`: the creation challenge issued after
it carries that binding, and IAM stores a second passkey only on such a challenge. Removing one, the last one included,
takes an assertion bound to `iam:passkeys.remove:<id>`. Otherwise a browser driven by someone else could add an
authenticator of its own and pass every later step-up. The first registration has no such check, so a stolen session
can register the first passkey of a person who has none. It is audited, and a reset removes it. A person who can no
longer answer with any passkey asks an installation administrator. The administrator removes every passkey of that
person: "Remove all passkeys" on the person's Sign-in tab, or `passkeys.reset` over `/admin/rpc`. The reset also
revokes the person's agent grants that one of those passkeys confirmed (ADR-0090 §5), and denies an approval so
confirmed that the agent has not redeemed yet. A person who removes one of their own passkeys revokes and denies the
same way what that passkey confirmed; a grant confirmed before IAM recorded which passkey answered names none and stays.

**Records.** `iam.passkey.register` and `iam.passkey.remove` are filed under the person, `iam.passkey.remove` with one
`iam.oauth.grant.revoke` (`reason: passkey_removed`) per grant the removal revoked, and `iam.passkey.reset`
under the administrator, with one `iam.oauth.grant.revoke` (`reason: passkey_reset`) per grant the reset revoked. A
grant's revocation is filed under that grant and shares the operation's request id, so the grant's own history names
the passkey change that ended it. Each is written in its change's own transaction. A verified assertion records only its use,
as the passkey's last-used time.

**The step-up seam** is `passkeys.challenge` and `passkeys.verify` of IAM's `/admin/rpc`, for a person in a signed-in
session (the console's token, never a `px_` key), which Control reaches through its IAM client:

| Procedure         | Who                                    | What                                                                                                  |
| ----------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `challenge`       | the person, or Control on their behalf | a challenge bound to a string: `{ challengeId, expiresAt, url }`, `url` being IAM's step-up page      |
| `verify`          | the person, or Control on their behalf | `{ binding, challengeId }`: the answer the person gave on IAM's page, checked against the same string |
| `listOf`, `reset` | `iam.admin`                            | another person's passkeys; the reset removes every one                                                |

The person answers the challenge on IAM's step-up page (`/auth/step-up?challenge=<id>`): the console opens it in a new
tab, and the person confirms with a passkey there and comes back. The page finds the challenge only for the signed-in
person, unanswered and unexpired, verifies the assertion as above whatever the binding (but an `iam:` one), and records the answer on
the challenge (the credential and the time) instead of spending it; a refused answer spends an unanswered challenge, never
one answered meanwhile. `verify` then spends the
answered challenge and answers `{ principalId, credentialId, at }`: the person, the passkey's WebAuthn credential id, and
the time of the answer in epoch seconds. It answers only for a challenge issued to the caller, answered, unexpired, with
the same binding, by a passkey the person still holds; a challenge not yet answered stays open. `challenge` refuses a
person with no passkey with a 409 of type `no_passkey` (`NO_PASSKEY_ERROR`), so a caller tells it from its other 409.
Deciding an approval of a category with `stepUp: webauthn` (ADR-0050 §5) uses this seam, and so does a change of an
environment's protection that weakens it. Control asks for a challenge bound to the decision or the change, and verifies
the person's answer with their console token
([security-deployment.md](./security-deployment.md#a-passkey-on-deciding)). No token carries a step-up claim, and the
proxy is unchanged.

**Storage.** Two tables, in both migration sets (`0039_passkeys.sql`). `passkeys` holds the credential id, the COSE
public key, the counter, the transports and a label. `passkey_challenges` holds the open challenges, their bindings, and
for an answered step-up its credential and time (`0047_passkeys_on_iam.sql`). Neither holds a secret: a public key and a
challenge authenticate nothing on their own.

**Passkeys registered on the console.** Before migration 0047 the relying party was the console's host, and a
credential answers only under the RP ID it was created for. The migration removes every such passkey and every open
challenge, and keeps each removed passkey in `passkeys_rp_moved` until IAM's daily maintenance pass records it as one
`iam.passkey.reset` filed under its owner (no acting principal, label `iam-maintenance`, reason `rp_moved`) and deletes
the row. After the upgrade every person registers a passkey again on their IAM account page; until they do, a step that
takes one refuses, as for a person who never had one. No variable or generated file changes.

## Per-user state

Every user can have one password state:

- `disabled` — no password login is permitted;
- `pending` — an administrator enabled enrollment, but the user has not chosen a
  password;
- `enabled` — a password verifier exists and password login is permitted.

The Access user detail shows the global availability and per-user state of both
methods. Administrators can issue or reissue enrollment, issue reset for an
enabled account, and disable password login. They never set or read a password.

A principal's activation is independent of its OIDC subject. OIDC claiming or a
completed password enrollment activates an invited user. Services are active at
creation. Browser sessions record whether OIDC or password created them.
Replacing or disabling a password revokes password sessions only; valid OIDC
sessions remain active.

When the identity provider names another address for a person, at an OIDC sign-in
or over SCIM, IAM ends their other sessions and their open enrollment and reset
links, and switches a `pending` or `enabled` password state to `disabled`, except
at a sign-in of [an administrator named by both addresses](#first-administrator),
whom SCIM does not manage. Grants
stay, and so does the sign-in that brought the address. Another spelling of the
same address changes only the label. An address another person holds moves
nothing: a sign-in goes on under the old one, and a SCIM write is refused. An
administrator can issue a new enrollment.

An operator lists and revokes a principal's sessions from the Access plane
(`sessions.list` / `sessions.revoke` / `sessions.revokeAll`). Revoking an IAM session
also ends every app session derived from it, because a child session is valid only
while its parent is — the lookup joins to the parent on every use, so it is one
statement rather than a sweep. An access token already minted stays valid for the
rest of its TTL; that bound is what local verification buys.

## User administration in the console

The user detail opens on **Access**, followed by **Sign-in**, **Activity** and
**Account**. Its identity and account status stay visible in every section.

- Access shows each assignment's application, role, scope, expiration and author.
  `grants.update` edits it within its original application, retaining its id and
  author. The change and its before/after audit record commit together. Editing
  also advances the principal's delegation revision, because it can remove authority.
- Permissions are resolved separately for each application through the token
  resolver. Disabled accounts have no usable permissions; their assignments remain.
  Cross-app assignments and bootstrap administration reach platform services only.
- Sign-in groups application sessions under their IAM sign-in, with pagination.
  `SessionDto.status` keeps the stored lifecycle; `unavailableReason` additionally
  reports an ended parent, a disabled account or a disabled sign-in method.
  Signing out everywhere covers every session, including those on other pages.
- Password links show their issue time, expiration and whether they are closed.
  A closed link can have been used, replaced or revoked; metadata cannot tell which.
  Connected OAuth clients can be inspected and disconnected by installation administrators.
- Activity distinguishes changes **to** the person (`subjectPrincipalId`) from
  actions **by** the person (`principalId`, the existing actor filter), and provides
  a separate sign-in decision history. Audit and connected-client reads require
  installation administration. Other controls reflect the same live management
  rules their IAM mutations enforce.

Access changes and sign-outs do not invalidate already issued access tokens;
their default lifetime is five minutes. Disabling an account keeps its sessions
as well as its assignments, so enabling it can restore an unexpired session.

## A browser already signed in

A browser that holds an IAM login opens an application its login has not used yet: IAM asks `Continue
as <label>` or `Use another account` before it hands the login to that application. It does not ask
when the login already holds a session there, or when the login is less than a minute old. `Use another
account` signs the browser out of every application, then shows the sign-in page for the same
application. See [Session handoff](cross-host-sso.md) for the rules.

## Enrollment and reset

Enrollment and reset share one action-token flow:

1. IAM creates a random token and stores only its hash. It works for one hour,
   except an enrollment an administrator issues for a person who has never
   signed in, which works for 7 days, as long as an invitation
   ([ADR-0020](../decisions/0020-compose-human-authentication-methods.md)). The
   browser URL carries the plaintext in its fragment, which is not sent in HTTP
   requests or access logs; the action page copies it into the same-origin POST
   form. A new link of the same kind ends the earlier one, and so does disabling
   password login. An enrollment link stops working once the person holds a
   password, whatever set it, or has signed in another way since it was issued.
2. With an email sender, IAM sends the action URL and the admin API returns the
   destination address and expiry.
3. Without a sender, the admin API returns the URL in that response only so the
   operator can copy it through a trusted channel.
4. A `GET` renders the form without consuming the token, so mail-link scanners
   cannot invalidate it.
5. The same-origin `POST` validates the password and atomically consumes the
   token, stores the verifier, activates the principal, and revokes older
   password sessions.
6. The answer signs the browser in to IAM. An action that keeps an application
   (below) then lands on that application's registered return origin, whose
   proxy completes the sign-in through the normal handoff without asking which
   account, because the login is new. Any other action lands on IAM's own origin.

Reset requests from `/auth/forgot-password` always return the same browser
response. They do not reveal whether the address exists, is disabled, has a
password, or is ambiguous. Self-service recovery is shown only when email is
available. Without email, an administrator issues a manual reset link.

Passwords are normalized to Unicode NFC. A new password must contain from the
installation's minimum to 256 Unicode code points. The minimum is 15 until an
installation administrator sets another (`passwordPolicy.set`, Settings →
Passwords in the console, audited as `iam.password_policy.update`); it applies to
every principal at the next enrollment, reset or invitation enrollment and never
to a stored password. It may go down to 4 on both targets. A stored value
outside that range applies 15; a read that fails answers 500 and stores nothing. IAM rejects the 10 000
most common passwords (SecLists), a few Czech and long common ones, and exact
account-context values, whatever the minimum. It does not require character
classes. Stored verifiers
hold their algorithm and versioned parameters, a random per-password salt, and no
reversible password value.

Both targets hash new passwords with Argon2id at OWASP's configuration
(m = 19 MiB, t = 2, p = 1; `packages/iam/src/password-crypto.ts`), through one
WebAssembly build that each composition root loads as its runtime allows
(`PASSWORD_HASHING` in `src/env.ts`): the Worker imports the `.wasm` module,
which wrangler bundles compiled, because workerd compiles no WebAssembly at run
time; the Bun process compiles the package's file. ADR-0020 records the
choice. One derivation takes about 45 ms of CPU in workerd on a current
laptop, so a Worker on the Free plan (10 ms per request) cannot complete a
password login.

Verifiers older releases wrote are PBKDF2-HMAC-SHA256: 600,000 iterations on
Bun, 100,000 on a Worker, because production Workers refuse PBKDF2 above that
count (workerd, miniflare and Bun do not, so local runs cannot show it). They
still verify. A login that proves one, or an Argon2id verifier of another cost
or salt length, replaces it with a current verifier (`rehashCredential`,
audited as `iam.password.rehash`). The replacement ends no session, because the
password is the same, and happens only while the stored verifier is still the
one the login proved, so a password reset in between is never overwritten. A
PBKDF2 verifier above the runtime's limit never verifies on a Worker; that user
resets the password.

Login failures are throttled by separate hashed account and deployment-wide
abuse keys. Recovery has separate account and deployment-wide buckets. Unknown,
ambiguous, disabled, and non-password users receive the same response and incur
password-derivation work until a bucket blocks; blocked requests skip the
expensive derivation.

A successful password login also sets a signed known-device cookie,
`__Host-fabrika_device` (`HttpOnly`, `SameSite=Lax`, 90 days), naming the
principal and a random device id. A later login that presents a valid one for
the SAME principal it targets skips the client, account and deployment-wide
buckets and spends a bucket of its own instead: 10 attempts in 15 minutes, after
which the cookie stops exempting until the block passes. Like the client bucket,
that bucket records the attempt before the password is checked and decides from
the row it wrote, so a parallel burst with one cookie gets no more than 10
checks; a successful login clears it. Its attempts count against none of the
three. A missing, forged, expired or other principal's cookie changes nothing.
So a client that fills any of those buckets cannot lock out a user signing in
again from a browser that signed in before.

Every new login (password, OIDC, password action, invitation) also sets
`__Host-fabrika_login_issued` (`HttpOnly`, `SameSite=Lax`, 2 minutes), which
carries no credential. A sign-in page asked for while it is present and the
login cookie is absent answers 500 with "your browser did not send the sign-in
back" instead of the form, clears the marker, and logs a warning naming the
platform proxy's session owner: the browser accepted the login and something
on the way dropped it, so another form would only loop. Its name is outside the
proxy's stripped `__Host-px_` prefix so that the hop which drops the login
cookie lets it through. A sign-out and a terminal enrolment clear it with the
login cookie (`packages/iam/src/auth/login-arrival.ts`).

Login and recovery each have a third bucket, keyed on a hash of the client
address, so one client cannot exhaust the deployment-wide bucket and deny the
installation. IAM does not derive that address: the composition root names the
one header its own ingress overwrites with the client's address —
`CF-Connecting-IP` on Cloudflare, where IAM sits behind the edge. An IPv6 client
counts by its /64, since one subscriber may hold every address of it; the
application runtime's client buckets use the same rule (`clientAddressKey` in
`@fabrika/auth-core`). An installation whose ingress cannot see the client names
no header and keeps only the account and deployment-wide buckets. The Bun target
on Zerops is one: behind the shared IPv4 the project balancer forwards no IPv4
client's address and keeps a caller-supplied `X-Forwarded-For` prefix
([platform facts](zerops-platform.md#public-access)), so `trusted_proxies` is
unset and the proxy's `X-Fabrika-Client-Ip` is the balancer for every client.
Keyed on it, the client bucket would be one installation-wide bucket that also
caps workload-token minting, so the Bun root names no header. A request on IAM's
port without the installation's proxy secret still shares one client bucket
(ADR-0022).

Unlike the other two, the client bucket counts every attempt rather than every
failure, decides admission from the returned row of the statement that records
it, and is not cleared by a successful login. Public forms use same-origin checks, an enforced 16 KiB
stream limit, safe redirect
validation, no-referrer and no-store headers, a restrictive CSP, and
frame-ancestor protection.

## Language and the application

IAM renders its pages (sign-in, forgot password, set password, invitation and
their outcomes, sign-out, terminal enrolment) and its own e-mails from a catalog
in `en`, `cs` and `uk`. An application chooses its language and its display name
with `locale` and `displayName` in its contract's vocabulary; IAM reconciles both
with the schema. The words stay IAM's, and every inserted value is escaped.

The application of a request is:

- a handoff sign-in's `?app=`; its forgot-password link carries the same app;
- an invitation's application, named in the mailed link;
- a password action's stored application: the one its forgot-password request
  came from, or the one an administrator named when issuing it
  (`passwords.issueEnrollment` and `passwords.issueReset` take an optional
  `app`). An administrator's action without `app` is the installation's and
  lands on the console. With `app`, the person must hold an active grant at
  the application and it must have a registered return origin, or the call
  answers 409 and issues nothing; a user administrator names only an
  application it administers (403 otherwise). In the console, a user's
  Sign-in tab asks where the link lands: Installation console (no `app`), or
  one of the applications (by IAM id with its environment, `notes@prod`) where
  the person holds an active grant of its own that the caller administers,
  never one of the installation's own apps or an external application, which
  has no registered return origin. The fabrika CLI has no command
  that issues a password link.

An application IAM does not know, or one without a `locale`, has no language of
its own. Without a `displayName`, the sign-in and password pages and mails name
no application, and an invitation names it by its id. A link's `?app=` only
picks words; where a completed action or invitation lands is decided by the
stored application and its registered return origin.

### The person's language

A person may read IAM in a language other than their application's. The
inviting application names it on the invitation (`InvitationOptions.locale`,
`ctx.members.assign(ref, { email }, role, { locale: 'uk' })`), as one of the
languages above; IAM refuses any other (`invalid_request`). IAM then:

1. writes the invitation e-mail in it, and its link carries `&locale=` so the
   accept page, which knows no invitation before its form is posted, speaks it;
2. at acceptance keeps it as the principal's (`principals.locale`), for an
   existing principal and for one the acceptance creates;
3. writes the principal's later password e-mails in it, from IAM's own
   forgot-password page or an administrator alike, and keeps it on the password
   action (`password_action_tokens.locale`), so the set-password page and its
   refusals speak it too;
4. after each sign-in of a principal with a language of its own, remembers it
   for that browser in the host-only `__Host-fabrika_locale` cookie (one year,
   `HttpOnly`, `Secure`, `SameSite=Lax`), which the next sign-in page here
   reads; a sign-in of a principal without one clears it, so a shared browser
   does not keep the previous person's.

A resend that names a language replaces the stored one; one that names none
keeps it. An invitation that names none is written in the language the
mailbox's principal already has, else the application's. Every one of these is
a hint for words: none decides a landing, an origin or an authority.

The principal's language belongs to the person on the installation, not to the
application that named it
([ADR-0077](../decisions/0077-a-person-reads-iam-in-their-own-language.md)):
once an invitation that names one is accepted, IAM's pages and e-mails for every
application speak it, including one that declares a `locale` of its own. The
most recently accepted invitation that names a language replaces the stored
one. IAM tells no application which language a person keeps, and the
forgot-password page answers alike whichever it is. A principal's language is
removed with the principal.

A page takes its language from the first of these that names one IAM speaks:

1. the person's own, as IAM stored it for the flow (the invitation's, the
   password action's, the accepting principal's, and on the account question
   the signed-in principal's);
2. a link's or a form's `?locale=`, which the links and forms IAM builds for a
   person whose language it knows carry on, its own sign-in included (the
   return from an SSO provider does not), and which an application's proxy
   writes on its sign-in bounce from the application's own language cookie
   (below);
3. the remembered cookie, which a sign-in leaves and an invitation's "sign in
   first" sets to the invitation's language;
4. the application's `locale`;
5. the browser's `Accept-Language`, by weight, each range matched by its
   primary subtag (`uk-UA` is `uk`);
6. the installation's default, `en`.

An e-mail has no request, so it takes the person's language, else the application's, else the default; a forgot-password
or sign-in e-mail to a person without a language of their own is written in the language of the page that asked for it.
An application that declares a language shows every page it showed before; only a language the person was given wins
over it. An application that serves people of several languages either names each person's on their invitation or
declares no `locale` and lets the browser choose. A stored value IAM no longer speaks counts as none.

The sign-in an application's proxy starts names the language the application
left for the browser on its own host: an application may set the host-only
`__Host-fabrika_locale` cookie (`LOCALE_COOKIE` in `@fabrika/auth-core`; `Secure`,
`Path=/`, no `Domain`, as the prefix requires) to one of the languages above,
from its server or its page (`rememberSignInLocale` of `@fabrika/app/client`
writes it from an SPA), and the proxy adds that value to IAM's login URL as
`?locale=`. A value IAM does not speak is not passed on. The proxy decides
exactly as without it, on Cloudflare and Zerops alike, and the cookie reaches
the application with its other cookies. The helper keeps the cookie for a
year, but Safari keeps a cookie a script writes for seven days at most, so a
page that wants it longer calls the helper on each visit or lets its server
write the cookie.

An invitation's "sign in first" sends the browser to the application's
address, so the answer remembers the invitation's language in IAM's own cookie
and the sign-in page the proxy's bounce opens speaks it, unless the
application's own language cookie names another; the invitation link the
person then opens again speaks theirs too. Without either cookie,
on a browser where the person has not signed in yet, that page follows the
application's or the browser's language.

An application may also word IAM's e-mails itself with `mail` in its vocabulary:
per message (`invitation`, `enrollment`, `reset`, `signIn`) and language, a one-line
subject and a plain text with `{{name}}` placeholders from a closed set per
message. The text must place `{{actionUrl}}`, the link IAM builds. IAM fills the
placeholders, sends the text as filled, and builds the HTML part itself: the
escaped text as paragraphs and its own button to the link. The checker refuses
an unknown placeholder or a text without the link, and so does the reconcile.
A `signIn` template differs: its text is an introduction of at most 1000
characters before IAM's own link and code, it fills `{{displayName}}` alone, and
it has no `html`. IAM leaves the introduction out where the application's name
makes an address in it.
IAM picks the template of the e-mail's language, the person's where it knows
one, so an application that serves people of several languages words each of
them. A message or a language without a template gets IAM's catalog wording.

A template may carry its own `html` body instead of IAM's, in a closed subset
(`mailHtmlTokens` in `@fabrika/auth-core`): text structure only, no attribute but
a link's `href`, and a link only to `{{actionUrl}}`, `{{appUrl}}` or a `mailto:`
address. IAM renders it from its tokens, never from its source, with every value
escaped. `{{appUrl}}` is built at send time from the application's first
registered return origin; a template that names it while no origin is registered
is sent in IAM's wording ([ADR-0019](../decisions/0019-portable-outbound-email.md)).

The words follow one rule (`mailTemplateProblems`), in the text and in the HTML
body, with its character references read and inline elements ignored:

- `{{actionUrl}}` stands on its own: a space, a line break or the end of the
  text on each side, no bracket, quote or full stop.
- No other address is named: no `//`, no `host.tld` with or without a scheme or
  a path, no IPv4 address. `{{appUrl}}`, also with a path after it, and an
  e-mail address of letters, digits and `._%+-` are allowed. A character that is
  not seen, or a named character reference the rule does not know, may stand
  around an e-mail address, not inside it. A full stop without a space after it reads as an
  address. The subject follows this point too.

The build and the checker refuse a template that breaks the rule and say what to
change. IAM's reconcile and Control still read a contract published with one, so
an unchanged application keeps deploying and rolling back, and IAM sends that
message in its own wording.

## Membership invitations

An application invites an address to a membership role through IAM's
`assignMember` (ADR-0012 §6). The address is verified by the invitation itself:

1. IAM stores a random token's hash with the application, the value, the role
   and the normalized mailbox, and mails a one-time link to
   `/auth/invitations/accept?app=<app>#token=…` (with `&locale=` when the
   invitation names the person's language). Repeating the invitation answers the open
   one and sends nothing. It expires after 7 days.
2. Without an email sender there are no invitations (`invitations_disabled`).
   Assigning an existing principal by id still works.
3. A `GET` renders the form without consuming anything; the page copies the
   fragment into the same-origin `POST` form. Where people sign in by e-mail, the page
   first asks IAM what the link is (`POST /auth/invitations/inspect`, which only
   reads) and names who invites where.
4. The `POST` needs an IAM session on IAM's host. Without one the page asks the
   person to sign in and open the link again, unless no principal holds the
   invited mailbox and nothing would create one (the invitation does not create
   its principal, below, and single sign-on is off or its allowlist does not
   admit the mailbox): then the page says the address has no account here and
   to ask the inviter for one, and the invitation stays open. With a session,
   IAM accepts only when the signed-in principal's mailbox is the invited one,
   checks again that the inviter can still give the role, and then marks the
   invitation accepted and writes the grant in one transaction.
5. An accepted invitation lands on the application's registered return origin.
   Without one, IAM answers its outcome page.

An invitation may name the invited person's company (`label`, at most 200
characters on one line) and a personal message (at most 1000 characters of plain
text). Both reach the e-mail, IAM's wording and an application's
`{{companyLabel}}`/`{{message}}` alike, and are escaped in its HTML part. It may
name the person (`recipientName`, at most 100 characters on one line), whom the
page of an invitation without a password greets; the account keeps its address as
its label. An IAM older than this option refuses an invitation that carries it. A
resend (`invitation.resend`) gives the open invitation a new link and a new
7 days and mails it again; the earlier link stops working.

IAM's e-mail says how the invited person accepts, as IAM can tell when it sends
(`invitationAcceptance`): press a button when the invitation creates a principal
who signs in by e-mail, choose a password when it creates one with a password,
sign in when a principal holds the mailbox or single sign-on would admit it, and
otherwise that the address has no account here yet. Only the second promises a
password. An application's own template is sent as written.

An application that invites people who have no account yet declares their role
`external` (below). Inviting a new mailbox to a role not declared external reaches
only a person an administrator, or single sign-on, gives an account.

### An invitation that creates its principal

An invitation to a role the application declares `external` (ADR-0051), for a
mailbox no principal holds, onboards a person IAM does not know. Nothing is
created when it is sent. When the mailbox's owner opens the link and accepts,
IAM answers a set-password form instead of asking them to sign in, provided the
installation enables password authentication and e-mail and the inviter can
still give the role. That form's `POST` creates the external principal, its
enabled password (same policy and verifier as enrollment), its grant, consumes
the invitation and writes the records, in one transaction, then signs the
browser in to IAM and lands it on the application, whose proxy completes the
handoff. This enrollment lives as long as the invitation, 7 days (ADR-0020).

**Where people sign in by e-mail** ([above](#signing-in-by-e-mail)) there is no password form, also when passwords
are enabled beside it. The page greets the person, says who has access ready for them and where, and its button "Enter"
does all of the above with the permission to sign in by e-mail in place of the password.

- The link opens the door once. A second press, or the link of an invitation that expired, was cancelled or replaced,
  offers a sign-in mail to the invited address instead, and signs nobody in.
- An invitation to an address with an account signs nobody in either. The page offers the sign-in mail, and IAM accepts
  the invitation when the person signs in from it, by the link or the code, after a second factor where they have one.
  When it cannot be accepted any more, they are signed in and the page says why they have no new role.
- In a browser signed in as somebody else the page offers to sign out and go on.
- Accepting with an account that exists does not give it the permission to sign in by e-mail.

For every invitation that creates its principal:

- A mailbox some principal holds keeps the sign-in-and-accept steps above. An
  invitation never sets, replaces or re-enables an existing principal's
  password, a disabled principal's included.
- A mailbox the organization names — a bootstrap admin, an exact
  `HUMAN_EMAILS` entry or a `HUMAN_EMAIL_DOMAINS` domain (`*` names nobody) — is
  never created as an external: inviting it to an external role is refused with
  `internal_mailbox`.
- Two acceptances that would create the same mailbox create one principal; the
  other person signs in with it and accepts.
- A browser signed in on IAM as anyone gets no set-password form: the page
  names the invited address and asks the person to sign out or open the link
  in another browser profile. Nothing is written and the link stays valid.
- Every acceptance, this one and a signed-in one, writes only while the
  inviter is still enabled and holds its assigning role, and the application's
  schema is at the revision its check read. A reconcile, a disable or the
  removal of the assigning grant in between makes it write nothing, and the
  invitation stays open. Removing another grant of the inviter's that supplied
  one of the role's actions is not serialized with it.

## Terminals

A terminal is a shared computer, an enrolled browser, on which an application identifies a person in its own way (a
PIN, a key fob) and IAM signs that person in
([ADR-0067](../decisions/0067-a-terminal-signs-a-person-in-on-an-application-s-word.md)).

- **Enrolment.** A person holding `iam.terminals.manage` opens `/auth/terminals/enroll` on the computer and names it.
  IAM creates a `service` principal with a `terminals` row and sets `__Host-px_terminal` on IAM's host (random, stored
  as a hash, `HttpOnly`, `SameSite=Lax`, 400 days). In the same batch it revokes the enrolling login on that browser
  and writes an audit event. The cookie is not a session: no proxy reads it, and IAM reads it only to open an
  identification.
- **Profile.** `terminals.setProfile` on `/admin/rpc` (`iam.admin`) sets the label, `sessionTtl` (1–3600 s, default
  300) and the asserters: the applications that may assert a person on the terminal, each with its **ceiling**, a list
  of action patterns. Grants on the terminal's principal (`grants.create`) are what the terminal adds.
  `terminals.list` lists terminals; `terminals.revoke` ends every session issued on one.
- **Identification.** The proxy bounces to `/auth/login` as for any sign-in. A personal login on the browser wins.
  Otherwise, with a valid terminal cookie, the application among its asserters and an identification page declared,
  IAM opens an identification (single use, two minutes, holding the handoff) and redirects to
  `<return origin><identify>?identification=<id>`. In every other case IAM shows the normal sign-in.
- **Assertion.** The application's public procedure calls `inspectIdentification`, `assertIdentity` and
  `cancelIdentification` over its membership transport, with a token whose `aud` is the application. IAM takes the
  application from the transport, never from the input: the membership transport key, or on Cloudflare the
  `props.app` that the deployer writes on the application's `IAM` binding. `assertIdentity` accepts only an active internal user. It
  consumes the identification, writes a login with `authentication_method = 'terminal_assertion'`, the terminal and
  the terminal's TTL, and no cookie, and returns IAM's completion URL, `/auth/terminals/complete?identification=<id>`.
  It carries no code.
- **Completion.** The application sends the browser to the completion URL. IAM issues the handoff code there, once and
  within a minute, only to the browser that holds the cookie of the identification's own terminal, and only while the
  asserted login is still valid. It 302s to the proxy's callback, and the proxy redeems the code with the verifier it
  set at the bounce. An application never holds a code. A proxy that receives a code without its verifier spends it.
- **What the session may do.** The token carries the person's `sub`, `amr: 'terminal_assertion'` and
  `terminal: { id, label }`. Its permissions are the person's own, narrowed by the ceiling (a person's `*` under a
  ceiling `a.read` keeps `a.read`), plus the terminal principal's, with source `terminal`. An empty ceiling, the
  default, keeps only the person's identity. The session mints only for the asserting application, never for a
  platform audience.
- **Sign-out.** The application sends the browser to its own `/__fabrika/auth/signout?redirect=<path>` (a same-origin
  `GET`). The proxy clears the session cookie and its cached token and redirects to IAM's
  `/auth/terminals/release`. IAM checks the return address against the application's return origins, revokes the
  terminal's active sessions and sends the browser back. The next request bounces and opens a new identification.
  The session TTL is the backstop when nobody signs out.
- **Throttling** guesses is the application's duty; `inspectIdentification` names the terminal to key it on. Every
  `auth_log` row of the flow carries `terminal_id` and `asserted_by`.

An application declares `terminal: { identify: '/path' }` in its vocabulary, a path that a public SPA mount serves.
Its procedures then get `ctx.terminals`, and a person's `ctx.principal.terminal` names the terminal
([Application runtime](application-runtime.md#membership-share-links-and-the-anonymous-kinds)).

## First administrator

`IAM_BOOTSTRAP_ADMINS` authorizes an email only after identity is proven. It is
not a password and does not create a principal by itself.

For a password-only installation with email, requesting recovery for one exact
configured bootstrap mailbox can create its invited principal and send the first
enrollment action. Comparison is case-insensitive over the complete mailbox; it
does not apply domain or wildcard admission rules.

Without email, the existing `FABRIKA_IAM_PROVISIONING_KEY` bearer calls the IAM
admin RPC to invite the first user and issue a manual enrollment link. The same
path is used for later manual enrollment. Fabrika does not store or print a
bootstrap password.

When the identity provider changes an administrator's address and both the old and the new one are named here, the
password stays, unlike for everyone else ([Per-user state](#per-user-state)); the other sessions and the open links end.
So name the new address before the provider changes it: the authority follows the address too.

## First machine caller

`FABRIKA_IAM_PROVISIONING_KEY` authenticates against IAM's own `/admin/*`
surface, which is not behind the proxy. It is **not** a credential for any other
service. It has no `credentials` row, so `mintFromKey` cannot resolve it, and the
proxy refuses it with `invalid_key` before the request reaches the application
behind it.

A machine that calls the control plane, Operations, or any deployed app uses an
**IAM-issued service key**: an operator (or CI, once bootstrapped) provisions one
through IAM's admin surface with the provisioning key, and the resulting `px_…`
credential is what the proxy exchanges for an access token. The local stack does
exactly this and stores the result in `.state/machine.env`.

A service key is bound to the app it was provisioned for. Provisioning it with no
`app` makes it cross-app, which is the right choice for an operator credential
that drives several planes and the wrong one for an integration that needs only
one. A cross-app grant reaches only the installation's own services (IAM, the
console, Operations): a token for an application `<app>@<env>` carries the grants
of that id and nothing else, and neither does the bootstrap `admin`
([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md) rule 6).

A service key's permissions are the grants of its service principal, and IAM reads them at every token exchange. To
change what a key may do, an installation administrator adds, edits or removes a grant on the key's page in the console
(Access → Credentials → the key), or calls `grants.create`, `grants.update` and `grants.delete` on its principal. An edit
changes the grant's role or actions, scope and expiry in place, keeps its app, and is audited as `iam.grant.update` with
the values before and after. The key keeps its secret, so nothing is redistributed. The same rules apply as at
provisioning: a registered app, a known role or catalog actions, and no wildcard at a contract application. A user
administrator cannot do this
([ADR-0058](../decisions/0058-user-administration-is-grantable-on-its-own.md) section 4). The change applies at the
key's next exchange. A caller that already holds a token, the proxy's cached one included, keeps the old permissions
until that token expires, at most five minutes. A grant at an app other than the one the key is bound to never reaches
its token, so the console offers only that app.

See [ADR-0020](../decisions/0020-compose-human-authentication-methods.md) for the
decision and rejected mode/temporary-password alternatives.
