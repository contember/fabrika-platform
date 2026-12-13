---
id: 0100
title: An application exposes feeds and intakes to a static site
status: proposed
date: 2026-12-13
---

# 0100: An application exposes feeds and intakes to a static site

## Context

A client's public website and its internal system have different homes. The website is a static site built and hosted
elsewhere (Nua Site is the case in view: an Astro site in a git repository, built and served by its own host). The
internal system is a Fabrika application. Some of the application's data belongs on the website (an events calendar,
opening hours, a product list), and some visitor actions on the website belong in the application (a contact form, a
reservation). The data and the rules stay in the application; the site only shows and submits.

The platform already has every primitive this needs, and none is new here:

- a public procedure that runs as its own workload and holds only declared actions
  ([ADR-0063](0063-a-public-procedure-runs-as-its-own-workload.md));
- the HTTP shape: a public `GET` query with `cache`, a literal `path`, `urlencoded` and `multipart/form-data` bodies,
  `redirect({ origins })` (`reference/application-runtime.md`, The HTTP shape);
- callers on another origin: `admission.origins` `'listed'` or `'any'`, CORS answered by the proxy
  ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md));
- admission for anonymous writes: rate buckets, a challenge, the honeypot helper, body limits;
- signed tokens for links in e-mails and status pages; kicks ([ADR-0060](0060-a-handler-kicks-a-declared-job-after-its-commit.md));
  jobs that reach the public web ([ADR-0075](0075-a-cron-job-may-reach-the-public-web.md)); outbound e-mail
  ([ADR-0019](0019-portable-outbound-email.md)).

What is missing is an agreed shape. Without one every application invents its own paths and payloads, a site
component cannot be written once, an agent placing a piece on a page must read the application's code, and nothing
says how the site learns that data changed.

## Decision

1. **A feed is a public `GET` query at `/site/v1/<feed>`.** Its output carries `version` and only what a site shows. It
   declares `cache: { maxAgeSeconds }` (30 to 300 s), a `perEndpoint` rate ceiling, and `admission.origins`. A feed is a
   public API to sites the application does not control: it changes additively, and a breaking change is a new path
   (`/site/v2/<feed>`).
2. **An intake is a public mutation at `/site/v1/<intake>`.** It takes a `urlencoded` body (`multipart/form-data` with
   files), declares `admission.origins: 'listed'`, keeps the default rate buckets and the honeypot, and declares a
   challenge. It answers either `redirect({ origins })` to a page of a listed site (a plain form that works without
   JavaScript) or a small JSON result for a site that submits with `fetch`.
3. **A visitor's follow-up goes through a signed token, never a bare id**: a confirm or cancel link in an e-mail (a
   public `GET` mutation with a required `signedToken`), a status page that reads its token from the URL.
4. **A decision that needs locks runs in a job.** An intake inserts a request and kicks a job; the job allocates
   (capacity, uniqueness), writes the outcome and sends the e-mail. A public handler only counts and inserts, and on
   Postgres two requests can both pass a count.
5. **The application tells the site host when published data changes.** A mutation that changes feed data marks the
   feed dirty; a cron job calls the site host's rebuild hook once per period when something is dirty. The job declares
   `egress` to that host, the hook's credential is an application secret, and the call sets `redirect: 'manual'`.
6. **An application that exposes anything answers `GET /site/v1`**, a public query listing its feeds and intakes:
   name, path, JSON Schema of input and output, the fields a form sends, the challenge action, the origins kind. A site
   editor or an agent reads it to place a piece on a page without reading the application.
7. **This is framework API, not platform protocol.** Nothing changes in the proxy, IAM, the manifest rows or the
   contract artifact. A helper in `@fabrika/app` that generates feeds, intakes and the `/site/v1` listing may follow,
   with the usual migration guide for a minor release ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)).

**Invariant:** everything a site reads or writes is a procedure the operator approved; no table is public by default.

## Consequences

- One site component per feed kind and one form adapter serve every application; an agent can place a piece from the
  `/site/v1` listing alone.
