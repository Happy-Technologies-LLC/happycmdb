# Unified Credentials REST API

Complete REST API reference for v3.0 unified credentials system with intelligent affinity matching.

## Overview

The Unified Credentials API provides a protocol-based authentication system that automatically matches credentials to resources using affinity rules. This replaces the legacy provider-specific credential system with a flexible, extensible approach.

## Authentication

Every endpoint needs an authenticated caller: either a bearer JWT:

```bash
Authorization: Bearer YOUR_JWT_TOKEN
```

or, while API keys are enabled, an API key created through the API, sent in the key header (default `X-API-Key`; the header name is configurable). See [API Key Authentication](/api/authentication#api-key-authentication).

### Refusals common to every credential and credential-set route

Every route under `/credentials` and `/credential-sets` runs these checks first, in this order. The first one that fails answers; none of them looks up a credential or a credential set, so they say nothing about whether one exists (a credential or set of another organization stays `404`, as documented per endpoint).

1. `401 Unauthorized` - No credential, or a credential that does not verify (an invalid, expired or wrong-type token, or an unknown, disabled, expired or revoked API key). When API keys are switched off (`auth.apiKeys.enabled` false), a request that carries only an API key is refused the same way. Every case has the same body, `{"_error": "Unauthorized", "_message": "Authentication failed"}`, so the response does not say which.
2. `403 Forbidden` (`code: ORGANIZATION_REQUIRED`) - The caller has no well-formed organization claim (the claim is missing or is not UUID-shaped; the check is on shape only, so any 8-4-4-4-12 hexadecimal value passes, the nil UUID included; this holds for a token and for an API key alike):
   `{"success": false, "error": "Forbidden", "message": "Organization claim required", "_error": "Forbidden", "_message": "Organization claim required", "code": "ORGANIZATION_REQUIRED"}`
3. `403 Forbidden` - The verified identity has no user id: `{"success": false, "error": "Forbidden", "message": "Verified credential owner required"}`
4. `403 Forbidden` - The caller has the `agent` role (a service agent, not a human user): `{"success": false, "error": "Forbidden", "message": "Credential management requires a human user"}`

The bodies in 3 and 4 carry no `code` and no `_error`/`_message` mirror. A client that reads `code` to pick a message will mis-render them: show `message`.

The OAuth routes `POST /credentials/:id/oauth/authorize` and `GET /credentials/oauth/callback` are not an integration surface. They answer every authenticated caller with `403 {"success": false, "error": "Forbidden", "message": "Credential OAuth is unavailable"}` after the authentication check (1) and before checks 2 to 4, and without looking up an id.

## Base URL

```
http://localhost:3000/api/v1
```

---

## Credentials API

### Create Credential

Create a new credential with affinity matching rules.

**Endpoint**: `POST /api/v1/credentials`

**Request Body**:
```json
{
  "name": "AWS Production SSH Key",
  "description": "SSH key for production EC2 instances",
  "protocol": "ssh_key",
  "scope": "cloud_provider",
  "credentials": {
    "username": "ec2-user",
    "privateKey": "-----BEGIN RSA PRIVATE KEY-----\n...",
    "passphrase": "optional-passphrase"
  },
  "affinity": {
    "networks": ["10.0.0.0/8"],
    "hostname_patterns": ["*-prod-*", "*.example.com"],
    "os_types": ["linux"],
    "cloud_providers": ["aws"],
    "environments": ["production"],
    "priority": 8
  },
  "tags": ["production", "aws", "ec2"]
}
```

**Supported Protocols**:
- `oauth2` - OAuth 2.0
- `api_key` - API key/token
- `basic` - HTTP Basic authentication
- `bearer` - Bearer token
- `aws_iam` - AWS IAM credentials
- `azure_sp` - Azure Service Principal
- `gcp_sa` - GCP Service Account
- `ssh_key` - SSH private key
- `ssh_password` - SSH username/password
- `certificate` - X.509 certificate
- `kerberos` - Kerberos ticket
- `snmp_v2c` - SNMP v2c community string
- `snmp_v3` - SNMP v3 credentials
- `winrm` - Windows Remote Management

**Supported Scopes**:
- `cloud_provider` - Cloud platforms (AWS, Azure, GCP)
- `ssh` - SSH access
- `api` - REST/GraphQL APIs
- `network` - Network devices
- `database` - Database systems
- `container` - Container platforms
- `universal` - Any resource type

**Response** (201 Created): the stored credential with its secret redacted; `credentials` is always `***REDACTED***`.
```json
{
  "success": true,
  "data": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "AWS Production SSH Key",
    "description": "SSH key for production EC2 instances",
    "protocol": "ssh_key",
    "scope": "cloud_provider",
    "credentials": "***REDACTED***",
    "affinity": {
      "networks": ["10.0.0.0/8"],
      "hostname_patterns": ["*-prod-*", "*.example.com"],
      "os_types": ["linux"],
      "cloud_providers": ["aws"],
      "environments": ["production"],
      "priority": 8
    },
    "tags": ["production", "aws", "ec2"],
    "created_by": "user-id",
    "created_at": "2025-11-15T10:00:00.000Z",
    "updated_at": "2025-11-15T10:00:00.000Z",
    "last_validated_at": null,
    "validation_status": null
  },
  "message": "Credential created successfully"
}
```

**Error Responses**:
- `400 Bad Request` - Invalid credential data
- `409 Conflict` - Credential name already exists
- `401 Unauthorized` - Missing or invalid credential (see [Refusals common to every credential and credential-set route](#refusals-common-to-every-credential-and-credential-set-route))
- `403 Forbidden` (`code: c4_principal_admin_required`, `hive_c6_principal_admin_required`, `hivecell_c8_principal_admin_required` or `happyhive_c9_principal_admin_required`) - Non-admin sent the `happylab-c4`, `hive-c6`, `hivecell-c8` or `happyhive-c9` tag (see [The `happylab-c4` tag](#the-happylab-c4-tag), [The `hive-c6` tag](#the-hive-c6-tag), [The `hivecell-c8` tag](#the-hivecell-c8-tag) and [The `happyhive-c9` tag](#the-happyhive-c9-tag))
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

---

### List Credentials

Retrieve the caller's credentials in their organization (summaries only, no secret material).

**Endpoint**: `GET /api/v1/credentials`

**Query Parameters**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `protocol` | string | No | Filter by protocol (ssh_key, aws_iam, etc.) |
| `scope` | string | No | Filter by scope (cloud_provider, ssh, etc.) |
| `tags` | string | No | Comma-separated tags; a credential matches if it has any of them |
| `created_by` | string | No | Only your own credentials are listed; any other value returns an empty list |
| `limit` | number | No | Results per page (default: 100, max: 1000) |
| `offset` | number | No | Pagination offset (default: 0) |

**Example Request**:
```bash
curl "http://localhost:3000/api/v1/credentials?protocol=ssh_key&limit=20" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

**Response** (200 OK): newest first; `count` is the number of rows in this page.
```json
{
  "success": true,
  "data": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "AWS Production SSH Key",
      "description": "SSH key for production EC2 instances",
      "protocol": "ssh_key",
      "scope": "cloud_provider",
      "affinity": { "networks": ["10.0.0.0/8"], "priority": 8 },
      "tags": ["production", "aws", "ec2"],
      "created_at": "2025-11-15T10:00:00.000Z",
      "updated_at": "2025-11-15T10:00:00.000Z",
      "last_validated_at": null,
      "validation_status": null,
      "usage_count": 2,
      "connector_usage_count": 0
    }
  ],
  "count": 1
}
```

---

### Get Credential by ID

Retrieve a specific credential (includes full affinity rules but NOT sensitive credentials).

**Endpoint**: `GET /api/v1/credentials/:id`

**Example Request**:
```bash
curl "http://localhost:3000/api/v1/credentials/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

**Response** (200 OK): `credentials` is always `***REDACTED***`.
```json
{
  "success": true,
  "data": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "AWS Production SSH Key",
    "description": "SSH key for production EC2 instances",
    "protocol": "ssh_key",
    "scope": "cloud_provider",
    "credentials": "***REDACTED***",
    "affinity": {
      "networks": ["10.0.0.0/8"],
      "hostname_patterns": ["*-prod-*", "*.example.com"],
      "os_types": ["linux"],
      "cloud_providers": ["aws"],
      "environments": ["production"],
      "priority": 8
    },
    "tags": ["production", "aws", "ec2"],
    "created_by": "user-id",
    "created_at": "2025-11-15T10:00:00.000Z",
    "updated_at": "2025-11-15T10:00:00.000Z",
    "last_validated_at": "2025-11-15T16:00:00.000Z",
    "validation_status": "valid"
  }
}
```

**Error Responses**:
- `404 Not Found` - Credential does not exist
- `401 Unauthorized` - Missing or invalid credential (see [Refusals common to every credential and credential-set route](#refusals-common-to-every-credential-and-credential-set-route))
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)
- `500 Internal Server Error` - The stored credential cannot be decrypted or decoded: `{"success": false, "error": "Failed to get credential", "message": "Internal error"}`. The server log names the error class only, never its message.

---

### Update Credential

Update credential properties (name, affinity, tags, or credentials).

**Endpoint**: `PUT /api/v1/credentials/:id`

**Request Body**:
```json
{
  "name": "AWS Production SSH Key (Updated)",
  "affinity": {
    "networks": ["10.0.0.0/8", "172.16.0.0/12"],
    "priority": 9
  },
  "tags": ["production", "aws", "ec2", "high-priority"]
}
```

**Response** (200 OK): the updated credential, same shape as [Get Credential by ID](#get-credential-by-id); `credentials` is always `***REDACTED***`.
```json
{
  "success": true,
  "data": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "AWS Production SSH Key (Updated)",
    "credentials": "***REDACTED***",
    "affinity": {
      "networks": ["10.0.0.0/8", "172.16.0.0/12"],
      "priority": 9
    },
    "tags": ["production", "aws", "ec2", "high-priority"],
    "updated_at": "2025-11-15T15:00:00.000Z"
  },
  "message": "Credential updated successfully"
}
```

**Error Responses**:
- `404 Not Found` - Credential does not exist
- `400 Bad Request` - Invalid update data
  - A `credentials` value that is not an object, holds `***REDACTED***` anywhere, has an all-digit key (`0`, `1`, ...) or holds a string made only of `*` is refused with the fixed message `Invalid credentials update` before anything is written (HAP-1227, HAP-1279). These are the shapes the old edit dialog produced from the read placeholder.
- `409 Conflict` - Another of your credentials already has the new name
- `401 Unauthorized` - Missing or invalid credential (see [Refusals common to every credential and credential-set route](#refusals-common-to-every-credential-and-credential-set-route))
- `403 Forbidden` (`code: c4_principal_admin_required`, `hive_c6_principal_admin_required`, `hivecell_c8_principal_admin_required` or `happyhive_c9_principal_admin_required`) - Non-admin added the `happylab-c4`, `hive-c6`, `hivecell-c8` or `happyhive-c9` tag or edited a credential that carries one
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)
- `500 Internal Server Error` - The updated credential cannot be decrypted or decoded (a stored value that is not valid JSON, or a damaged envelope): `{"success": false, "error": "Failed to update credential", "message": "Internal error"}`. The update is rolled back, so nothing is changed (HAP-1814). Sending a new `credentials` object replaces the stored value and avoids this.

---

### Delete Credential

Delete a credential permanently.

**Endpoint**: `DELETE /api/v1/credentials/:id`

**Example Request**:
```bash
curl -X DELETE "http://localhost:3000/api/v1/credentials/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

**Response** (204 No Content): empty body.

**Error Responses**:
- `404 Not Found` - Credential does not exist
- `409 Conflict` - Credential is in use by discovery definitions, connector configurations or credential sets. The message carries counts of same-organization references only; a reference from another organization (or with no organization) is not counted but still refuses the delete, with a count-free message (`Cannot delete credential: it is currently in use`)
- `401 Unauthorized` - Missing or invalid credential (see [Refusals common to every credential and credential-set route](#refusals-common-to-every-credential-and-credential-set-route))
- `403 Forbidden` (`code: c4_principal_admin_required`, `hive_c6_principal_admin_required`, `hivecell_c8_principal_admin_required` or `happyhive_c9_principal_admin_required`) - Non-admin deleting a credential tagged `happylab-c4`, `hive-c6`, `hivecell-c8` or `happyhive-c9`
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

### The `happylab-c4` tag

The organization's `bearer` credential tagged `happylab-c4` is its HappyLab C4 sync principal. Only org admins (role `admin`) may create a credential with this tag, add it on update, edit or rotate a credential that carries it, remove it or delete that credential. Other roles get `403` with `{"success": false, "error": "Forbidden", "code": "c4_principal_admin_required", "message": "Only organization admins may manage the happylab-c4 credential tag"}`. The body names the rule only and echoes no input; a missing or foreign credential is still `404`. Other tags (including case variants) are unaffected.

### The `hive-c6` tag

The organization's `bearer` credential tagged `hive-c6` is its HIVE C6 receipts principal (HAP-1448). The same admin-only rule as `happylab-c4` applies: only org admins may create it, add the tag on update, edit, rotate or remove it, or delete the credential; others get `403` with `{"success": false, "error": "Forbidden", "code": "hive_c6_principal_admin_required", "message": "Only organization admins may manage the hive-c6 credential tag"}`. Keep one per organization: with two the sync refuses that organization (`c6_credential_ambiguous`). A credential with both tags is refused with the `happylab-c4` body first. The credential's token needs the HIVE scope `receipts:read`, granted on the HIVE side; HappyCMDB stores no scope for it (the `scope` field of a credential is its personal or organization visibility).

**What it feeds.** Every 15 minutes the API server syncs each such organization's receipts from HIVE's receipts projection (Suite Contracts v2 C6, `GET /v1/projection/receipts`) into `ai_receipt_index`, a read-only per-organization index of `receipt_id`, `request_id`, `service_id`, `release_digest`, `run_id`, `outcome_status`, `signed_by`, `signed_at` and the `as_of` of the page it came from. It holds no receipt body, previous-receipt hash, config digest or signer key, and no API route serves it yet. The HIVE origin comes from server configuration, `HIVE_C6_URL` (an http(s) URL without userinfo); unset, the sync does not start.

**Resuming.** The sync stores a watermark (the latest `signed_at` it holds, in `ai_sync_cursors.as_of` for stream `c6_receipts`) and asks HIVE for `since = watermark - 24 hours`, because the order of `signed_at` is not verified. Rows are insert-if-absent on (organization, receipt), so the overlap re-reads receipts without storing them twice, and a held row is never edited. A run that stops before the end of HIVE's listing saves HIVE's page cursor (`ai_sync_cursors.cursor`, behind a `walk:` prefix) and the next run resumes from it, so no receipt is skipped. A run stops at 200 pages (`c6_page_limit`), or after 50 overlap pages that held nothing newer than the watermark (`c6_overlap_capped`). Both are soft progress codes: the run is a success (`success: true`), the code is recorded in `last_error_code` and is cleared when the walk ends. HIVE expires a cursor after an hour; a 404 on the first request of a resumed run restarts the same walk from its start (same `since`, no cursor). The watermark moves only when a walk reaches the end of the listing. A failed run (HIVE 401/403 `c6_unauthenticated`, 404 `c6_not_found` on a cursor from the same run, 5xx, 429 or network `c6_unavailable`, a malformed or oversized (over 2 MiB) answer `c6_invalid_response`, or a missing, ambiguous or invalid credential `c6_no_credential`, `c6_credential_ambiguous`, `c6_credential_invalid`) keeps the rows it stored, the saved cursor and the watermark, and records the code in `last_error_code`. The worker's statements on the index and the cursors give up after 5 seconds on a row lock (`lock_timeout`, for example one held by a rebuild): the sync job for that organization fails and the next 15-minute run retries.

**Rebuilding one organization.** The app logins hold `SELECT` and `INSERT` on the index only, so a rebuild runs as the migration owner login:

```bash
export CMDB_RECEIPT_REBUILD_POSTGRES_HOST=<host>
export CMDB_RECEIPT_REBUILD_POSTGRES_PORT=5432
export CMDB_RECEIPT_REBUILD_POSTGRES_DB=<db>
export CMDB_RECEIPT_REBUILD_POSTGRES_USER=<migration owner>
export CMDB_RECEIPT_REBUILD_POSTGRES_PASSWORD=<password>
export CMDB_RECEIPT_REBUILD_POSTGRES_SSL=verify-full
export CMDB_RECEIPT_REBUILD_POSTGRES_SSL_CA_FILE=<ca bundle>
export CREDENTIAL_ENCRYPTION_KEY=<the key the credential was stored with>
export HIVE_C6_URL=<HIVE origin>

npx ts-node packages/api-server/src/scripts/rebuild-ai-receipt-index.ts --organization <uuid>            # dry run
npx ts-node packages/api-server/src/scripts/rebuild-ai-receipt-index.ts --organization <uuid> \
  --apply --operator <name> --sha256 <sha256 of the dry run>
```

The connection is defined only by `CMDB_RECEIPT_REBUILD_POSTGRES_{HOST,PORT,DB,USER,PASSWORD,SSL,SSL_CA_FILE}` (an unset `_SSL` on a non-loopback host is refused; the API server's `POSTGRES_SSL_*` toggles are ignored). The dry run reads in a read-only transaction, makes no HIVE call and prints `{ mode, organizationId, rows, sha256 }`, the sha256 being that of the receipt ids sorted ascending and joined by newlines. `--apply` needs `CREDENTIAL_ENCRYPTION_KEY` (at least 32 characters) and `HIVE_C6_URL`, and refuses with exit 2, writing nothing, when the live rows no longer match `--sha256`. Otherwise, in one transaction, it deletes the organization's rows and its `c6_receipts` cursor, resyncs from HIVE on that same connection and commits. An organization with more receipts than one run reads is resynced through the saved page cursor: the sync runs again, resuming from it, as often as needed inside the one transaction. The transaction rolls back (the old rows and cursor stay), the exit code is 1 and the fixed `c6_*` code is printed only when a run fails, or when a run that stopped at a bound (`c6_page_limit`, `c6_overlap_capped`) stored no receipt (a HIVE that never ends its listing). The rebuild holds its row locks for the whole of it; the worker's statements for that organization give up after 5 seconds (`lock_timeout`) and its sync job retries at the next tick. It prints before and after counts and hashes and compares every column except `projection_as_of`: `identicalExceptProjectionAsOf`, `missing`, `added`, `changed`. A difference is reported, not an error, because HIVE may have grown since the index was built. It prints counts, hashes and codes only, never the token, the key, a URL or a connection setting.

### The `hivecell-c8` tag

The organization's `bearer` credential tagged `hivecell-c8` is its Hive Cell cell-inventory principal (HAP-1354, Suite Contracts v2 C8). The same admin-only rule as `happylab-c4` applies: only org admins may create it, add the tag on update, edit, rotate or remove it, or delete the credential; others get `403` with `{"success": false, "error": "Forbidden", "code": "hivecell_c8_principal_admin_required", "message": "Only organization admins may manage the hivecell-c8 credential tag"}`. A credential with several principal tags is refused with the body of the first of `happylab-c4`, `hive-c6`, `hivecell-c8`, `happyhive-c9`. Keep one per organization: with two the sync refuses that organization (`c8_credential_ambiguous`); with none it reads nothing (`c8_no_credential`).

**What it feeds.** When the server names the cell (`HIVECELL_C8_URL`, an http(s) URL without userinfo; unset, the sync does not start), the API server reads `GET /v1/cell` every 15 minutes for each such organization, with that organization's own token, and keeps one `cell` CI per `cell_id` (source `hivecell-c8`, written only by the sync; REST, GraphQL and reconciliation refuse the class). It stores `name`, `endpoint`, `parent_cell_id`, `enforcement_version`, `sandbox_image_digest`, `cell_binary_version`, `cell_status` (the C8 `status`: `running`, `suspended` or `draining`) and `c8_as_of`, the time of the read. It does not store `last_seen`, lease data, payloads or any other field. A cell whose stored values already hold is not rewritten and gets no audit row (`c8_as_of` alone never counts as a change), so a heartbeat moving `last_seen` writes nothing.

**Retirement.** One run is one sync window. A held live cell that a successful read does not serve is set to `lifecycle: retired` (one audit row; none on repeat) and is live again if a later read serves it. Nothing is deleted. A failed read (`c8_unavailable`, `c8_unauthenticated`, `c8_not_found`, `c8_invalid_response`) is no information: nothing is written or retired, the cursor stays and `ai_sync_cursors.last_error_code` records the code.

### The `happyhive-c9` tag

The organization's `bearer` credential tagged `happyhive-c9` is its HappyHive delivery-definition principal (HAP-1447, Suite Contracts v2 C9). The same admin-only rule as `happylab-c4` applies: only org admins may create it, add the tag on update, edit, rotate or remove it, or delete the credential; others get `403` with `{"success": false, "error": "Forbidden", "code": "happyhive_c9_principal_admin_required", "message": "Only organization admins may manage the happyhive-c9 credential tag"}`.

Keep one per organization: with two the sync refuses that organization (`c9_credential_ambiguous`); with none it is not synced (`c9_no_credential`); an undecodable value or a token that is not 1 to 8192 printable ASCII characters without spaces is `c9_credential_invalid`. The principal must be a member of exactly one HappyHive organization, because CMDB sends no organization header. The token is sent as stored and is not refreshed: issue it with a lifetime that outlives the sync interval and rotate the credential before it expires.

**What it feeds.** When the server names HappyHive (`HAPPYHIVE_C9_URL`, an http(s) URL without userinfo; unset, the sync does not start), the API server reads `GET /api/v1/delivery-definitions?service_id=` every 15 minutes for each `live` business service of each such organization, with that organization's own token. It writes nothing to HappyHive. The release CI of a definition's active version (the `agent-release` CI with that `release_digest`) is mapped to the service as `provides`, and `provides` mappings of the service to other `agent-release` CIs are removed; a definition with no active version removes them all. Each row added or removed appends one `audit_log` row (actor `sync:c9_definitions`). Mappings of other types and `provides` mappings to other CI classes are not changed.

A service with no definition (`404 definition_not_found`) is left as it is. Outcomes are recorded in `ai_sync_cursors.last_error_code`:

| Code | Effect |
|------|--------|
| `c9_release_ci_missing` | No usable CI for the active release yet: older release mappings are still removed, nothing is added, retried on the next run |
| `service_not_found` | The definition names a service this organization does not have, or the service disappeared during the run: skipped |
| `c9_unauthenticated`, `c9_unavailable`, `c9_not_found`, `c9_invalid_response` | The run stops; the failing service and those after it keep their mappings |

---

### Match Credential

Find the best matching credential for a given context using affinity scoring.

**Endpoint**: `POST /api/v1/credentials/match`

**Permission**: `write`. It decrypts the caller's credentials server-side to score them; a `viewer` gets `403` before any lookup.

**Request Body** (field names per the route's `credentialMatchContextSchema`; all optional):
```json
{
  "ip": "10.0.1.50",
  "hostname": "web-prod-01.example.com",
  "os_type": "linux",
  "environment": "production",
  "cloud_provider": "aws",
  "required_protocol": "ssh_key",
  "required_scope": "cloud_provider"
}
```

`ip` must be a bare IPv4 address (dotted quad, at most 15 characters; no prefix length, no IPv6) and `hostname` at most 253 characters, otherwise the route answers `400` before any credential is read. The same applies to Rank and to `POST /api/v1/credential-sets/:id/select` (`context.ip`, `context.hostname`). Affinity lists are capped the same way on create and update: at most 50 `networks` of at most 64 characters and 50 `hostname_patterns` of at most 253. The database services enforce these caps too, so a non-REST caller meets the same limits.

**Response** (200 OK): the highest-scoring credential (see [Match Score Calculation](#match-score-calculation)). Secrets are never returned; `credential.credentials` is always `***REDACTED***`. Against the request above, this credential scores 30 (network) + 25 (hostname) + 20 (OS) + 10 (environment) + 10 (priority 5 × 2) = 95.
```json
{
  "success": true,
  "data": {
    "credential": {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "AWS Production SSH Key",
      "description": null,
      "protocol": "ssh_key",
      "scope": "cloud_provider",
      "credentials": "***REDACTED***",
      "affinity": {
        "networks": ["10.0.0.0/16"],
        "hostname_patterns": ["*-prod-*"],
        "os_types": ["linux"],
        "environments": ["production"],
        "priority": 5
      },
      "tags": ["production"],
      "created_by": "user-id",
      "created_at": "2025-11-15T14:30:00.000Z",
      "updated_at": "2025-11-15T14:30:00.000Z",
      "last_validated_at": null,
      "validation_status": null
    },
    "score": 95,
    "reasons": [
      "Network match: 10.0.0.0/16",
      "Hostname match: *-prod-*",
      "OS type match: linux",
      "Environment match: production",
      "Priority boost: +10 (priority 5)"
    ]
  }
}
```

**Error Responses**:
- `404 Not Found` - No credential of the caller passes the protocol/scope filters, or every one that does fails to decrypt or decode (each such candidate is skipped; the server log names its error class only)
- `400 Bad Request` - Invalid context data
- `401 Unauthorized` - Missing or invalid credential (see [Refusals common to every credential and credential-set route](#refusals-common-to-every-credential-and-credential-set-route))
- `403 Forbidden` - Caller lacks the `write` permission: `{"success": false, "error": "Forbidden", "message": "Permission 'write' required", "_error": "Forbidden", "_message": "Permission 'write' required", "code": "PERMISSION_REQUIRED", "required": {"permission": "write"}, "role": "viewer"}` (`role` is the caller's own role; read `code`, show `message`)
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

---

### Rank Credentials

Rank all credentials by match score for a given context.

**Endpoint**: `POST /api/v1/credentials/rank`

**Permission**: `write`. It decrypts the caller's credentials server-side to score them; a `viewer` gets `403` before any lookup.

**Request Body**: same fields as Match.
```json
{
  "ip": "10.0.1.50",
  "hostname": "web-prod-01.example.com",
  "os_type": "linux",
  "environment": "production",
  "required_protocol": "ssh_key"
}
```

**Response** (200 OK): every credential of the caller that has the required protocol/scope, sorted by `score` descending; none is excluded for a low score. A credential that fails to decrypt or decode is left out (the server log names its error class only), so the list can be empty. Secrets are never returned; `credential.credentials` is always `***REDACTED***`. Against the request above: the first scores 30 + 25 + 20 + 10 + 10 (priority 5 × 2) = 95, the second 20 (OS only), the third has no affinity rules and gets the base score 1.
```json
{
  "success": true,
  "data": [
    {
      "credential": {
        "id": "550e8400-e29b-41d4-a716-446655440000",
        "name": "AWS Production SSH Key",
        "description": null,
        "protocol": "ssh_key",
        "scope": "cloud_provider",
        "credentials": "***REDACTED***",
        "affinity": {
          "networks": ["10.0.0.0/16"],
          "hostname_patterns": ["*-prod-*"],
          "os_types": ["linux"],
          "environments": ["production"],
          "priority": 5
        },
        "tags": ["production"],
        "created_by": "user-id",
        "created_at": "2025-11-15T14:30:00.000Z",
        "updated_at": "2025-11-15T14:30:00.000Z",
        "last_validated_at": null,
        "validation_status": null
      },
      "score": 95,
      "reasons": [
        "Network match: 10.0.0.0/16",
        "Hostname match: *-prod-*",
        "OS type match: linux",
        "Environment match: production",
        "Priority boost: +10 (priority 5)"
      ]
    },
    {
      "credential": {
        "id": "660f9511-f3ac-52e5-b827-557766551111",
        "name": "Generic Linux SSH Key",
        "description": null,
        "protocol": "ssh_key",
        "scope": "ssh",
        "credentials": "***REDACTED***",
        "affinity": {
          "os_types": ["linux"]
        },
        "tags": [],
        "created_by": "user-id",
        "created_at": "2025-11-15T14:30:00.000Z",
        "updated_at": "2025-11-15T14:30:00.000Z",
        "last_validated_at": null,
        "validation_status": null
      },
      "score": 20,
      "reasons": ["OS type match: linux"]
    },
    {
      "credential": {
        "id": "880a1733-a5ce-44a7-8049-779988773333",
        "name": "Fallback SSH Key",
        "description": null,
        "protocol": "ssh_key",
        "scope": "ssh",
        "credentials": "***REDACTED***",
        "affinity": {},
        "tags": [],
        "created_by": "user-id",
        "created_at": "2025-11-15T14:30:00.000Z",
        "updated_at": "2025-11-15T14:30:00.000Z",
        "last_validated_at": null,
        "validation_status": null
      },
      "score": 1,
      "reasons": ["Default match (no affinity specified)"]
    }
  ],
  "count": 3
}
```

**Error Responses**:
- `400 Bad Request` - Invalid context data
- `401 Unauthorized` - Missing or invalid credential (see [Refusals common to every credential and credential-set route](#refusals-common-to-every-credential-and-credential-set-route))
- `403 Forbidden` - Caller lacks the `write` permission: the same `PERMISSION_REQUIRED` body as [Match Credential](#match-credential)
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

---

### Validate Credential

Test if a credential is valid by attempting to use it.

**Endpoint**: `POST /api/v1/credentials/:id/validate`

**Permission**: `write`. It records `validation_status` and `last_validated_at`; a `viewer` gets `403` before any lookup.

**Example Request**:
```bash
curl -X POST "http://localhost:3000/api/v1/credentials/550e8400-e29b-41d4-a716-446655440000/validate" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

**Response** (200 OK): `validate` checks the stored credential's structure for its protocol (it does not contact the target); `details` echoes the credential's protocol and scope.
```json
{
  "success": true,
  "data": {
    "valid": true,
    "message": "Credential structure is valid",
    "validated_at": "2025-11-15T16:00:00.000Z",
    "details": {
      "protocol": "ssh_key",
      "scope": "cloud_provider"
    }
  }
}
```

**Failure Response** (200 OK): a credential that fails validation is still a `200` with `valid: false`. A structural failure names the missing piece (for example `Missing certificate or private key`). If validation itself errors (for example the stored credential cannot be read), the message is the fixed text `Credential validation failed` (HAP-1800), shown below.
```json
{
  "success": true,
  "data": {
    "valid": false,
    "message": "Credential validation failed",
    "validated_at": "2025-11-15T16:00:00.000Z"
  }
}
```

---

## Credential Sets API

Credential sets allow trying multiple credentials in sequence with configurable strategies.

### Create Credential Set

**Endpoint**: `POST /api/v1/credential-sets`

**Request Body**:
```json
{
  "name": "Production Linux Servers",
  "description": "Fallback credentials for production Linux servers",
  "credential_ids": [
    "550e8400-e29b-41d4-a716-446655440000",
    "660f9511-f3ac-52e5-b827-557766551111"
  ],
  "strategy": "sequential",
  "stop_on_success": true,
  "tags": ["production", "linux"]
}
```

`name` and `credential_ids` (at least one; each must be one of your credentials in this organization) are required; `strategy` defaults to `sequential` and `stop_on_success` to `true`. The server stores `stop_on_success` for the caller; select does not act on it.

**Strategies** (applied by [Select Credentials from Set](#select-credentials-from-set)):
- `sequential` - Return the credentials in `credential_ids` order
- `parallel` - Same order as `sequential`, as a hint for a caller that tries them concurrently
- `adaptive` - Rank the credentials by affinity score against the select `context` (highest first); ties keep `credential_ids` order

**Response** (201 Created):
```json
{
  "success": true,
  "data": {
    "id": "770e0622-e4bd-43f6-a938-668877662222",
    "name": "Production Linux Servers",
    "description": "Fallback credentials for production Linux servers",
    "credential_ids": [
      "550e8400-e29b-41d4-a716-446655440000",
      "660f9511-f3ac-52e5-b827-557766551111"
    ],
    "strategy": "sequential",
    "stop_on_success": true,
    "tags": ["production", "linux"],
    "created_by": "user-id",
    "created_at": "2025-11-15T10:00:00.000Z",
    "updated_at": "2025-11-15T10:00:00.000Z"
  },
  "message": "Credential set created successfully"
}
```

**Error Responses**:
- `400 Bad Request` - Invalid body, or one or more `credential_ids` are not your credentials
- `409 Conflict` - You already have a credential set with this name
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

---

### List Credential Sets

**Endpoint**: `GET /api/v1/credential-sets`

**Response** (200 OK): each set with its member credentials as summaries (no secrets), newest first.
```json
{
  "success": true,
  "data": [
    {
      "id": "770e0622-e4bd-43f6-a938-668877662222",
      "name": "Production Linux Servers",
      "description": "Fallback credentials for production Linux servers",
      "credentials": [
        { "id": "550e8400-e29b-41d4-a716-446655440000", "name": "AWS Production SSH Key", "protocol": "ssh_key", "scope": "cloud_provider", "affinity": { "priority": 8 }, "priority": 8 },
        { "id": "660f9511-f3ac-52e5-b827-557766551111", "name": "Generic Linux SSH Key", "protocol": "ssh_key", "scope": "ssh", "affinity": {}, "priority": 5 }
      ],
      "strategy": "sequential",
      "stop_on_success": true,
      "tags": ["production", "linux"],
      "created_at": "2025-11-15T10:00:00.000Z",
      "updated_at": "2025-11-15T10:00:00.000Z",
      "usage_count": 0
    }
  ],
  "count": 1
}
```

`usage_count` counts discovery definitions of the set's own organization that reference the set; references from other organizations are not counted.

---

### Get Credential Set

**Endpoint**: `GET /api/v1/credential-sets/:id`

**Response** (200 OK): one set in the [List Credential Sets](#list-credential-sets) item shape; `credentials` lists the members in `credential_ids` order and `priority` is the member's `affinity.priority` (5 when unset).
```json
{
  "success": true,
  "data": {
    "id": "770e0622-e4bd-43f6-a938-668877662222",
    "name": "Production Linux Servers",
    "description": "Fallback credentials for production Linux servers",
    "credentials": [
      { "id": "550e8400-e29b-41d4-a716-446655440000", "name": "AWS Production SSH Key", "protocol": "ssh_key", "scope": "cloud_provider", "affinity": { "priority": 8 }, "priority": 8 },
      { "id": "660f9511-f3ac-52e5-b827-557766551111", "name": "Generic Linux SSH Key", "protocol": "ssh_key", "scope": "ssh", "affinity": {}, "priority": 5 }
    ],
    "strategy": "sequential",
    "stop_on_success": true,
    "tags": ["production", "linux"],
    "created_at": "2025-11-15T10:00:00.000Z",
    "updated_at": "2025-11-15T10:00:00.000Z",
    "usage_count": 0
  }
}
```

**Error Responses**:
- `404 Not Found` - The set does not exist
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

---

### Update Credential Set

**Endpoint**: `PUT /api/v1/credential-sets/:id`

**Request Body** (every field optional; same fields as create):
```json
{
  "strategy": "adaptive",
  "credential_ids": [
    "550e8400-e29b-41d4-a716-446655440000",
    "660f9511-f3ac-52e5-b827-557766551111",
    "880a1733-a5ce-44a7-8049-779988773333"
  ]
}
```

**Response** (200 OK): the updated set, same shape as the create response.
```json
{
  "success": true,
  "data": {
    "id": "770e0622-e4bd-43f6-a938-668877662222",
    "name": "Production Linux Servers",
    "description": "Fallback credentials for production Linux servers",
    "credential_ids": [
      "550e8400-e29b-41d4-a716-446655440000",
      "660f9511-f3ac-52e5-b827-557766551111",
      "880a1733-a5ce-44a7-8049-779988773333"
    ],
    "strategy": "adaptive",
    "stop_on_success": true,
    "tags": ["production", "linux"],
    "created_by": "user-id",
    "created_at": "2025-11-15T10:00:00.000Z",
    "updated_at": "2025-11-15T15:00:00.000Z"
  },
  "message": "Credential set updated successfully"
}
```

**Error Responses**:
- `400 Bad Request` - Invalid body, or one or more `credential_ids` are not your credentials
- `404 Not Found` - The set does not exist
- `409 Conflict` - You already have a credential set with the new name
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

---

### Delete Credential Set

**Endpoint**: `DELETE /api/v1/credential-sets/:id`

**Response** (204 No Content): empty body.

**Error Responses**:
- `404 Not Found` - The set does not exist
- `409 Conflict` - The set is used by a discovery definition. The message carries the count of same-organization references only; a reference from another organization (or with no organization) is not counted but still refuses the delete, with a count-free message (`Cannot delete credential set: it is currently in use`)
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)

---

### Select Credentials from Set

Select credentials from a set using the configured strategy and context.

**Endpoint**: `POST /api/v1/credential-sets/:id/select`

**Permission**: `write`. It reads the set's member secrets server-side; a `viewer` gets `403` before any lookup.

**Request Body** (field names per the route's `selectCredentialsSchema`: `context` and `strategy`, both optional; the legacy underscore-prefixed `_context` / `_strategy` are not accepted and are stripped, so a body that uses them selects with an empty context and the set's own strategy):
```json
{
  "context": {
    "hostname": "web-prod-01.example.com",
    "ip": "10.0.1.50",
    "os_type": "linux"
  },
  "strategy": "adaptive"
}
```

**Response** (200 OK): the set's member credentials ordered by `strategy` (default: the set's stored strategy; see [Strategies](#create-credential-set)); `context` is used only by `adaptive`. Secrets are never returned; `credentials` is always `***REDACTED***`.
```json
{
  "success": true,
  "data": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "AWS Production SSH Key",
      "description": "SSH key for production EC2 instances",
      "protocol": "ssh_key",
      "scope": "cloud_provider",
      "credentials": "***REDACTED***",
      "affinity": {},
      "tags": ["production"],
      "created_by": "user-id",
      "created_at": "2025-11-15T14:30:00.000Z",
      "updated_at": "2025-11-15T14:30:00.000Z",
      "last_validated_at": null,
      "validation_status": null
    }
  ],
  "count": 1
}
```

**Error Responses**:
- `400 Bad Request` - Invalid `context` or `strategy`
- `401 Unauthorized` - Missing or invalid credential (see [Refusals common to every credential and credential-set route](#refusals-common-to-every-credential-and-credential-set-route))
- `403 Forbidden` - Caller lacks the `write` permission: the same `PERMISSION_REQUIRED` body as [Match Credential](#match-credential)
- `403 Forbidden` - Also the refusals listed under [Authentication](#authentication)
- `404 Not Found` - The set does not exist
- `500 Internal Server Error` - A member credential cannot be decrypted or decoded: `{"success": false, "error": "Failed to select credentials", "message": "Internal error"}`. The whole select fails (no partial list); the server log names the error class only, never its message (HAP-1814).

---

## Affinity Matching

The unified credentials system uses intelligent affinity matching to automatically select the best credential for a given resource.

### Matching Rules

`required_protocol` and `required_scope` are filters, not scoring rules: only the caller's credentials whose `protocol` / `scope` equal them are considered at all. Each remaining credential is scored against its `affinity`:

| Rule | Matches when | Points |
|------|--------------|--------|
| Network | `ip` falls within one of `networks` (CIDR) | +30 |
| Hostname pattern | `hostname` matches one of `hostname_patterns` (wildcard) | +25 |
| OS type | `os_type` is in `os_types` | +20 |
| Device type | `device_type` is in `device_types` | +15 |
| Environment | `environment` is in `environments` | +10 |
| Cloud provider | `cloud_provider` is in `cloud_providers` | +20 |
| Priority | `priority` (1-10) is set; applies regardless of the context | + `priority` × 2 |

### Match Score Calculation

- The score is the sum of the points above; each rule counts at most once.
- A credential with no matching rule and no `priority` gets the base score 1 (reason `Default match (no affinity specified)`).
- There is no 0-100 scale: the maximum is 30 + 25 + 20 + 15 + 10 + 20 + 20 = 140.
- No credential is excluded for a low score. Rank returns every considered credential sorted by score (highest first); Match returns the first of that list.
- A considered credential that fails to decrypt or decode is skipped, not scored; the server log records its id and error class only. Match returns `404` when no credential passes the protocol/scope filters or when every one that does is skipped this way.

### Example Affinity Configuration

```json
{
  "affinity": {
    "networks": ["10.0.0.0/8", "172.16.0.0/12"],
    "hostname_patterns": ["*-prod-*", "*.example.com", "prod-*"],
    "os_types": ["linux", "ubuntu", "centos"],
    "device_types": ["server", "virtual-machine"],
    "environments": ["production"],
    "cloud_providers": ["aws"],
    "priority": 9
  }
}
```

This configuration scores points for:
- Any IP in 10.0.0.0/8 or 172.16.0.0/12
- Hostnames containing "-prod-" or ending with ".example.com" or starting with "prod-"
- Linux-based operating systems
- Server or VM device types
- Production environment
- AWS cloud provider
- Priority 9 (+18 whenever the credential is scored)

---

## Migration from v2.0

### Breaking Changes

1. **Credential Storage**: Credentials moved from environment variables to PostgreSQL database
2. **API Endpoints**: New `/api/v1/credentials` endpoints replace provider-specific endpoints
3. **Credential Format**: Protocol-based structure replaces provider-based structure

### Migration Steps

1. **Export existing credentials** from environment variables
2. **Create new credentials** using the unified API with appropriate protocols:
   - AWS credentials → `aws_iam` protocol
   - Azure credentials → `azure_sp` protocol
   - GCP credentials → `gcp_sa` protocol
   - SSH credentials → `ssh_key` or `ssh_password` protocol
3. **Configure affinity rules** for intelligent matching
4. **Update discovery definitions** to use new credential IDs
5. **Remove deprecated environment variables**

### Example Migration

**Before (v2.0 environment variables)**:
```bash
AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE
AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
AWS_REGION=us-east-1
```

**After (v3.0 unified credential)**:
```json
{
  "name": "AWS Production Account",
  "protocol": "aws_iam",
  "scope": "cloud_provider",
  "credentials": {
    "accessKeyId": "AKIAIOSFODNN7EXAMPLE",
    "secretAccessKey": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "region": "us-east-1"
  },
  "affinity": {
    "cloud_providers": ["aws"],
    "environments": ["production"]
  }
}
```

---

## Security Considerations

1. **Encryption at Rest**: All credentials are encrypted using AES-256-GCM before storage
2. **Encryption Key**: Set `ENCRYPTION_KEY` environment variable (minimum 32 characters)
3. **Access Control**: Credentials are only accessible to authenticated users
4. **Audit Logging**: All credential operations are logged for security audits
5. **Sensitive Data**: Credential secrets are NEVER returned in list operations
6. **HTTPS Required**: Always use HTTPS in production to protect credentials in transit

---

## Best Practices

1. **Use Affinity Matching**: Configure affinity rules to automatically select correct credentials
2. **Tag Credentials**: Use tags for organization and filtering
3. **Credential Sets**: Group related credentials for fallback strategies
4. **Regular Validation**: Periodically validate credentials using the `/validate` endpoint
5. **Least Privilege**: Create credentials with minimum required permissions
6. **Rotation**: Regularly rotate credentials and update via the API
7. **Monitoring**: Track `usage_count`, `connector_usage_count` and `last_validated_at` ([List Credentials](#list-credentials)) to identify unused or stale credentials. The two usage counts include references from the credential's own organization only

---

## See Also

- [Discovery API](/api/rest/discovery.md) - Discovery definitions using credentials
- [Authentication API](/api/authentication.md) - User authentication and API keys
- [Components: Credentials](/components/credentials.md) - Unified credential system overview
