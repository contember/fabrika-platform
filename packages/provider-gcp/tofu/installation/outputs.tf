# The one envelope fabrika reads (`src/installation/coordinates.ts`, ADR-0092 §3). Names and one public address, never a
# credential, so it is not sensitive.
output "fabrika_coordinates" {
  description = "Where the installation's resources are, as fabrika reads it."
  value = {
    provider = "gcp"
    version  = 1
    payload = {
      projectId           = var.project_id
      region              = var.region
      network             = var.network
      cluster             = var.cluster
      repository          = var.repository
      buildServiceAccount = local.build_account
      sourcesBucket       = local.buckets.sources.name
      buildLogsBucket     = local.buckets.build_logs.name
      runLogsBucket       = local.platform_buckets.run_logs.name
      operationsBucket    = local.platform_buckets.operations.name
      databaseInstance    = google_sql_database_instance.platform.name
      databaseRange       = var.database_range
      credentialsSecret   = google_secret_manager_secret.platform.secret_id
      certificateMap      = var.certificate_map
      balancer = {
        name      = google_compute_global_address.balancer.name
        address   = google_compute_global_address.balancer.address
        sslPolicy = google_compute_ssl_policy.balancer.name
      }
      control = {
        namespace      = var.control_namespace
        serviceAccount = var.control_service_account
      }
      deployer = {
        serviceAccount = local.deployer_account
        identityPool   = "projects/${data.google_project.installation.number}/locations/global/workloadIdentityPools/${local.deployer_pool}"
      }
    }
  }

  # Whoever reads the coordinates may use what they name.
  depends_on = [
    google_container_cluster.installation,
    google_storage_bucket_iam_policy.installation,
    google_storage_bucket_iam_policy.platform,
    google_project_iam_member.control,
    google_service_account_iam_member.control_builds,
    google_service_account_iam_member.deployer_builds,
    google_project_iam_member.deployer,
    google_iam_workload_identity_pool_provider.github,
    google_artifact_registry_repository_iam_member.build,
    google_network_connectivity_service_connection_policy.databases,
    google_certificate_manager_certificate_map.installation,
  ]
}
