// The forms of Google Cloud's identifiers this provider stores and puts into a request's path. One home, so the codecs
// of what Control persists and the clients that send a name never drift apart. Each form is the narrower one the
// installation creates where Google allows more, and none but a host's admits `.` and none `/`, `?`, `#` or `%`, so a
// name is always one path segment.
//
// UNVERIFIED: the forms follow Google's published naming rules (projects, Compute Engine regions, GKE clusters,
// Artifact Registry repositories, Cloud Build's build ids); none was checked against a project.

/** A project's id: 6 to 30 lowercase letters, digits and hyphens, a letter first, no hyphen last. */
export const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
/** A region: `europe-west3`, `us-central1`, `northamerica-northeast1`. */
export const REGION = /^[a-z]{2,16}-[a-z]{2,16}[0-9]{1,2}$/
/** A GKE cluster's name: 1 to 40 lowercase letters, digits and hyphens, a letter first, no hyphen last. */
export const CLUSTER = /^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/
/**
 * An Artifact Registry repository's id as the installation creates one: lowercase letters, digits and hyphens, a letter
 * first, no hyphen last, at most 63 (Google also takes periods and underscores, which this provider does not write).
 */
export const ARTIFACT_REPOSITORY = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
/**
 * A Cloud Storage bucket's name as the installation creates one: 3 to 63 lowercase letters, digits and hyphens, a letter
 * or digit first and last (Google also takes underscores and periods, which this provider does not write).
 */
export const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
/** A service account's address in a project: `<6 to 30 characters>@<project>.iam.gserviceaccount.com`. */
export const SERVICE_ACCOUNT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/
/** A workload identity pool: `projects/<number>/locations/global/workloadIdentityPools/<pool>`. Google takes the project's number here, not its id. */
export const IDENTITY_POOL = /^projects\/[1-9][0-9]{0,18}\/locations\/global\/workloadIdentityPools\/[a-z][a-z0-9-]{2,30}[a-z0-9]$/
/** One version of a Secret Manager secret, by number: `projects/<project>/secrets/<secret>/versions/<n>`, never `latest`. */
export const SECRET_VERSION = /^projects\/[a-z0-9-]{1,30}\/secrets\/[A-Za-z0-9_-]{1,255}\/versions\/[1-9]\d{0,9}$/
/** The name of a Certificate Manager resource, the installation's certificate map included. */
export const CERTIFICATE_RESOURCE = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
/** A public host a certificate is asked for: a lowercase DNS name of two labels or more, no wildcard, no IP address. Never a path segment. */
export const HOST = /^(?=.{4,253}$)(?!.*\.[0-9]+$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/
/** A Cloud SQL instance's name: with a project's id of 30 characters it stays under the 98 Google takes for both. */
export const SQL_INSTANCE = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
/** A secret's name in Secret Manager, a letter first as every name the installation gives. */
export const SECRET_NAME = /^[a-z][a-z0-9-]{0,254}$/
/** A VPC network's name. */
export const VPC_NETWORK = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
/** An image's digest. */
export const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/
/** A Cloud Build build's id: a lowercase UUID. */
export const BUILD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
