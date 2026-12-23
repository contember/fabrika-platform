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

  control_role               = "projects/${var.project_id}/roles/fabrikaControl"
  control_databases_role     = "projects/${var.project_id}/roles/fabrikaControlDatabases"
  control_buckets_role       = "projects/${var.project_id}/roles/fabrikaControlBuckets"
  control_bucket_access_role = "projects/${var.project_id}/roles/fabrikaControlBucketAccess"
  objects_role               = "projects/${var.project_id}/roles/fabrikaObjects"
}

# --- Control -----------------------------------------------------------------------------------------------------------

# The calls of Control's clients (`src/google/`) and no other: it makes certificates and databases and reads them, and
# changes or deletes none.
resource "google_project_iam_custom_role" "control" {
  role_id     = "fabrikaControl"
  title       = "Fabrika Control"
  description = "Builds and certificates of the installation's applications."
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
  ]

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "control" {
  project = var.project_id
  role    = local.control_role
  member  = local.control_principal

  depends_on = [google_container_cluster.installation, google_project_iam_custom_role.control]
}

# Apart from the rest of Control's role, because its grant has a condition: Control makes and reads the namespaces'
# instances (`n<length>-<id>-<environment>`) and has no right to the platform's own. A clone or a restore of a backup asks
# for permissions of its own, which are not here. A replica is made by a create that names its primary: Google does not
# document whether the condition is asked about the primary too. If not, a replica of the platform's instance still opens
# only to the platform's passwords: Google says a replica takes its primary's, and that its users cannot be changed there.
resource "google_project_iam_custom_role" "control_databases" {
  role_id     = "fabrikaControlDatabases"
  title       = "Fabrika Control databases"
  description = "Makes and reads the databases of the installation's applications."
  permissions = [
    "cloudsql.instances.create",
    "cloudsql.instances.get",
  ]

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "control_databases" {
  project = var.project_id
  role    = local.control_databases_role
  member  = local.control_principal

  condition {
    title       = "Applications' databases"
    description = "Instances named as Control names a namespace's, never the platform's own."
    expression = join(" && ", [
      "resource.service == \"sqladmin.googleapis.com\"",
      "resource.name.startsWith(\"projects/${var.project_id}/instances/n\")",
      "resource.name != \"projects/${var.project_id}/instances/${var.database_instance}\"",
    ])
  }

  depends_on = [google_container_cluster.installation, google_project_iam_custom_role.control_databases]
}

# The buckets of applications' files, one for each environment. Control makes one and opens it to the application's own
# account. Google asks for the rights to make and to list buckets on the project, which has no name to limit them by. A
# list shows the names and settings of every bucket of the project, and no object.
resource "google_project_iam_custom_role" "control_buckets" {
  role_id     = "fabrikaControlBuckets"
  title       = "Fabrika Control buckets"
  description = "Makes the buckets of the applications' files and lists the project's."
  permissions = [
    "storage.buckets.create",
    "storage.buckets.list",
  ]

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "control_buckets" {
  project = var.project_id
  role    = local.control_buckets_role
  member  = local.control_principal

  depends_on = [google_container_cluster.installation, google_project_iam_custom_role.control_buckets]
}

# Who may write a bucket's policy may open it to anybody, themselves included, so the name matters here: `<project>-files-`
# begins every bucket of applications' files (`gcpFilesBucket`) and none of the platform's (storage.tf).
resource "google_project_iam_custom_role" "control_bucket_access" {
  role_id     = "fabrikaControlBucketAccess"
  title       = "Fabrika Control bucket access"
  description = "Opens the bucket of an application's files to that application."
  permissions = [
    "storage.buckets.getIamPolicy",
    "storage.buckets.setIamPolicy",
  ]

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "control_bucket_access" {
  project = var.project_id
  role    = local.control_bucket_access_role
  member  = local.control_principal

  condition {
    title       = "Applications' files"
    description = "Buckets named as Control names an application's, never the platform's own."
    expression = join(" && ", [
      "resource.service == \"storage.googleapis.com\"",
      "resource.name.startsWith(\"projects/_/buckets/${var.project_id}-files-\")",
    ])
  }

  depends_on = [google_container_cluster.installation, google_project_iam_custom_role.control_bucket_access]

  lifecycle {
    precondition {
      condition     = !startswith("${local.bucket_prefix}-", "${var.project_id}-files-")
      error_message = "bucket_prefix would put the platform's buckets under Control's right to the applications' ones."
    }
  }
}

# Granted on single buckets only: to Control on the sources and its runs' logs and to Operations on its own (storage.tf),
# and by Control to each application with files on its own (`src/application-files.ts`, which names this role).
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
