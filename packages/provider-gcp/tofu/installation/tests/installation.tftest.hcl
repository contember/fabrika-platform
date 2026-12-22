# What the module makes, planned with a mock Google provider: no project is reached. `expected.json` is written by
# `src/tofu/__tests__/tofu.live.test.ts`, which runs this (`bun run --filter @fabrika/provider-gcp tofu:check`).

mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }

  mock_resource "google_compute_global_address" {
    defaults = {
      address = "203.0.113.7"
    }
  }
}

variables {
  project_id = "fabrika-prod"
  region     = "europe-west3"
}

run "coordinates" {
  command = plan

  assert {
    condition     = jsonencode(output.fabrika_coordinates) == jsonencode(jsondecode(file("expected.json")))
    error_message = "The coordinates are not those fabrika reads."
  }
}

run "control" {
  command = plan

  assert {
    condition = toset(google_project_iam_custom_role.control.permissions) == toset([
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
      "cloudbuild.builds.update",
    ])
    error_message = "Control's role in the project holds another set of permissions."
  }

  assert {
    condition = (
      toset(google_project_iam_custom_role.control_databases.permissions) == toset(["cloudsql.instances.create", "cloudsql.instances.get"])
      && google_project_iam_member.control_databases.role == "projects/fabrika-prod/roles/${google_project_iam_custom_role.control_databases.role_id}"
      && google_project_iam_member.control_databases.member == google_project_iam_member.control.member
    )
    error_message = "Control's right to databases is another one, or not its own."
  }

  assert {
    condition = google_project_iam_member.control_databases.condition[0].expression == join(" && ", [
      "resource.service == \"sqladmin.googleapis.com\"",
      "resource.name.startsWith(\"projects/fabrika-prod/instances/n\")",
      "resource.name != \"projects/fabrika-prod/instances/fabrika-platform\"",
    ])
    error_message = "Control's right to databases reaches past the applications' instances."
  }

  assert {
    condition = (
      toset(google_project_iam_custom_role.control_buckets.permissions) == toset(["storage.buckets.create", "storage.buckets.list"])
      && google_project_iam_member.control_buckets.role == "projects/fabrika-prod/roles/${google_project_iam_custom_role.control_buckets.role_id}"
      && google_project_iam_member.control_buckets.member == google_project_iam_member.control.member
    )
    error_message = "Control's right to make buckets is another one, or not its own."
  }

  assert {
    condition = (
      toset(google_project_iam_custom_role.control_bucket_access.permissions) == toset(["storage.buckets.getIamPolicy", "storage.buckets.setIamPolicy"])
      && google_project_iam_member.control_bucket_access.role == "projects/fabrika-prod/roles/${google_project_iam_custom_role.control_bucket_access.role_id}"
      && google_project_iam_member.control_bucket_access.member == google_project_iam_member.control.member
      && google_project_iam_member.control_bucket_access.condition[0].expression == "resource.service == \"storage.googleapis.com\" && resource.name.startsWith(\"projects/_/buckets/fabrika-prod-files-\")"
    )
    error_message = "Control may open another bucket than one of an application's files."
  }

  assert {
    # `src/application-files.ts` grants the role by this name.
    condition     = google_project_iam_custom_role.objects.role_id == "fabrikaObjects"
    error_message = "The role an application gets on its files' bucket has another name than Control grants."
  }

  assert {
    condition = (
      google_project_iam_member.control.role == "projects/fabrika-prod/roles/${google_project_iam_custom_role.control.role_id}"
      && google_project_iam_member.control.member == "principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/fabrika-prod.svc.id.goog/subject/ns/fabrika/sa/control"
    )
    error_message = "Control's role is not granted to its Kubernetes service account."
  }

  assert {
    condition = (
      google_service_account_iam_member.control_builds.service_account_id == "projects/fabrika-prod/serviceAccounts/fabrika-build@fabrika-prod.iam.gserviceaccount.com"
      && google_service_account_iam_member.control_builds.role == "roles/iam.serviceAccountUser"
      && google_service_account_iam_member.control_builds.member == google_project_iam_member.control.member
    )
    error_message = "Control may not start a build as the build account."
  }

  assert {
    condition = (
      "${google_service_account.build.account_id}@fabrika-prod.iam.gserviceaccount.com" == output.fabrika_coordinates.payload.buildServiceAccount
      && google_container_cluster.installation.cluster_autoscaling[0].auto_provisioning_defaults[0].service_account == "${google_service_account.nodes.account_id}@fabrika-prod.iam.gserviceaccount.com"
    )
    error_message = "An account is named otherwise than it is made."
  }

  assert {
    condition = (
      google_artifact_registry_repository_iam_member.build.role == "roles/artifactregistry.writer"
      && google_artifact_registry_repository_iam_member.build.member == "serviceAccount:fabrika-build@fabrika-prod.iam.gserviceaccount.com"
      && google_artifact_registry_repository_iam_member.nodes.role == "roles/artifactregistry.reader"
      && google_artifact_registry_repository_iam_member.nodes.member == "serviceAccount:fabrika-nodes@fabrika-prod.iam.gserviceaccount.com"
      && google_project_iam_member.nodes.role == "roles/container.defaultNodeServiceAccount"
      && google_project_iam_member.nodes.member == google_artifact_registry_repository_iam_member.nodes.member
    )
    error_message = "The builds do not push, or the nodes do more than pull and run."
  }
}

