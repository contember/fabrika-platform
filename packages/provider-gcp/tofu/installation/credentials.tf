# Where the installation keeps its own credentials: one secret, whose one document `fabrika` writes and reads
# (`src/installation/platform-credentials.ts`). The module makes it empty and never reads it, so no value is in the state.
#
# Nobody is granted it here. The operator's own right to the project opens it; no service of the platform reads it, and
# Control's roles have no permission of Secret Manager's.
resource "google_secret_manager_secret" "platform" {
  secret_id = var.credentials_secret

  # In the installation's region alone, as its data is.
  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  depends_on = [google_project_service.installation]

  # What it holds is nowhere else once the cluster is gone, and the databases cannot be opened without it.
  lifecycle {
    prevent_destroy = true
  }
}
