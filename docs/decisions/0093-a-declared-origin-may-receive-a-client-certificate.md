---
id: 0093
title: A declared origin may receive the application's client certificate
status: proposed
date: 2026-12-01
---

# 0093: A declared origin may receive the application's client certificate

## Context

A site's `egress` names the HTTPS origins its code calls, and a guard on the global `fetch` refuses every other origin
while the handler runs ([ADR-0012](0012-fabrika-app-runtime.md) §15, [ADR-0075](0075-a-cron-job-may-reach-the-public-web.md)).
The guard admits a request by its URL. Bun's `fetch` takes fields of its own beside the Fetch standard's: `unix` and
`proxy` send the request somewhere other than its URL, and `tls` decides how the server is trusted
(`rejectUnauthorized`, `checkServerIdentity`, `ca`) and which server name is checked and sent (`serverName`). Any of
them would let a request the guard admitted go elsewhere, or trust a server the URL does not name. A security review
therefore made the guard pass only the standard fields of an admitted request, and drop the rest silently.

That also dropped the one thing `tls` is legitimately for in an application: a client certificate. Some partners (a
bank's or an authority's API, a B2B integration) authenticate the caller by mutual TLS and refuse a request without
one. Since the hardening, an application that must present a certificate to such a partner cannot: the guard removes
`tls.cert` and `tls.key`, the handshake fails, and the handler sees only the partner's refusal, with nothing saying why.

The forces:

- **The certificate is a credential.** Whoever holds its key is the application to the partner. It must not sit in
  code or in the contract, must never appear in a log or a report, and must reach no origin but the one it is for.
- **The server is still to be checked.** A client certificate is no reason to relax the check of the partner's
  certificate; mutual TLS checks both sides.
- **The approver.** Presenting a credential to an outside party is a reach of its own, wider than calling the origin:
  the partner then acts on the application's authority, under whatever it granted that certificate.
- **The runtimes differ.** Bun's `fetch` takes a certificate per request (`tls.cert`, `tls.key`, `tls.passphrase`,
  `tls.ca`). A Worker's `fetch` takes none; Cloudflare presents one only through an mTLS certificate binding, which
  the framework does not provision.
- **Connection reuse.** Bun pools connections; a connection made with a certificate must not serve a request that
  should go without one, nor the reverse.
- **The protocol.** The contract artifact is protocol between the application and the platform
  ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)); a new field must be optional and absent
  unless declared, so every existing digest stays.

## Decision

We will let a site declare, beside `egress`, the client certificate it presents to an exact origin of that list, by the
application variables that hold it, and the guard alone will attach it.

1. **Declaration.** `clientCertificates: { '<origin>': { cert, key, passphrase?, ca? } }` on a credentialed procedure,
   a webhook or a job. A key is an exact origin the site's own `egress` list names: never a pattern, never beside
   `egress: 'public'`. Each value is the name of an application variable (`[A-Z][A-Z0-9_]*`, never `FABRIKA_*`, one
   variable per field), never the PEM. No other field exists: there is no way to declare `rejectUnauthorized`,
   `checkServerIdentity` or `serverName`. The build refuses a key or passphrase variable whose name does not read as a
   secret, since the runtime scrubs an application variable from reports and logs by its name. The artifact records
   the names under the site (`declared[site].clientCertificates`), absent unless declared; the artifact parser checks
   each origin against the site's `egress` again.
2. **Where the key comes from.** The application's own secrets: the operator sets the variables on the environment, as
   for any secret the application reads. `boot` reads each named variable once from the application's environment and
   refuses to start when one is not set or when a `cert`, `key` or `ca` holds no PEM block; a problem names the
   variable, never its value. The handler never sees the key through the framework and never passes it to `fetch`.
3. **What the guard sends.** A hop whose origin has a certificate carries Bun's `tls` with the declared `cert`, `key`,
   `passphrase` and `ca`, `rejectUnauthorized: true` (set explicitly, so `NODE_TLS_REJECT_UNAUTHORIZED` cannot turn it
   off) and `serverName` the origin's own host (none for an IP literal); it takes no pooled connection
   (`keepalive: false`) and sends no `Host` header the handler set, so the request names that origin and no other
   virtual host behind its address. A hop to any other origin, a redirect included, goes without the certificate.
   A declared `ca` replaces the default roots for that origin, for a partner whose certificate chains to its own CA.