run "deployer" {
  command = plan

  assert {
    condition = toset(google_project_iam_custom_role.deployer.permissions) == toset([
      "certificatemanager.certmapentries.get",
      "certificatemanager.certs.get",
      "certificatemanager.dnsauthorizations.get",
      "cloudbuild.builds.create",
      "cloudbuild.builds.get",
      "cloudbuild.builds.list",
      "cloudbuild.builds.update",
      "cloudsql.instances.get",
      "container.clusters.connect",
      "container.clusters.get",
    ])
    error_message = "The deployer's role in the project holds another set of permissions."
  }

  assert {
    condition = (
      "${google_service_account.deployer.account_id}@fabrika-prod.iam.gserviceaccount.com" == output.fabrika_coordinates.payload.deployer.serviceAccount
      && google_project_iam_member.deployer.role == "projects/fabrika-prod/roles/${google_project_iam_custom_role.deployer.role_id}"
      && google_project_iam_member.deployer.member == "serviceAccount:${output.fabrika_coordinates.payload.deployer.serviceAccount}"
      && google_service_account_iam_member.deployer_builds.service_account_id == google_service_account_iam_member.control_builds.service_account_id
      && google_service_account_iam_member.deployer_builds.member == google_project_iam_member.deployer.member
    )
    error_message = "The deployer is another account, or may not start a build as the build account."
  }

  assert {
    condition = (
      toset(google_project_iam_custom_role.deployer_password.permissions) == toset(["cloudsql.users.update"])
      && google_project_iam_member.deployer_password.role == "projects/fabrika-prod/roles/${google_project_iam_custom_role.deployer_password.role_id}"
      && google_project_iam_member.deployer_password.member == google_project_iam_member.deployer.member
      && endswith(google_project_iam_member.deployer_password.condition[0].expression, "resource.name == \"projects/fabrika-prod/instances/fabrika-platform\"")
    )
    error_message = "The deployer sets the passwords of another database, or of none."
  }

  assert {
    condition = (
      google_secret_manager_secret_iam_member.deployer.role == "roles/secretmanager.secretAccessor"
      && google_secret_manager_secret_iam_member.deployer.secret_id == "fabrika-platform"
      && google_secret_manager_secret_iam_member.deployer.member == google_project_iam_member.deployer.member
    )
    error_message = "The deployer does not read the installation's credentials, or may do more with them."
  }

  assert {
    condition = (
      google_iam_workload_identity_pool_provider.github.oidc[0].issuer_uri == "https://token.actions.githubusercontent.com"
      && google_iam_workload_identity_pool_provider.github.attribute_mapping == tomap({ "google.subject" = "assertion.sub" })
      && google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.sub.startsWith('repository_owner_id:')"
      && endswith(output.fabrika_coordinates.payload.deployer.identityPool, "/${google_iam_workload_identity_pool.deployer.workload_identity_pool_id}")
    )
    error_message = "GitHub's tokens come in by another subject, or another issuer's do."
  }
}

