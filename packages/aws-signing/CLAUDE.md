# @fabrika/aws-signing

How fabrika signs a request to AWS without an SDK ([ADR-0081](../../docs/decisions/0081-the-aws-provider-calls-aws-without-the-sdk.md)).
Assumes the root CLAUDE.md. Public, because `@fabrika/email`'s SES adapter signs with it, and a public package depends
on no private one; `@fabrika/provider-aws` and `@fabrika/platform-node` use it too. Runtime-neutral: Web Crypto and
`fetch` only, so it runs on Bun and in a Worker. It depends on nothing.

```bash
bun run typecheck
bun test
```

| Module                     | What it owns                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sigv4.ts`                 | `signRequest`: Signature Version 4 header signing of a request to one regional endpoint, and `presignGet` and `presignPut`, S3's presigned read and write in the query. It refuses what it would have to encode or normalize (a path outside the unreserved characters), a repeated header, a line break, a header it sets itself, and an `http:` origin without `allowInsecureOrigin`. |
| `container-credentials.ts` | `containerCredentials`: an ECS task role's short-lived credentials from the container credentials endpoint (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`), refreshed before they expire, no redirect followed, the answer bounded; `isContainerCredentialsPath`, the only path form appended to the endpoint's origin. Its tests are `platform-node`'s, which re-exports it.                |

## Invariants

- **The signer is security-critical.** `__tests__/sigv4.test.ts` pins it to AWS's published Signature Version 4 test
  vectors (their license beside it); a change that moves a known answer is wrong, not the vector. A change to either
  module is reviewed as security-critical code.
- **No error quotes a secret.** Nothing here puts a header value, a body, a signature, a credential or the
  credentials endpoint's path into an error or a log line.
- **No dependency.** Not `zod`, not an `@aws-sdk/*` package.
