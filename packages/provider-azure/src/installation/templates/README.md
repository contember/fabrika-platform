# {{REPO}}: the fabrika installation in Azure subscription {{SUBSCRIPTION_ID}}, {{PLATFORM_RESOURCE_GROUP}}

The root of trust for this installation's upgrades. Its workflow signs in as the installation's deployer and runs
`fabrika platform upgrade --provider=azure` at the release [`fabrika.ref`](./fabrika.ref) pins, so the platform never
upgrades itself. No key is stored here or anywhere: Azure lets in, through GitHub's OIDC tokens, a job of this
repository running in the `{{ENVIRONMENT}}` GitHub Environment alone.

## It upgrades an installation; it never creates one

`fabrika platform install --provider=azure` makes the installation from the operator's machine, and
`fabrika platform init --provider=azure` made this repository, its Environment and the deployer's identity. The whole
procedure is in `fabrika platform guide --provider=azure`.

## Protect the Environment

The deployer writes the platform's services and their secrets. It can delete nothing, change no network, database,
storage or vault setting, and give nobody a role, itself included. Whoever can run this workflow in the Environment can
still run code as any of the platform's services, and read what they read. So:

- **Add a required reviewer** to the `{{ENVIRONMENT}}` Environment (Settings, Environments): a person then approves
  every run before it signs in. `init` printed the command that adds you.
- Keep the Environment restricted to `main`, and `main` protected against force pushes.

## Upgrading

Bump [`fabrika.ref`](./fabrika.ref) to a newer published tag of `contember/fabrika-platform` and push. The workflow
refuses anything that is not a tag. If Azure refuses a call of a newer release (`AuthorizationFailed`), that release's
upgrade needs a right the deployer does not have yet: run `init` of that release with your own sign-in, then the
workflow again. Within some ten minutes of `init` a refusal may only mean that Azure does not know the identity or its
rights yet (`AADSTS70021` at the sign-in): wait and run the workflow again first.

A run signs in once, and its sign-in lasts about an hour. One that ends with "sign in with `az login`" ran out of it:
start the workflow again, and it goes on from what is there.

[`coordinates.json`](./coordinates.json) names the installation's foundation. It holds no secret. Run `init` again after
you deploy the foundation with other names.