run "buckets" {
  command = plan

  assert {
    condition = alltrue([
      for bucket in google_storage_bucket.installation :
      bucket.public_access_prevention == "enforced"
      && bucket.uniform_bucket_level_access
      && bucket.soft_delete_policy[0].retention_duration_seconds == 0
      && bucket.force_destroy != true
    ])
    error_message = "A bucket is open, or keeps what was deleted."
  }

  assert {
    condition = jsonencode({
      for key, bucket in google_storage_bucket.installation : key => [for rule in bucket.lifecycle_rule : one(rule.condition).age]
    }) == jsonencode({ build_logs = [30], sources = [3] })
    error_message = "A bucket keeps its objects for another time."
  }

  # Whole policies: whoever is not here has no access, a viewer of the project among them.
  assert {
    condition = jsondecode(google_storage_bucket_iam_policy.installation["sources"].policy_data) == {
      bindings = [
        { role = "roles/storage.legacyBucketOwner", members = ["projectOwner:fabrika-prod"] },
        { role = "projects/fabrika-prod/roles/${google_project_iam_custom_role.objects.role_id}", members = [google_project_iam_member.control.member, google_project_iam_member.deployer.member] },
        { role = "roles/storage.legacyObjectReader", members = ["serviceAccount:fabrika-build@fabrika-prod.iam.gserviceaccount.com"] },
      ]
    }
    error_message = "The sources are open to somebody else, or closed to Control, the deployer or the builds."
  }

  assert {
    condition = jsondecode(google_storage_bucket_iam_policy.installation["build_logs"].policy_data) == {
      bindings = [
        { role = "roles/storage.legacyBucketOwner", members = ["projectOwner:fabrika-prod"] },
        { role = "roles/storage.objectViewer", members = [google_project_iam_member.control.member] },
        { role = "roles/storage.legacyBucketWriter", members = ["serviceAccount:fabrika-build@fabrika-prod.iam.gserviceaccount.com"] },
      ]
    }
    error_message = "The builds' logs are open to somebody else, or closed to Control or the builds."
  }

  assert {
    condition = toset(google_project_iam_custom_role.objects.permissions) == toset([
      "storage.objects.create",
      "storage.objects.delete",
      "storage.objects.get",
      "storage.objects.list",
    ])
    error_message = "The role on single buckets holds another set of permissions."
  }
}

run "platform_buckets" {
  command = plan

  assert {
    condition = alltrue([
      for bucket in google_storage_bucket.platform :
      bucket.public_access_prevention == "enforced"
      && bucket.uniform_bucket_level_access
      && bucket.soft_delete_policy[0].retention_duration_seconds == 0
      && bucket.force_destroy != true
      && length(bucket.lifecycle_rule) == 0
    ])
    error_message = "A bucket of the platform's is open, keeps what was deleted, or deletes by age."
  }

  assert {
    condition = jsondecode(google_storage_bucket_iam_policy.platform["run_logs"].policy_data) == {
      bindings = [
        { role = "roles/storage.legacyBucketOwner", members = ["projectOwner:fabrika-prod"] },
        { role = "projects/fabrika-prod/roles/${google_project_iam_custom_role.objects.role_id}", members = [google_project_iam_member.control.member] },
      ]
    }
    error_message = "The runs' logs are open to somebody else, or closed to Control."
  }

  assert {
    condition = jsondecode(google_storage_bucket_iam_policy.platform["operations"].policy_data) == {
      bindings = [
        { role = "roles/storage.legacyBucketOwner", members = ["projectOwner:fabrika-prod"] },
        { role = "projects/fabrika-prod/roles/${google_project_iam_custom_role.objects.role_id}", members = ["principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/fabrika-prod.svc.id.goog/subject/ns/fabrika/sa/operations"] },
      ]
    }
    error_message = "Operations' bucket is open to somebody else, or closed to Operations."
  }
}

