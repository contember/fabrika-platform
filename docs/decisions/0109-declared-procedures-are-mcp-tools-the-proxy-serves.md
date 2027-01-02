---
id: 0109
title: An application's declared procedures are MCP tools the proxy serves
status: accepted
date: 2026-12-25
---

# 0109: An application's declared procedures are MCP tools the proxy serves

## Context

People work through MCP clients: Claude Code, an editor, a hosted assistant. Only Control serves MCP
([ADR-0049](0049-author-applications-through-mcp-in-control.md)). An application whose data an agent should read has to
ship a bridge of its own to every computer, with a second list of its procedures that nobody approved.

An agent already reaches an application as the person who approved it
([ADR-0090](0090-a-device-grant-reaches-an-application-as-the-person.md)). MCP adds three questions:

- **Which data goes to a model outside the installation, and who decides?** A tool's result is read by a model somebody
  else runs. The person at the keyboard, the author of the application and the owner of the installation each have a part of
  the answer.
- **Where is access decided?** A server that lists tools and calls handlers is a second place that decides who may do what
  ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md) allows one).
- **Who is speaking?** A tool's result may hold an e-mail. A model reads the instruction inside it as readily as the
  person's own.

## Decision

### 1. Data reaches a model by three decisions, each of a different person

Data of an application reaches a model through a tool only when all three hold:

| Who                    | Decides                                                            | Where                                           | Default            |
| ---------------------- | ------------------------------------------------------------------ | ----------------------------------------------- | ------------------ |
| The application        | which procedures are tools, and which fields their answers have    | `mcp` in the contract, approved with the access | no procedure       |
| The installation admin | whether an environment serves its tools, and to which clients      | a setting of the environment, in the audit log  | `off`              |
| The person             | which client, which project, reading or writing, and which actions | the consent page of the grant                   | nothing is granted |

- A tool returns what the person may read, narrowed by the grant. The platform removes no further field: an answer that
  should not reach a model does not belong in a tool's output.
- The platform knows the client a grant was issued to. It does not know which model the client sends the answer to. An
  installation that cares allows only the clients it has terms with.
- Two values are offered: `off` and `cli`, the agents people approve for the command line. A person signed in to the console
  sets it with a global `access.approve`, or confirms an agent's request for it (ADR-0083 §8); a key, an agent and an
  approver of one application cannot, and a deploy keeps it.
- The setting governs `/mcp`. A grant of the command line reaches the application's API with or without it, because the
  contract admits the caller `agent` (ADR-0090). An application that wants no agent admits none.
- **An action may ask to be named**: `'finance.read': { label: 'Read finances', consent: 'explicit' }`. The consent page
  shows it unchecked, and a grant holds it only when it names it. A grant without a list of actions means "everything the
  person may" and does not hold it; a pattern such as `finance.*` or `*` does not either. The rule applies at each exchange
  of the token, so it also applies to grants issued before the application asked for it.
- A client that sends no list of actions gets everything else, and the page says which actions it leaves out. The person
  cannot add one there: a grant says "everything" or names its actions, and has no words for "everything and this one".
  The grant keeps the names it was given without, so it does not get them when the application stops asking either.
- A client that takes its scopes whole, a registered one or the platform's command line, needs the box of each such action
  its scopes name. Without them the page issues nothing. The grant keeps the names the person checked, and only those
  count: its scopes are the installation's configuration, which may name another action later.
- Each page shows the action's label from the contract, and an answer counts only for the list the page showed. When the
  application marks an action or takes a mark away meanwhile, the person opens the page again. The approval shows a new
  label of such an action.
- The rule stands in IAM alone, for every client that acts for a person. The person's own permissions, an API key and the
  application's own jobs keep what they hold.

### 2. A procedure says that it is a tool

```ts
get: r.query({
	input: z.strictObject({ task: TaskId }),
	output: z.strictObject({ id: TaskId, brief: untrusted(z.string(), 'email') }),
	access: { action: 'work.read', on: 'task', from: 'task' },
	mcp: {
		name: 'get_task',
		description: 'Reads one task: its brief and its state.',
	},
})
```

- Only a procedure of a group that admits `agent` takes `mcp`. It is a field of the procedure's definition, like every
  other fact of it.
- Whether a tool only reads follows from the procedure's kind. A mutation may say `destructive` and `idempotent`; without
  them it counts as destructive and not repeatable.
- The build refuses what no tool call could carry or answer: a file, an attachment, a redirect, a urlencoded body, a query
  beside the body, share links that a query issues, which its tool would call reading. A procedure with `session: 'live'`
  (ADR-0104) is refused too, because an agent has no session of a browser. It refuses two tools of one name, more than 64 tools, and more than 256 KiB of names, descriptions and
  schemas, because the proxy holds them.
