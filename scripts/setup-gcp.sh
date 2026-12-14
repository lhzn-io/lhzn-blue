#!/bin/bash
# One-time Google Cloud setup for the ingest jobs. Safe to re-run.
# Settings come from ~/.config/lhzn-blue/env (never committed): GCP_PROJECT, GCP_REGION,
# JOB_SA (service account email; also used by Cloud Scheduler), CF_TOKEN_SECRET (secret name).
#
# The jobs write the published JSON to Cloudflare Workers KV. The one thing Google Cloud keeps is the snapshot
# job's saved copies of the server's datasets (SNAPSHOT_STORE, a gs:// bucket and prefix): about 50 MB three
# times a week, moved to Coldline storage after 30 days (about $0.05 a month for a year of copies).
# The Cloudflare token (Workers KV edit only) lives in Secret Manager; add it yourself with:
#   printf '%s' "<token>" | gcloud secrets versions add "$CF_TOKEN_SECRET" --data-file=- --project "$GCP_PROJECT"
set -euo pipefail
set -a; . "$HOME/.config/lhzn-blue/env"; set +a
: "${GCP_PROJECT:?}" "${GCP_REGION:?}" "${JOB_SA:?}" "${CF_TOKEN_SECRET:?}" "${SNAPSHOT_STORE:?}" "${FORECAST_STORE:?}"
P=(--project "$GCP_PROJECT")

gcloud services enable cloudbuild.googleapis.com cloudscheduler.googleapis.com run.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com "${P[@]}"

gcloud artifacts repositories describe lhzn-blue --location "$GCP_REGION" "${P[@]}" >/dev/null 2>&1 ||
  gcloud artifacts repositories create lhzn-blue --repository-format docker --location "$GCP_REGION" "${P[@]}" \
    --description "longhorizon.blue ingest images"

SA_NAME="${JOB_SA%%@*}"
gcloud iam service-accounts describe "$JOB_SA" "${P[@]}" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$SA_NAME" "${P[@]}" --display-name "longhorizon.blue ingest"

# Cloud Build runs as the same account: push to this one image repository, read the build source.
gcloud artifacts repositories add-iam-policy-binding lhzn-blue --location "$GCP_REGION" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/artifactregistry.writer >/dev/null
gcloud storage buckets add-iam-policy-binding "gs://${GCP_PROJECT}_cloudbuild" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/storage.objectViewer >/dev/null

# Keep only the newest images: every deploy pushes one (about 1 GB with the field libraries), and the
# repository's free allowance is 0.5 GB. The policy deletes older tagged images automatically.
POLICY="$(mktemp)"
cat > "$POLICY" <<'JSON'
[
  {"name": "keep-newest-5", "action": {"type": "Keep"}, "mostRecentVersions": {"keepCount": 5}},
  {"name": "delete-older", "action": {"type": "Delete"}, "condition": {"tagState": "any", "olderThan": "1d"}}
]
JSON
gcloud artifacts repositories set-cleanup-policies lhzn-blue --location "$GCP_REGION" "${P[@]}" \
  --policy "$POLICY" --no-dry-run >/dev/null
rm -f "$POLICY"

gcloud secrets describe "$CF_TOKEN_SECRET" "${P[@]}" >/dev/null 2>&1 ||
  gcloud secrets create "$CF_TOKEN_SECRET" "${P[@]}" --replication-policy automatic