4. **What a handler may not send.** A `fetch` inside a site's scope that passes `tls`, `proxy` or `unix` is refused
   (`capability_refused: refused_transport`) under any egress, and nothing is sent. It was dropped before; a refusal
   says at once what a silent drop hid. Other non-standard fields are still dropped.
5. **Runtimes.** The runtime adapter says whether its `fetch` presents a client certificate
   (`presentsClientCertificates`): the Bun adapter and the test kit do, a Worker does not, and an application that
   declares one does not boot there.
6. **Approval.** The approval diff shows each certificate as its own line beside the origin's line, with closer review,
   naming the variables it is read from. The same variables again are no change; other variables for the same origin
   show again, as a different credential; a dropped certificate narrows.

## Consequences

- An application can integrate with a partner that requires mutual TLS on Bun (Zerops), without the key in its code,
  its contract or its logs, and the approver sees which origin receives which credential.
- The guard's rule stays simple: a handler sets no transport, the guard sets all of it. A handler that passed `tls`,
  `proxy` or `unix` before this change now fails loudly instead of being sent without them; for `proxy` and `unix` the
  request then also goes nowhere instead of to the URL, which is what the guard always meant.
- Every hop to a certificate's origin makes a new TLS connection. A partner that needs high request rates over mutual
  TLS pays a handshake per request; reuse would need a pool keyed by certificate, which Bun does not offer per request.
- A Cloudflare application cannot present a client certificate. Supporting it means provisioning a Cloudflare mTLS
  certificate binding per environment and routing the origin's requests through it; that is a provider feature for
  when an application on Cloudflare needs it.
- The certificate's lifetime is the operator's: rotating it is setting the variables and restarting; an expired one
  fails at the partner's handshake. The framework does not watch expiry.
- The artifact gains an optional field and the format stays 2. A contract without it keeps its digest. An existing
  installation needs no step: no generated file, managed variable or provider state changes; the operator sets the new
  application variables only for an application that declares a certificate.
- The refusal catalog gains `refused_transport`.
- A declared `ca` exists only beside a `cert` and a `key`. A partner with a private CA that requires no client
  certificate had `tls.ca` before the hardening and has no route now; declaring a CA alone for an origin is the
  extension when one needs it.
- Only a hop that presents a certificate sets `rejectUnauthorized: true` itself. A plain declared hop and a pinned
  public egress hop still follow `NODE_TLS_REJECT_UNAUTHORIZED` from the process environment, as before this decision;
  setting it on every hop is a follow-up of its own.

## Alternatives considered

- **Let the handler pass `tls` and filter it.** The guard would accept `tls.cert`, `tls.key`, `tls.passphrase` and
  `tls.ca` from the handler's `init` for a declared origin and drop or refuse every other `tls` field. It needs no new
  declaration, but the key then passes through handler code on every call, the approver cannot see which origin
  receives a credential, and any code in the handler could send the same certificate to another declared origin.
  Declaring it ties one credential to one origin, in the contract the approver reviews.
- **Put the certificate in the `egress` entry** (`egress: [{ origin, clientCertificate }]`). It keeps the two
  together, but changes the type of every `egress` reader (the build, the artifact parser, the checker, the approval
  diff, the canonical form) for a rare case. A separate field leaves `egress` as it is and is absent unless declared.
- **Keep dropping `tls` and point such an application at a proxy.** A sidecar that terminates mutual TLS would hold the
  key outside the application, but it is a second service per application to deploy and secure, and the guard would
  still need to reach it over a declared origin. It is no simpler for the one integration that needs it.
- **Refuse only the dangerous `tls` fields** (`rejectUnauthorized: false`, `checkServerIdentity`, another
  `serverName`). An allowlist of what the guard sets is easier to keep right than a denylist of what a handler may not
  set, as Bun adds options.
