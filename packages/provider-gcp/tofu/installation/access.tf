# What Control, Operations and the builds may do. No service account key exists: a service's pods get a short-lived token
# as their Kubernetes service account (Workload Identity Federation for GKE, ADR-0101), and Cloud Build runs a build as
# the build account. Operations has its one bucket (storage.tf) and nothing here; IAM calls nothing of Google's.

locals {
  # Named by namespace and name alone, so a second cluster of this project would share it. One project, one cluster.
  platform_principals = join("", [
    "principal://iam.googleapis.com/projects/${data.google_project.installation.number}",
    "/locations/global/workloadIdentityPools/${var.project_id}.svc.id.goog",
    "/subject/ns/${var.control_namespace}/sa",
  ])
  control_principal = "${local.platform_principals}/${var.control_service_account}"
  # The account `src/installation/platform-services.ts` runs Operations as.
  operations_principal = "${local.platform_principals}/operations"

  control_role = "projects/${var.project_id}/roles/fabrikaControl"
  objects_role = "projects/${var.project_id}/roles/fabrikaObjects"
}

# --- Control -----------------------------------------------------------------------------------------------------------

# The calls of Control's clients (`src/google/`) and no other: it makes certificates and databases and reads them, and
# changes or deletes none.
resource "google_project_iam_custom_role" "control" {
  role_id     = "fabrikaControl"
  title       = "Fabrika Control"
  description = "Builds, certificates and databases of the installation's applications."
  permissions = [
    "certificatemanager.certmapentries.create",
    "certificatemanager.certmapentries.get",
    "certificatemanager.certs.create",
    "certificatemanager.certs.get",
    "certificatemanager.certs.use",
    "certificatemanager.dnsauthorizations.create",
    "certificatemanager.dnsauthorizations.get",
    "certificatemanager.dnsauthorizations.use",
    "cloudbuild.builds.create",
    "cloudbuild.builds.get",
    "cloudbuild.builds.list",
    # A cancel asks for this one.
    "cloudbuild.builds.update",
    "cloudsql.instances.create",
    "cloudsql.instances.get",
  ]

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "control" {
  project = var.project_id
  role    = local.control_role
  member  = local.control_principal

  depends_on = [google_container_cluster.installation, google_project_iam_custom_role.control]
}

# Granted on single buckets only (storage.tf): to Control on the sources and its runs' logs, to Operations on its own.
# Replacing an object takes the right to delete it. The right to list is there for the answer to a missing object, which
# both expect to be 404. UNVERIFIED: that Google answers 403 to a caller without it.
resource "google_project_iam_custom_role" "objects" {
  role_id     = "fabrikaObjects"
  title       = "Fabrika objects"
  description = "Writes, reads and deletes the objects of the bucket it is granted on."
  permissions = [
    "storage.objects.create",
    "storage.objects.delete",
    "storage.objects.get",
    "storage.objects.list",
  ]

  depends_on = [google_project_service.installation]
}

# --- Builds -----------------------------------------------------------------------------------------------------------

# One account for every build: it reads a source archive, writes the log and pushes the image. It starts and cancels no
# build and writes no source.
resource "google_service_account" "build" {
  account_id   = "fabrika-build"
  display_name = "Fabrika image builds"

  depends_on = [google_project_service.installation]
}

# Control may start a build as this account and as no other.
resource "google_service_account_iam_member" "control_builds" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${local.build_account}"
  role               = "roles/iam.serviceAccountUser"
  member             = local.control_principal

  depends_on = [google_container_cluster.installation, google_service_account.build]
}

resource "google_artifact_registry_repository_iam_member" "build" {
  location   = google_artifact_registry_repository.installation.location
  repository = google_artifact_registry_repository.installation.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${local.build_account}"

  depends_on = [google_service_account.build]
}

resource "google_artifact_registry_repository_iam_member" "nodes" {
  location   = google_artifact_registry_repository.installation.location
  repository = google_artifact_registry_repository.installation.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${local.node_account}"

  depends_on = [google_service_account.nodes]
}