- The approval diff ([ADR-0050](0050-approved-access.md)) shows each feed and intake and its origins, so "what is
  public" is reviewed like any access change.
- An application that publishes a feed owns a public API: its output may not break while a site reads it.
- On Zerops the per-client bucket counts every visitor as one client until the balancer forwards the client address
  (backlog 05); the challenge is the defense there.
- A public query has no rate bucket by default and every answer costs the application a read; the `perEndpoint`
  ceiling bounds it. Whether the Cloudflare edge caches feed answers is not verified.
- The application holds a credential of the site host (the rebuild hook) as a secret.
- **Rollout on an existing installation:** none. No generated file, environment variable or provider state changes; an
  application adopts the shape when it adds a feed or an intake.

## Alternatives considered

### A public read API over application tables

Rejected. It would make data public by a table setting instead of an approved procedure, outside the approval of
ADR-0050, and couple every site to the application's schema.

### The site host forwards `/_<host>/*` on the site's own origin to the application

Rejected as the default. It saves a CORS setup, but the application then sees the site host as its only client, so
per-client buckets and the client address are lost, and a second party sits on the request path.

### The site embeds the application's SPA in an iframe

Rejected. No search engine sees the data, the styling is the application's, not the site's, and the session rules of an
SPA mount do not fit an anonymous page.

### The site reads at build time with a machine key

Kept for private data that a build may read (a `px_` key held by the site's build, never by the browser), but not as
the default: most site data is public and a feed needs no credential.

### The site host keeps the data

Rejected by the direction this decision serves: the internal system is the application, the site only shows it.

## Variant under discussion: a publish target

The site host edits and previews as today (its editor, sandboxes and agent), and publishes to a target: its own hosting,
or a Fabrika installation next to the applications. Read from the code; what was not run is marked (guess).

What Fabrika lacks to host a multi-page static site well:

- **Pages and 404s.** A static mount is an SPA mount: a path that names no file gets the mount's root `index.html`
  (`packages/app/src/disk-assets.ts`, `cloudflare/bindings.ts`), so a missing page is a 200 with the home page, and on
  Bun `/about` may serve the home page instead of `about/index.html` (guess). No custom 404 page.
- **Redirects and headers.** `_redirects` and `_headers` are kept out of the staged assets
  (`provider-cloudflare/src/spa-assets.ts`); there is no redirect table for a mount.
- **Cache.** The proxy sets `no-store` unless a row declares `http.cache`, which only a public `GET` query may
  (`proxy-core/src/headers.ts`); static pages and assets likely get no long cache (guess).
- **Domains.** One hostname per environment's proxy on Cloudflare (`assertCustomDomainsOwned`); bound by hand on Zerops
  (`reference/deployment-namespaces.md`). Apex plus `www`, several domains and redirects between them are not modelled.
- **Build.** Only a `@fabrika/app` contract deploys; an Astro build would run as the application's SPA build or as a
  new site kind (guess at the size).
- **Forms and analytics.** Forms are intakes (this ADR). Fabrika has no visitor analytics; Operations covers errors.

What the site host would need: a deploy target beside its own hosting (an artifact handed to Control, or a commit to a
repository Fabrika deploys), and the preview kept on its side.

What it changes for feeds and intakes: the site and the applications share an installation and can share an origin, so
no CORS or listed origins, a feed may be read at build time inside the installation, and an intake may use the
installation's IAM for signed-in visitors. The `/site/v1` shape stays the same, so a site can move between targets.

## Open questions

1. Convention only, or a framework helper that generates feeds, intakes and the `/site/v1` listing?
2. Default origins for a feed: `'any'` (simplest) or `'listed'` (the approval shows every site)?
3. Is an application holding the site host's rebuild credential acceptable, or should the host offer a narrower hook?
4. Feed media: URLs of the application's public file fields, or files the site copies at build?
5. Which installation serves a site whose owner has no installation of their own (a shared installation run for the
   site host, or only owners with their own)?
