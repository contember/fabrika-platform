# The platform's own database: one Cloud SQL for PostgreSQL instance that IAM, Control and Operations share, each with a
# database and a user of its own (`src/installation/platform-database.ts`). The namespaces' instances are Control's
# (`src/google/cloud-sql.ts`), and this one is set up as they are: no public address, TLS alone, a certificate of
# Google's shared authority, daily backups.
#
# No password is here or in the state. The instance starts with a `postgres` user nobody can sign in as; whoever installs
# the platform gives it one through Google's API, not through this module.
#
# Like theirs, its endpoint is in `database_range` and answers in the whole network. The network policy Control puts on
# every namespace it makes keeps the applications' pods out of that range (`src/namespace.ts`), and the password is behind
# it.
resource "google_sql_database_instance" "platform" {
  name             = var.database_instance
  region           = var.region
  database_version = "POSTGRES_18"

  settings {
    # Google's own default for this version is the dearer Enterprise Plus.
    edition           = "ENTERPRISE"
    tier              = var.database_tier
    availability_type = var.database_availability
    activation_policy = "ALWAYS"
    disk_type         = "PD_SSD"
    disk_autoresize   = true

    # Holds against a deletion in the console and through the API too.
    deletion_protection_enabled = true
    retain_backups_on_delete    = true

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = 7

      backup_retention_settings {
        retention_unit   = "COUNT"
        retained_backups = 7
      }
    }

    ip_configuration {
      ipv4_enabled                     = false
      ssl_mode                         = "ENCRYPTED_ONLY"
      server_ca_mode                   = "GOOGLE_MANAGED_CAS_CA"
      server_certificate_rotation_mode = "AUTOMATIC_ROTATION_DURING_MAINTENANCE"

      psc_config {
        psc_enabled               = true
        psc_auto_dns_enabled      = true
        allowed_consumer_projects = [var.project_id]

        psc_auto_connections {
          consumer_network            = "projects/${var.project_id}/global/networks/${var.network}"
          consumer_service_project_id = var.project_id
        }
      }
    }
  }

  deletion_protection = true

  # Google makes the endpoint under the policy, so the policy comes first.
  depends_on = [
    google_project_service.installation,
    google_network_connectivity_service_connection_policy.databases,
  ]

  lifecycle {
    prevent_destroy = true
    # The disk grows by itself, and no plan may take that back.
    ignore_changes = [settings[0].disk_size]
  }
}
