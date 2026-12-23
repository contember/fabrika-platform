# The installation's buckets: the sources and the logs of every application's builds, all applications together, and what
# the platform's own services keep, Control its runs' logs and Operations its events' payloads and source maps.
#
# Each bucket's policy is written whole. A new bucket lets every viewer of the project read its objects
# (roles/storage.legacyObjectReader), which here are private source code, whatever an install script printed and the data
# of applications' errors. An owner of the project keeps the right to manage the buckets and reads no object unless they
# grant it to themselves. A storage role somebody holds on the whole project still counts: this policy cannot take it
# away.

locals {
  buckets = {
    # A build reads its archive when it starts, at most minutes after the upload.
    sources = { name = "${local.bucket_prefix}-sources", days = 3 }
    # Control keeps the run's own log.
    build_logs = { name = "${local.bucket_prefix}-build-logs", days = 30 }
  }

  # One service's each, so neither reads what the other keeps.
  platform_buckets = {
    run_logs   = { name = "${local.bucket_prefix}-run-logs", member = local.control_principal }
    operations = { name = "${local.bucket_prefix}-operations", member = local.operations_principal }
  }

  owner_binding = { role = "roles/storage.legacyBucketOwner", members = ["projectOwner:${var.project_id}"] }

  bucket_bindings = {
    sources = [
      # The deployer uploads the platform's own sources there.
      { role = local.objects_role, members = [local.control_principal, local.deployer_member] },
      { role = "roles/storage.legacyObjectReader", members = ["serviceAccount:${local.build_account}"] },
    ]
    build_logs = [
      { role = "roles/storage.objectViewer", members = [local.control_principal] },
      # Writes, lists and deletes logs, and reads none. Google's guide names Storage Admin, which could also open the
      # bucket.
      { role = "roles/storage.legacyBucketWriter", members = ["serviceAccount:${local.build_account}"] },
    ]
  }
}

# --- The builds' --------------------------------------------------------------------------------------------------------

resource "google_storage_bucket" "installation" {
  for_each = local.buckets

  name                        = each.value.name
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  lifecycle_rule {
    condition {
      age = each.value.days
    }
    action {
      type = "Delete"
    }
  }

  # Deleted is deleted: Google otherwise keeps an object for another seven days.
  soft_delete_policy {
    retention_duration_seconds = 0
  }

  depends_on = [google_project_service.installation]
}

resource "google_storage_bucket_iam_policy" "installation" {
  for_each = local.buckets

  bucket      = google_storage_bucket.installation[each.key].name
  policy_data = jsonencode({ bindings = concat([local.owner_binding], local.bucket_bindings[each.key]) })

  # Google takes no role or member that does not exist, and a Kubernetes principal's pool comes with the cluster.
  depends_on = [
    google_container_cluster.installation,
    google_project_iam_custom_role.objects,
    google_service_account.build,
    google_service_account.deployer,
  ]
}

# --- The platform's -----------------------------------------------------------------------------------------------------

# Nothing expires here. Control deletes no run's log and Operations nothing at all, so the payloads of applications'
# errors, which can hold personal data, stay for good (docs/backlog/199-operations-keeps-every-event-forever.md). No rule
# deletes by age either: one would take the source maps too, and leave database rows that point at nothing.
resource "google_storage_bucket" "platform" {
  for_each = local.platform_buckets

  name                        = each.value.name
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  # Deleted is deleted here too. A run's log is also written whole with every addition, and Google would keep and charge
  # each earlier version of it for seven days.
  soft_delete_policy {
    retention_duration_seconds = 0
  }

  depends_on = [google_project_service.installation]

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_storage_bucket_iam_policy" "platform" {
  for_each = local.platform_buckets

  bucket      = google_storage_bucket.platform[each.key].name
  policy_data = jsonencode({ bindings = [local.owner_binding, { role = local.objects_role, members = [each.value.member] }] })

  depends_on = [
    google_container_cluster.installation,
    google_project_iam_custom_role.objects,
  ]
}
