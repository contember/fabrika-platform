# {{REPO}}: the fabrika installation in Google Cloud project {{PROJECT_ID}}

The root of trust for this installation's upgrades. Its workflow signs in as the installation's deployer and runs
`fabrika platform upgrade --provider=gcp` at the release [`fabrika.ref`](./fabrika.ref) pins, so the platform never
upgrades itself. No key is stored here or anywhere: Google lets in, through GitHub's OIDC tokens, a job of this
repository running in the `{{ENVIRONMENT}}` GitHub Environment alone.

## It upgrades an installation; it never creates one

`fabrika platform install --provider=gcp` makes the installation from the operator's machine, over the infrastructure of
its OpenTofu module, and `fabrika platform init --provider=gcp` made this repository and its Environment and admitted it
to the deployer's account. The whole procedure is in `fabrika platform guide --provider=gcp`.

## Protect the Environment

The deployer is an administrator of the platform's cluster and reads the installation's credentials. Its own rights in the
project change no network, bucket or cluster and give nobody a role. Through the cluster it has the rights of the
platform's services too, Control's among them, which makes databases, requests certificates and starts builds. Whoever can
run this workflow in the Environment can do all that those services can. So:

- **Add a required reviewer** to the `{{ENVIRONMENT}}` Environment (Settings, Environments): a person then approves
  every run before it signs in. `init` printed the command that adds you.
- Keep the Environment restricted to `main`, and `main` protected against force pushes.

## Upgrading

Bump [`fabrika.ref`](./fabrika.ref) to a newer published tag of `contember/fabrika-platform` and push. The workflow
refuses anything that is not a tag. When a release changes the OpenTofu module, apply the module of that release first,
with your own sign-in: the deployer's rights are in it, and a release that needs a new one is refused (`PERMISSION_DENIED`)
until it is applied. Within some minutes of `init` a refusal may only mean that Google does not know the repository yet:
wait and run the workflow again first.

The workflow changes no choice of the installation. Its hosts, how people sign in and the mail are changed by
`fabrika platform install`, from the operator's machine.

[`coordinates.json`](./coordinates.json) names the installation's infrastructure. It holds no secret. Run `init` again
after you apply the module with other names.