run "platform_database" {
  command = plan

  assert {
    condition = (
      google_sql_database_instance.platform.deletion_protection
      && google_sql_database_instance.platform.settings[0].deletion_protection_enabled
      && google_sql_database_instance.platform.settings[0].retain_backups_on_delete
      && google_sql_database_instance.platform.settings[0].backup_configuration[0].enabled
      && google_sql_database_instance.platform.settings[0].backup_configuration[0].point_in_time_recovery_enabled
    )
    error_message = "The platform's database can be deleted by mistake, or keeps no backup."
  }

  assert {
    condition = (
      !google_sql_database_instance.platform.settings[0].ip_configuration[0].ipv4_enabled
      && google_sql_database_instance.platform.settings[0].ip_configuration[0].ssl_mode == "ENCRYPTED_ONLY"
      && google_sql_database_instance.platform.settings[0].ip_configuration[0].server_ca_mode == "GOOGLE_MANAGED_CAS_CA"
      && google_sql_database_instance.platform.root_password == null
    )
    error_message = "The platform's database has a public address, takes a connection without TLS, or its password is in the state."
  }

  assert {
    condition = alltrue([
      for config in google_sql_database_instance.platform.settings[0].ip_configuration[0].psc_config :
      config.psc_enabled
      && config.psc_auto_dns_enabled
      && toset(config.allowed_consumer_projects) == toset(["fabrika-prod"])
      && config.psc_auto_connections[0].consumer_network == "projects/fabrika-prod/global/networks/fabrika"
    ])
    error_message = "The platform's database is not reached in the installation's network, or is in another."
  }
}

run "refuses_the_instance_of_a_namespace" {
  command = plan

  variables {
    database_instance = "n6-shared-prod"
  }

  expect_failures = [var.database_instance]
}

run "cluster" {
  command = plan

  assert {
    condition = (
      google_container_cluster.installation.enable_autopilot
      && google_container_cluster.installation.deletion_protection
      && google_container_cluster.installation.private_cluster_config[0].enable_private_nodes
      && google_container_cluster.installation.private_cluster_config[0].enable_private_endpoint
      && google_container_cluster.installation.gateway_api_config[0].channel == "CHANNEL_STANDARD"
    )
    error_message = "The cluster is not a private Autopilot cluster with the Gateway API."
  }

  assert {
    condition = (
      google_network_connectivity_service_connection_policy.databases.service_class == "google-cloud-sql"
      && google_network_connectivity_service_connection_policy.databases.location == "europe-west3"
    )
    error_message = "A namespace's database gets no endpoint in the network."
  }
}

run "balancer" {
  command = plan

  assert {
    condition = (
      google_compute_ssl_policy.balancer.min_tls_version == "TLS_1_2"
      && google_compute_ssl_policy.balancer.profile == "MODERN"
    )
    error_message = "The balancer takes a TLS version older than 1.2."
  }
}

run "bucket_prefix" {
  command = plan

  variables {
    bucket_prefix = "example"
  }

  assert {
    condition = (
      output.fabrika_coordinates.payload.sourcesBucket == "example-sources"
      && output.fabrika_coordinates.payload.buildLogsBucket == "example-build-logs"
      && output.fabrika_coordinates.payload.runLogsBucket == "example-run-logs"
      && output.fabrika_coordinates.payload.operationsBucket == "example-operations"
    )
    error_message = "The buckets are not named after the prefix."
  }
}

run "bucket_prefix_of_the_applications" {
  command = plan

  variables {
    bucket_prefix = "fabrika-prod-files"
  }

  expect_failures = [google_project_iam_member.control_bucket_access]
}

run "credentials" {
  command = plan

  assert {
    condition = (
      google_secret_manager_secret.platform.secret_id == "fabrika-platform"
      && google_secret_manager_secret.platform.replication[0].user_managed[0].replicas[0].location == "europe-west3"
      && length(google_secret_manager_secret.platform.replication[0].user_managed[0].replicas) == 1
    )
    error_message = "The installation's credentials are not kept in its region alone."
  }
}

run "refuses_an_application_namespace" {
  command = plan

  variables {
    control_namespace = "n6-shared-prod"
  }

  expect_failures = [var.control_namespace]
}

run "refuses_the_default_service_account" {
  command = plan

  variables {
    control_service_account = "default"
  }

  expect_failures = [var.control_service_account]
}

run "refuses_the_account_of_another_service" {
  command = plan

  variables {
    control_service_account = "iam"
  }

  expect_failures = [var.control_service_account]
}
