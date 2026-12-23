---
id: 334
title: A scheduled backup that leaves the application writable
blocked-by: []
---

# 334 — A scheduled backup that leaves the application writable

**Summary.** No backup of an application on Cloudflare runs on a schedule, because taking one stops every write. Bring
the daily backup back once it can be taken while the application keeps writing.

## Problem

A dump needs an object that writes nothing ([ADR-0070](../decisions/0070-data-protection-of-an-application-environment-on-cloudflare.md)
§2), so a `backup` operation holds the environment `read-only` for the whole export, and the export grows with the
database: 28 minutes for 2.6 GB. Control therefore starts none by itself (§8). What is left is Cloudflare's 30-day
point-in-time recovery, which is lost with the object, and the backups a person starts.

## Approach / acceptance

- A daily backup runs again in every environment that has not opted out (`app_env_backup_schedules` keeps the choice),
  and the console, `fleet.list` and the CLI say so.
- An application that writes during the whole backup sees no refused write, at any database size.
- The backup is one consistent state, and it is proven by a restore of it.
- A backup that did not finish, or is incomplete, is noticed and reported.

## Touch points

`packages/control/src/backups.ts`, `packages/control/src/data-operations.ts`, ADR-0070 §2, §7 and §8.
