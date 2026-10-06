---
id: 0051
title: Trust exact managed CIMD endpoints
status: accepted
date: 2026-10-02
amends: 0049
---

# 0051 — Trust exact managed CIMD endpoints

## Context

[ADR-0049](0049-host-a-bounded-builder-through-iam-and-control.md), committed in `dbe13da`, requires
managed ChatGPT/Claude metadata fetches to refuse private destinations and redirects. IAM implementation
encountered a boundary the portable fetch contract cannot prove: the network address actually selected
by DNS resolution is not exposed as a portable, enforceable public-only destination constraint.

The user approved a narrower managed-client trust model. The operator selects exact known HTTPS
Client ID Metadata Document (CIMD) URLs and trusts those endpoints, including their DNS authority.
This resolves the managed-client implementation blocker without claiming generic URL-fetch safety.

## Decision

We will fetch CIMD only from exact operator-configured HTTPS ChatGPT/Claude metadata URLs. This
supersedes **only ADR-0049 Decision 2's private-destination refusal requirement for this bounded
managed-client version**. Its redirect refusal, byte/time limits, validated metadata/cache lifetime,
exact callback restrictions and remaining IAM/proxy/delegation requirements still apply.

1. **Resolve a managed registration before any fetch.** Match the supplied client identity against an
   exact configured ChatGPT or Claude entry. Reject an unregistered identity before network access.
   Fetch the stored operator URL, never an arbitrary request-provided client URL. No prefix, wildcard,
   hostname-only or metadata-provided URL can expand the configured endpoint set.
2. **Trust the configured endpoint and its DNS authority.** Each configured metadata URL must be
   HTTPS. The operator explicitly trusts that endpoint's DNS resolution and service ownership. This
   version does not enforce or claim public-only DNS/address selection, DNS-rebinding protection or a
   general SSRF-safe outbound fetch layer. Exact registration restricts who can choose the endpoint;
   it is not proof of the address reached by the runtime.
3. **Refuse redirects rather than following them.** Fetch with `redirect: 'manual'` and reject redirect
   responses. A redirect cannot select another endpoint, even another configured URL. Preserve
   explicit response byte and deadline limits; metadata fetch/validation failures deny issuance.
4. **Keep metadata and callbacks bounded.** Validate the returned document against the managed
   identity, supported OAuth profile and operator-approved exact callback allowlist. Metadata cannot
   enlarge that allowlist. Preserve bounded caching and existing resource/PKCE/consent checks. Before
   operator configuration and real-client acceptance, look up each client's current official CIMD,
   callback and OAuth requirements; fixtures alone do not establish interoperability.
5. **Do not enable arbitrary clients or DCR.** There is no arbitrary CIMD retrieval or dynamic client
   registration (DCR). Supporting generic clients requires a separately approved future egress layer
   with an enforceable network-destination contract before broadening the registration boundary.

**Invariant: an unregistered client identity causes no CIMD fetch, and a managed fetch uses only its
exact operator-configured HTTPS URL without following redirects.**

**Invariant: this managed version trusts the configured endpoint's DNS authority; it must not be
described as enforcing public-only DNS resolution or generic SSRF-safe egress.**

## Consequences

IAM can implement the approved managed-client workflow with its existing portable fetch and dependency
boundaries. The operator owns the endpoint/DNS trust choice and must keep managed registrations and
callbacks current. This decision resolves an architectural prerequisite; it does not certify the IAM
implementation, contract review fixes or real ChatGPT/Claude behavior.

The [active sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md) requires a
no-fetch witness for unregistered identities and redirect/body/deadline/metadata negative witnesses.
[Backlog 92](../backlog/92-verify-hosted-builder-on-real-infrastructure.md) records current official
client-document lookup and real-client acceptance separately. Public-only DNS enforcement is not a
gate for this bounded version; generic-client egress remains outside it.

## Alternatives considered

- **Require public-only DNS enforcement through portable fetch.** The current contract cannot prove
  which resolved address the runtime reaches. It would preserve the blocker while advertising an
  unsupported guarantee. A future approved egress layer can own that stronger boundary.
- **Fetch any client-supplied HTTPS CIMD URL.** Broader interoperability, but lets unregistered callers
  choose outbound destinations. The approved scope is exact operator-managed clients only.
- **Follow redirects from an approved endpoint.** Accommodates endpoint moves, but grants the remote
  response authority to choose another destination. Require an explicit operator registration change.
