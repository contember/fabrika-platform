# The account the sidecar repository's workflow upgrades the platform as (`fabrika platform upgrade`), and the pool GitHub's
# tokens come in through. No key exists. The module lets nobody use the account: `fabrika platform init` admits one GitHub
# Environment of one repository to it, by GitHub's ids, which exist only once the repository does. So a change of who is
# admitted is not a change of this module's, and applying it again leaves that as it is.
#
# Its rights in the project are the calls an upgrade makes and no other: it creates no certificate, changes no
# infrastructure and grants nobody anything in the project. In the cluster it is an administrator (`src/installation/cluster.ts`),
# because an upgrade writes the platform's services, their Secrets and Control's rights. So whoever runs that workflow can
# act as any of the platform's services, and has their rights in the project too: Control's makes databases, requests
# certificates and starts builds.

locals {
  deployer_account = "fabrika-deployer@${var.project_id}.iam.gserviceaccount.com"
  deployer_member  = "serviceAccount:${local.deployer_account}"
  deployer_role    = "projects/${var.project_id}/roles/fabrikaDeployer"
  password_role    = "projects/${var.project_id}/roles/fabrikaDeployerPassword"
  deployer_pool    = "fabrika-deployer"
}

resource "google_service_account" "deployer" {
  account_id   = "fabrika-deployer"
  display_name = "Fabrika upgrades"

  depends_on = [google_project_service.installation]
}

resource "google_iam_workload_identity_pool" "deployer" {
  workload_identity_pool_id = local.deployer_pool
  display_name              = "Fabrika upgrades"

  depends_on = [google_project_service.installation]
}

# Every repository on GitHub gets tokens of this issuer, so a token opens nothing by itself: its subject has to be the one
# admitted to the account. Only a subject made of GitHub's ids comes in at all, which `init` customizes the sidecar's to;
# the default one is made of names, which somebody else can take once they are free.
resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.deployer.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub Actions"

  attribute_mapping   = { "google.subject" = "assertion.sub" }
  attribute_condition = "assertion.sub.startsWith('repository_owner_id:')"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_project_iam_custom_role" "deployer" {
  role_id     = "fabrikaDeployer"
  title       = "Fabrika upgrades"
  description = "Builds the platform's images and reaches its cluster."
  permissions = [
    "certificatemanager.certmapentries.get",
    "certificatemanager.certs.get",
    "certificatemanager.dnsauthorizations.get",
    "cloudbuild.builds.create",
    "cloudbuild.builds.get",
    "cloudbuild.builds.list",
    # A cancel asks for this one.
    "cloudbuild.builds.update",
    "cloudsql.instances.get",
    # Opens the cluster's DNS endpoint; what the account may do there is the cluster's to say.
    "container.clusters.connect",
    "container.clusters.get",
  ]

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "deployer" {
  project = var.project_id
  role    = local.deployer_role
  member  = local.deployer_member

  depends_on = [google_project_iam_custom_role.deployer, google_service_account.deployer]
}

# Every run sets the `postgres` user's password anew, on the platform's own instance and on no namespace's.
resource "google_project_iam_custom_role" "deployer_password" {
  role_id     = "fabrikaDeployerPassword"
  title       = "Fabrika database password"
  description = "Sets a password of the platform's database."
  permissions = ["cloudsql.users.update"]

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "deployer_password" {
  project = var.project_id
  role    = local.password_role
  member  = local.deployer_member

  condition {
    title       = "The platform's database"
    description = "The platform's own instance alone."
    expression = join(" && ", [
      "resource.service == \"sqladmin.googleapis.com\"",
      "resource.name == \"projects/${var.project_id}/instances/${var.database_instance}\"",
    ])
  }

  depends_on = [google_project_iam_custom_role.deployer_password, google_service_account.deployer]
}

# It reads the installation's credentials and writes none: changing a choice is the operator's.
resource "google_secret_manager_secret_iam_member" "deployer" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.platform.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = local.deployer_member

  depends_on = [google_service_account.deployer]
}

resource "google_service_account_iam_member" "deployer_builds" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${local.build_account}"
  role               = "roles/iam.serviceAccountUser"
  member             = local.deployer_member

  depends_on = [google_service_account.build, google_service_account.deployer]
}