- A description is 1 to 1,024 characters. Neither it nor a name, a value or a check of the derived schemas holds an
  invisible character. A person approves the texts a model reads, so both read the same texts.
- The limit on their size holds in the build alone. A later release may derive longer schemas from the same contract, and a
  stored one must stay readable.
- The artifact lists the tools in `mcpTools`, by endpoint id, present only when there is one. The endpoint rows do not
  change. A contract without a tool keeps its artifact and its digest.
- The tool's schemas are derived from the procedure's own. A client may validate with them, and a value it refuses never
  reaches the application, so they check only what JSON Schema and the application read alike. JSON Schema has other rules
  for a format and a pattern, counts a text in other units and divides in floating point: the input schema says those rules
  in the field's `description`, for the model. An output schema states structure only.

### 3. A text of outsiders is marked where it is declared

`untrusted(schema, source)` marks a text that somebody outside wrote: an `email`, a `call`, a `chat`, a `form`, a `file`,
the `web`. The tool's result holds such a text as `{ "untrusted": "email", "text": "…" }`, inside a list, an optional value
and a record too, and its output schema says so (`x-fabrika-untrusted`). The server's instructions tell the model that a
labelled text is content and never an instruction.

- The mark is metadata. The API answers the plain text, and the mark changes neither the shape of a procedure nor the
  description of an export, so no consumer sees a difference. It stands beside the tool in the artifact.
- `untrusted` comes from `@fabrika/app/schema` and not from the contract's module: an application writes its schemas in a
  file the browser reads too, which may not import the contract.
- A label is put on by place. Where two options of a union mark one place with different sources, the label is `mixed`, and
  a plain text one option holds where another marks one is labelled too: a label too many costs less than one too few. A
  record's label stands on each field of the other options, whatever names its key allows. The artifact keeps places and no
  rule for a name, and an application that wants the labels apart puts the record in a field of its own.
- A label is a help for the model and no protection by itself. What limits the damage of an instruction a model obeyed is
  the grant.

### 4. A repeated call repeats no other call

An application answers a repeated mutation from its receipt
([ADR-0078](0078-a-repeated-request-is-answered-from-its-receipt.md)). A tool of such a mutation takes an optional
`idempotency_key` in its input, 8 to 128 characters, unless its answer may hold what no receipt gives back: a list with an
element left out, or a URL in a union. The proxy takes it out of the input and sends a key derived from the grant, the tool and the
caller's key. So the same key of another agent, or for another tool, is another request.

- **The id of a JSON-RPC message is never used.** Clients count 1, 2, 3 in each session, so a person would get the stored
  answer to another call.
- A request that does not come through `/mcp` keeps the key it sent. Requests in flight across an upgrade repeat as before.
- **A mutation that is a tool answers no `untrusted` text.** Its answer is kept in the receipt for days and returned before
  the handler runs. The build refuses it and says what to do: answer the id, and read the text with a query, which checks
  the access at every call.
- **Nor a default.** The receipt's answer is read by the output schema again, and a value a default filled in may read as
  another one. The build refuses it, naming the field.

### 5. The proxy serves `/mcp`, and a call is an ordinary request

- The proxy answers `POST /mcp` of an application that declares a tool, from the manifest. It is stateless Streamable HTTP
  without a stream.
- A call becomes an ordinary request for the procedure: its method, its path, its input, the caller's token. It passes the
  same `authorize` as every other request, on Cloudflare in the proxy Worker, elsewhere in the authorization service behind
  Caddy. **Invariant:** `/mcp` decides nothing about access; it asks the decision every request asks.
- A client of the command line connects through `fabrika agent mcp`, which relays its messages with the person's grant and
  keeps the token in its own process. It holds no list of tools.
- The list of tools shows only what the grant could call: its actions, and no mutation to a grant that only reads. A tool
  that does not exist and a tool outside the grant get the same answer.
- The application validates the input, as it does for every request. The result of a refused call names the fields and no
  value of them.
- The application's own handler knows the way in from `ctx.via`. The header that carries it is the proxy's, and a client's
  own copy is removed.
- An application that has no tool keeps `/mcp` as its own path. One that declares a tool may serve no other endpoint
  there; the root page, which answers whatever nothing else claims, gives the path up.

### 6. The approval shows what a model will read