gcloud secrets add-iam-policy-binding "$CF_TOKEN_SECRET" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/secretmanager.secretAccessor >/dev/null
# Snapshots and the forecast archive (same bucket): the jobs may create objects but not overwrite or delete
# them (object creator only).
SNAP_BUCKET="${SNAPSHOT_STORE#gs://}"; SNAP_BUCKET="${SNAP_BUCKET%%/*}"
SNAP_PREFIX="${SNAPSHOT_STORE#gs://$SNAP_BUCKET}"; SNAP_PREFIX="${SNAP_PREFIX#/}"
FC_PREFIX="${FORECAST_STORE#gs://$SNAP_BUCKET}"; FC_PREFIX="${FC_PREFIX#/}"
NWPS_STORE="${NWPS_STORE:-${FORECAST_STORE%/*}/nwps-okx}"  # the NWPS wave model runs (same bucket)
NWPS_PREFIX="${NWPS_STORE#gs://$SNAP_BUCKET}"; NWPS_PREFIX="${NWPS_PREFIX#/}"
PANELS_STORE="${PANELS_STORE:-${FORECAST_STORE%/*}/lisicos-panels}"  # the LISICOS panel images (same bucket)
PANELS_PREFIX="${PANELS_STORE#gs://$SNAP_BUCKET}"; PANELS_PREFIX="${PANELS_PREFIX#/}"
HFRADAR_STORE="${HFRADAR_STORE:-${FORECAST_STORE%/*}/hfradar-usegc}"  # the Sound's HF radar days (same bucket)
HFRADAR_PREFIX="${HFRADAR_STORE#gs://$SNAP_BUCKET}"; HFRADAR_PREFIX="${HFRADAR_PREFIX#/}"
gcloud storage buckets add-iam-policy-binding "gs://$SNAP_BUCKET" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/storage.objectCreator >/dev/null
# Read only, and only the NWPS and NECOFS wave archives: the waves' day files (waves_days.py) are built from them. An
# IAM condition on the object names and on listing prefixes (it needs uniform bucket-level access); the rest of the
# bucket stays create-only for the jobs.
NECOFS_WAVES_STORE="${NECOFS_WAVES_STORE:-${FORECAST_STORE%/*}/necofs-waves}"
NEC_PREFIX="${NECOFS_WAVES_STORE#gs://$SNAP_BUCKET}"; NEC_PREFIX="${NEC_PREFIX#/}"
WAVES_COND="$(mktemp)"
O="projects/_/buckets/$SNAP_BUCKET/objects/"
LP='api.getAttribute("storage.googleapis.com/objectListPrefix", "")'
cat > "$WAVES_COND" <<JSON
{"title": "wave-archives-read", "description": "Read the NWPS and NECOFS wave archives only (waves_days.py)",
 "expression": "(resource.type == \"storage.googleapis.com/Object\" && (resource.name.startsWith(\"$O${NWPS_PREFIX%/}/\") || resource.name.startsWith(\"$O${NEC_PREFIX%/}/\"))) || (resource.type == \"storage.googleapis.com/Bucket\" && (${LP//\"/\\\"}.startsWith(\"${NWPS_PREFIX%/}/\") || ${LP//\"/\\\"}.startsWith(\"${NEC_PREFIX%/}/\")))"}
JSON
gcloud storage buckets add-iam-policy-binding "gs://$SNAP_BUCKET" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/storage.objectViewer --condition-from-file "$WAVES_COND" >/dev/null
rm -f "$WAVES_COND"
# Read only, and only the forecast archive (HRRR at the stations, with GFS and HRDPS beside it): forecast-days
# --span builds past days of the forecast plots from it (forecast_days.py). The jobs still cannot overwrite or delete
# there (object creator above). A second conditional binding, so the wave condition stays as it is.
FC_COND="$(mktemp)"
cat > "$FC_COND" <<JSON
{"title": "forecast-archive-read", "description": "Read the forecast archive only (forecast_days.py backfills)",
 "expression": "(resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(\"$O${FC_PREFIX%/}/\")) || (resource.type == \"storage.googleapis.com/Bucket\" && ${LP//\"/\\\"}.startsWith(\"${FC_PREFIX%/}/\"))"}
JSON
gcloud storage buckets add-iam-policy-binding "gs://$SNAP_BUCKET" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/storage.objectViewer --condition-from-file "$FC_COND" >/dev/null
rm -f "$FC_COND"
# The reliability job (reliability.py) reads and lists the receipt ledger (LEDGER_STORE) and rewrites its own
# summaries there each night. Read and list: the whole ledger prefix. Read, write and replace: only the state
# files, fold.json, reliability.json and the upstream/ month counts (upstream.py); the poll objects stay
# create-only, so no job can change or delete them.
LEDGER_STORE="${LEDGER_STORE:-${FORECAST_STORE%/*}/ledger}"
LED_PREFIX="${LEDGER_STORE#gs://$SNAP_BUCKET}"; LED_PREFIX="${LED_PREFIX#/}"; LED_PREFIX="${LED_PREFIX%/}"
LEDGER_COND="$(mktemp)"
cat > "$LEDGER_COND" <<JSON
{"title": "ledger-read", "description": "Read and list the receipt ledger (reliability.py)",
 "expression": "(resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(\"$O$LED_PREFIX/\")) || (resource.type == \"storage.googleapis.com/Bucket\" && ${LP//\"/\\\"}.startsWith(\"$LED_PREFIX/\"))"}
JSON
gcloud storage buckets add-iam-policy-binding "gs://$SNAP_BUCKET" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/storage.objectViewer --condition-from-file "$LEDGER_COND" >/dev/null
cat > "$LEDGER_COND" <<JSON
{"title": "ledger-summaries-write", "description": "Replace the reliability job's own summaries and upstream counts (reliability.py, upstream.py)",
 "expression": "resource.type == \"storage.googleapis.com/Object\" && (resource.name.startsWith(\"$O$LED_PREFIX/state/\") || resource.name.startsWith(\"$O$LED_PREFIX/upstream/\") || resource.name == \"$O$LED_PREFIX/fold.json\" || resource.name == \"$O$LED_PREFIX/reliability.json\")"}
