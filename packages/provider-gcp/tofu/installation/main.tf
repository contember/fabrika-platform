# The project's services, its network, the cluster, the image repository, and the balancer's address, TLS policy and
# certificate map.
# What Control and the builds may do is in access.tf, the buckets in storage.tf.

data "google_project" "installation" {
  project_id = var.project_id
}

locals {
  # Names Control, the cluster and the grants all use, written here once and known before anything is applied.
  build_account = "fabrika-build@${var.project_id}.iam.gserviceaccount.com"
  node_account  = "fabrika-nodes@${var.project_id}.iam.gserviceaccount.com"
  bucket_prefix = coalesce(var.bucket_prefix, var.project_id)

  services = toset([
    "artifactregistry.googleapis.com",
    "certificatemanager.googleapis.com",
    "cloudbuild.googleapis.com",
    "compute.googleapis.com",
    "container.googleapis.com",
    "dns.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "networkconnectivity.googleapis.com",
    "secretmanager.googleapis.com",
    "sqladmin.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ])
}

resource "google_project_service" "installation" {
  for_each = local.services

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# --- Network -----------------------------------------------------------------------------------------------------------

# No firewall rule of ours: a VPC network admits nothing from outside, and GKE adds the rules of its own nodes and of the
# balancer.
resource "google_compute_network" "installation" {
  name                    = var.network
  auto_create_subnetworks = false

  depends_on = [google_project_service.installation]

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_compute_subnetwork" "cluster" {
  name                     = "${var.network}-cluster"
  region                   = var.region
  network                  = google_compute_network.installation.id
  ip_cidr_range            = var.node_range
  private_ip_google_access = true

  secondary_ip_range {
    range_name    = "pods"
    ip_cidr_range = var.pod_range
  }
}

# The nodes have no public address, so what a pod asks of the internet goes out here.
resource "google_compute_router" "installation" {
  name    = "${var.network}-nat"
  region  = var.region
  network = google_compute_network.installation.id
}

resource "google_compute_router_nat" "installation" {
  name                               = "${var.network}-nat"
  region                             = var.region
  router                             = google_compute_router.installation.name
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"

  subnetwork {
    name                    = google_compute_subnetwork.cluster.id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }
}

resource "google_compute_subnetwork" "databases" {
  name          = "${var.network}-databases"
  region        = var.region
  network       = google_compute_network.installation.id
  ip_cidr_range = var.database_range
}

# Control makes a namespace's Cloud SQL instance and asks for an endpoint in this network. This policy is what lets
# Google make the endpoint, so Control needs no right to the network.
resource "google_network_connectivity_service_connection_policy" "databases" {
  name          = "${var.network}-databases"
  location      = var.region
  service_class = "google-cloud-sql"
  description   = "Endpoints of the Cloud SQL instances Fabrika makes."
  network       = google_compute_network.installation.id

  psc_config {
    subnetworks = [google_compute_subnetwork.databases.id]
  }
}

# --- Cluster -----------------------------------------------------------------------------------------------------------

# What the nodes run as: GKE's own system tasks, and the pull of an image. A pod that asks the metadata server gets its
# Kubernetes service account's token, not this one's.
resource "google_service_account" "nodes" {
  account_id   = "fabrika-nodes"
  display_name = "Fabrika cluster nodes"

  depends_on = [google_project_service.installation]
}

resource "google_project_iam_member" "nodes" {
  project = var.project_id
  role    = "roles/container.defaultNodeServiceAccount"
  member  = "serviceAccount:${local.node_account}"

  depends_on = [google_service_account.nodes]
}

resource "google_container_cluster" "installation" {
  name                = var.cluster
  location            = var.region
  enable_autopilot    = true
  deletion_protection = true
  network             = google_compute_network.installation.id
  subnetwork          = google_compute_subnetwork.cluster.id

  ip_allocation_policy {
    cluster_secondary_range_name = "pods"
  }

  # The API server has no public address. Whoever works with the cluster from outside signs in to Google and goes through
  # the DNS endpoint, which asks for container.clusters.connect; it takes no Kubernetes token and no client certificate.
  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = true
  }

  master_authorized_networks_config {}

  control_plane_endpoints_config {
    dns_endpoint_config {
      allow_external_traffic    = true
      enable_k8s_tokens_via_dns = false
      enable_k8s_certs_via_dns  = false
    }
  }

  cluster_autoscaling {
    auto_provisioning_defaults {
      service_account = local.node_account
      oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    }
  }

  release_channel {
    channel = "REGULAR"
  }

  maintenance_policy {
    daily_maintenance_window {
      start_time = var.maintenance_start
    }
  }

  gateway_api_config {
    channel = "CHANNEL_STANDARD"
  }

  # A node that starts before its account may pull or report stays broken.
  depends_on = [
    google_project_iam_member.nodes,
    google_artifact_registry_repository_iam_member.nodes,
    google_compute_router_nat.installation,
  ]

  lifecycle {
    prevent_destroy = true
  }
}

# --- Images -----------------------------------------------------------------------------------------------------------

# No cleanup policy: a Deployment names its image by digest, and Google does not know which digests still run.
resource "google_artifact_registry_repository" "installation" {
  repository_id = var.repository
  location      = var.region
  format        = "DOCKER"
  description   = "Every image Fabrika builds and runs."

  depends_on = [google_project_service.installation]

  lifecycle {
    prevent_destroy = true
  }
}

# --- Balancer ---------------------------------------------------------------------------------------------------------

# The Gateway in the cluster takes the address and the map by name. Every application's DNS record points at the address.
resource "google_compute_global_address" "balancer" {
  name         = "${var.network}-balancer"
  address_type = "EXTERNAL"
  ip_version   = "IPV4"

  depends_on = [google_project_service.installation]

  lifecycle {
    prevent_destroy = true
  }
}

# Without a policy Google's balancer still speaks TLS 1.0.
resource "google_compute_ssl_policy" "balancer" {
  name            = "${var.network}-balancer"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"

  depends_on = [google_project_service.installation]
}

resource "google_certificate_manager_certificate_map" "installation" {
  name        = var.certificate_map
  description = "The hosts of Fabrika's applications and of the platform."

  depends_on = [google_project_service.installation]

  lifecycle {
    prevent_destroy = true
  }
}