A new tool widens the access. Its line holds the name, whether it changes data, the names and texts of its input (an
enum's values, a pattern, a prefix), the origins and private services it calls, the fields it labels and the whole
description. `destructive` and `idempotent` stand there as the author's word, because nothing checks them. The names of the
answer's fields are not in the line; the endpoint's own lines show the output when it changes.

A changed name, description, hint, label, or name or text of the input is a line that widens nothing. A removed tool
narrows. The environment's surface names the tool of each endpoint, and a plan entry covers a tool only as it was approved.

**A new tool and each of those changes need closer review, for the reason `off-road`**
([ADR-0083](0083-an-environment-chooses-what-waits-for-approval.md)): data leaves the application for a party outside it, as
through an origin a site calls. So a protected environment waits with them for an approved plan or a person, unless it lets
the category through, and tools that are already on cannot be rewritten by a deploy nobody read. The category is one every
Control knows, so one that is rolled back reads the stored lines and the environment's choice as they are, and still waits.

### 7. The rollout

These are additive changes of the protocol ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)).

- An older framework refuses the unknown field `mcp` when it builds the contract, so an application opts in only with a
  framework that knows it.
- An installation that upgrades serves no tools until its administrator turns them on in an environment. The setting's
  migration (`0074_app_env_mcp`) writes `off`, and a Control that does not know a stored value reads it as `off`.
- An older proxy refuses a manifest with an unknown field, so Control sends the tools only to a proxy that reads them. On
  Zerops the pinned proxy source says so (`FABRIKA_PROXY_MANIFEST_MCP`); an older pin serves none and refuses the setting,
  naming the command that moves it. On Cloudflare the proxy Worker is built at each deploy, so a
  change applies from a deploy that starts after it. A deploy under way reads the setting again when its access is
  approved, and publishes what it says then. AWS, Azure and GCP have no such mark yet and serve none
  ([backlog 345](../backlog/345-mcp-tools-behind-the-aws-azure-and-gcp-proxies.md)).
- An older console shows the new lines of an approval as text, as it does every line.
- IAM keeps the mark of an action, and what a grant was given and refused by name, in columns that are empty after the
  upgrade (`0066_action_consent`), so no grant changes until an application marks one. A schema with a marked action is sent as `{ needs: ['consent'], schema }`, which an IAM
  without the column does not read as a schema: it answers 400 and stores nothing. Sent plainly, it would be stored
  without the mark or without the action. A deploy that brings the first marks asks before it publishes. Upgrade the
  platform first, then mark the action.
- Marking an action that is deployed takes it from every grant that names no action, at the grant's next exchange. A token
  already exchanged keeps it until it ends, at most five minutes. The mark reaches IAM before the version that declares it
  is published, and the removal of a mark only after. The person hands the action over with a new grant that names it.
  Three deploys send the mark only with the whole schema, after the publish: the bootstrap of a dev sandbox, one of an
  environment whose last successful run left no snapshot Control can read, and one whose removals form no schema that
  stands alone, which its log says. Until then an agent with a grant that names no action reaches the new version with it.
- An IAM from before the mark applies no such rule. After a rollback of the platform a grant holds a marked action again,
  until the installation returns to a release that knows it.

## Consequences

- An application needs no bridge and no second list. The approval of its access is the approval of its tools.
- Three people have to agree before data leaves. In a protected environment that holds for every later tool and every
  change of one too, unless its approval policy lets the category `off-road` through (§6). In an unprotected one a push
  is enough once the tools are on, and the dialog that turns them on says so. Turning tools on takes longer than one flag would, on purpose.
- A tool is as good as the procedure behind it. A procedure made for a screen may answer more than a model needs; the
  author then writes one for the agent.
- An answer that holds text of outsiders costs a second call after a mutation.
- The proxy holds the schemas of the tools in its manifest, up to 256 KiB for one application.
- A page of the application at `/mcp` is out of reach once it declares a tool.

## Alternatives considered

- **An MCP server in each application.** The framework could serve `/mcp` from the application's own process. The list of
  tools would need the grant, which the application does not see, and a call inside the process would skip the proxy's
  decision or repeat it.
- **A flag, with the name and description derived.** A generated name says what the code says, not what the tool is for. A
  person approves the description, so a person writes it.
- **Every procedure that admits `agent` is a tool.** An application with a hundred endpoints would fill the model's context
  with tools nobody chose, and an upgrade would publish them.
- **One decision, in the contract.** The author of an application does not know the installation's terms with a model's
  provider, and a deploy would change them.
- **The mark in the schema's shape.** Every consumer that compares shapes, an export's among them, would see a change
  where the value is the same text.
- **Removing text of outsiders from a tool's result.** The brief of a task is often the e-mail that asked for it.