JSON
gcloud storage buckets add-iam-policy-binding "gs://$SNAP_BUCKET" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/storage.objectUser --condition-from-file "$LEDGER_COND" >/dev/null
rm -f "$LEDGER_COND"
# The reliability job also reads the snapshot job's saved copies (SNAPSHOT_STORE) to count the LISICOS archive per
# day. Read and list only, on that prefix.
SNAP_PREFIX="${SNAPSHOT_STORE#gs://$SNAP_BUCKET}"; SNAP_PREFIX="${SNAP_PREFIX#/}"; SNAP_PREFIX="${SNAP_PREFIX%/}"
SNAP_COND="$(mktemp)"
cat > "$SNAP_COND" <<JSON
{"title": "snapshots-read", "description": "Read and list the saved LISICOS copies (reliability.py)",
 "expression": "(resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(\"$O$SNAP_PREFIX/\")) || (resource.type == \"storage.googleapis.com/Bucket\" && ${LP//\"/\\\"}.startsWith(\"$SNAP_PREFIX/\"))"}
JSON
gcloud storage buckets add-iam-policy-binding "gs://$SNAP_BUCKET" "${P[@]}" \
  --member "serviceAccount:$JOB_SA" --role roles/storage.objectViewer --condition-from-file "$SNAP_COND" >/dev/null
rm -f "$SNAP_COND"
# Copies older than 30 days move to Coldline (read rarely, kept indefinitely). The second prefix covers the
# notebook's earlier copies, whose object names begin with a slash.
LIFECYCLE="$(mktemp)"
cat > "$LIFECYCLE" <<JSON
{"rule": [{"action": {"type": "SetStorageClass", "storageClass": "COLDLINE"},
           "condition": {"age": 30, "matchesStorageClass": ["STANDARD"], "matchesPrefix": ["${SNAP_PREFIX%/}/", "/${SNAP_PREFIX%/}/", "${FC_PREFIX%/}/", "${NWPS_PREFIX%/}/", "${PANELS_PREFIX%/}/", "${HFRADAR_PREFIX%/}/"]}}]}
JSON
gcloud storage buckets update "gs://$SNAP_BUCKET" "${P[@]}" --lifecycle-file "$LIFECYCLE" >/dev/null
rm -f "$LIFECYCLE"
# The R2 keys for the `shelf` job's tiles (TILES_R2_ACCESS_KEY_ID, TILES_R2_SECRET_ACCESS_KEY in the env file): copied into
# Secret Manager as new versions when they differ, never printed.
put_secret() { # secret name, value
  gcloud secrets describe "$1" "${P[@]}" >/dev/null 2>&1 || gcloud secrets create "$1" "${P[@]}" --replication-policy automatic >/dev/null
  if [ "$(gcloud secrets versions access latest --secret "$1" "${P[@]}" 2>/dev/null)" != "$2" ]; then
    printf '%s' "$2" | gcloud secrets versions add "$1" --data-file=- "${P[@]}" >/dev/null
  fi
  gcloud secrets add-iam-policy-binding "$1" "${P[@]}"     --member "serviceAccount:$JOB_SA" --role roles/secretmanager.secretAccessor >/dev/null
}
if [ -n "${TILES_R2_ACCESS_KEY_ID:-}" ] && [ -n "${TILES_R2_SECRET_ACCESS_KEY:-}" ]; then
  put_secret lhzn-blue-r2-key-id "$TILES_R2_ACCESS_KEY_ID"
  put_secret lhzn-blue-r2-secret "$TILES_R2_SECRET_ACCESS_KEY"
  echo "R2 keys in Secret Manager"
fi
# The Earthdata Login token for MUR SST from NASA PO.DAAC (EARTHDATA_TOKEN in the env or the environment; tokens last
# 60 days, so re-run this after renewing it at urs.earthdata.nasa.gov).
if [ -n "${EARTHDATA_TOKEN:-}" ]; then
  put_secret "${EARTHDATA_TOKEN_SECRET:-lhzn-blue-earthdata-token}" "$EARTHDATA_TOKEN"
  echo "Earthdata token in Secret Manager"
fi
echo "setup complete: $JOB_SA, secret $CF_TOKEN_SECRET, snapshots in $SNAPSHOT_STORE"
