---
id: 345
title: MCP tools behind the AWS, Azure and GCP proxies
blocked-by: []
---

# 345: MCP tools behind the AWS, Azure and GCP proxies

**Summary.** `apps.environments.setMcp` is a 409 on AWS, Azure and GCP, because Control cannot tell whether a namespace's
pinned proxy image reads the tools in its manifest.

## Problem

An application on these providers declares MCP tools ([ADR-0109](../decisions/0109-declared-procedures-are-mcp-tools-the-proxy-serves.md)),
its approval shows them, and no environment serves them. A namespace proxy parses its manifest strictly, so an image older
than the field would refuse the whole manifest. Zerops reads a marker in the pinned descriptor
(`FABRIKA_PROXY_MANIFEST_MCP`); the other three pin an image and record nothing about what it parses. Suspension has the
same gap: none of the three has `assertSuspendable`.

## Approach / acceptance

Record with the pinned image what its proxy parses (a label of the image, or the release it was built from), and use it for
both `assertSuspendable` and `assertServesTools`. Then write `mcp` into the entry as
`packages/provider-zerops/src/namespace/manifest.ts` does.

Acceptance: turning tools on in an environment on each provider serves them once the proxy runs, and a namespace pinned to
an older image is refused, naming the re-pin.

## Touch points

- `packages/provider-aws/`, `packages/provider-azure/`, `packages/provider-gcp/` (the namespace manifest and its capabilities)
- `packages/provider-contract/src/control.ts`
