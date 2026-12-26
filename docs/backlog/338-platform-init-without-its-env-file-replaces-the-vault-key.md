---
id: 338
title: platform init without its env file replaces the vault key
blocked-by: []
---

# 338 — `platform init` without its env file replaces the vault key

**Summary.** On an existing Cloudflare installation, `platform init` run without the installer env file generates a new
vault key and writes it over the one in use. It should refuse. Severity: high, because the loss may be final. Effort: S.

## Problem

`init` keeps every key it generates in the installer env file and reuses it on the next run. Where that file is missing
(another machine, a lost disk), `ensureVaultKey` (`packages/provider-cloudflare/src/installation/init.ts`) finds no key
and generates one. The run writes it to the account's GitHub Environment as `FABRIKA_CONTROL_VAULT_KEY` and dispatches
the workflow.

From that deploy on, Control cannot read any secret it encrypted under the old key. GitHub does not give the old value
back, so without another copy of the key those secrets are lost. IAM's data key and signing keys are replaced the same
way: two-step sign-in then opens nothing sealed before, and sessions end.

Today only the documentation warns of it ([release process](../reference/release-process.md#deployment-boundary)).

## Approach / acceptance

GitHub lists the names of an Environment's secrets without their values (`gh secret list --env`). Before it generates or
writes anything, `init` reads that list. When it holds `FABRIKA_CONTROL_VAULT_KEY` and neither the env file nor the run's
own environment names the key, the run stops, prints the path of the env file it looked for, and says to restore the file
or to name the key.

- Without the env file, against an Environment that holds the key: refused, nothing written to GitHub, no workflow run.
- With the env file, or with the key in the run's environment: as now.
- A new installation, whose Environment is missing or holds no such secret: the keys are generated as now.
- A list that cannot be read stops the run. It does not count as an empty one.

## Touch points

`packages/provider-cloudflare/src/installation/init.ts`, `packages/installation-init/src/environment.ts`,
`packages/provider-cloudflare/src/installation/__tests__/init-env.test.ts`, `docs/reference/release-process.md`.

<!-- Origin: review of the change that documented a repeated `platform init` for required sign-in claims. -->
