#!/usr/bin/env bash
# SPDX-FileCopyrightText: Max Health Inc.
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
# Upload every .dcm under DICOM_DIR to Orthanc via STOW-RS. Idempotent: Orthanc keeps one copy per SOP Instance UID.
# Usage: [ORTHANC_USERNAME=orthanc ORTHANC_PASSWORD=...] ./seed-dicom.sh [ORTHANC_URL] [DICOM_DIR]
set -euo pipefail

ORTHANC_URL="${1:-http://localhost:8042}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DICOM_DIR="${2:-${SCRIPT_DIR}/dicom}"
BOUNDARY="----SeedDICOMBoundary"

# Credentials travel in a curl config on stdin, never in curl's argv.
orthanc_curl() {
  if [ -n "${ORTHANC_PASSWORD:-}" ]; then
    printf 'header = "Authorization: Basic %s"\n' \
      "$(printf '%s:%s' "${ORTHANC_USERNAME:-orthanc}" "$ORTHANC_PASSWORD" | base64 | tr -d '\n')" | curl -K - "$@"
  else
    curl "$@"
  fi
}

if [ ! -d "$DICOM_DIR" ]; then
  echo "⚠️  DICOM directory not found: $DICOM_DIR"
  exit 0
fi

DCM_FILES=()
while IFS= read -r -d '' f; do
  DCM_FILES+=("$f")
done < <(find "$DICOM_DIR" -name '*.dcm' -print0 2>/dev/null)

if [ "${#DCM_FILES[@]}" -eq 0 ]; then
  echo "ℹ️  No .dcm files found in $DICOM_DIR — skipping DICOM seed"
  exit 0
fi

echo "🏥 Seeding ${#DCM_FILES[@]} DICOM file(s) to Orthanc at $ORTHANC_URL..."

for i in $(seq 1 12); do
  if orthanc_curl -sf "${ORTHANC_URL}/system" >/dev/null 2>&1; then
    echo "  ✅ Orthanc is ready"
    break
  fi
  if [ "$i" -eq 12 ]; then
    echo "  ⚠️  Orthanc not reachable after 60s — skipping DICOM seed"
    exit 0
  fi
  sleep 5
done

UPLOADED=0
SKIPPED=0
FAILED=0

for dcm in "${DCM_FILES[@]}"; do
  FILENAME="${dcm#"$DICOM_DIR"/}"

  TMPFILE="$(mktemp)"
  {
    printf '\r\n--%s\r\nContent-Type: application/dicom\r\n\r\n' "$BOUNDARY"
    cat "$dcm"
    printf '\r\n--%s--\r\n' "$BOUNDARY"
  } > "$TMPFILE"

  HTTP_CODE=$(orthanc_curl -s -o /dev/null -w '%{http_code}' \
    -X POST "${ORTHANC_URL}/dicom-web/studies" \
    -H "Content-Type: multipart/related; type=\"application/dicom\"; boundary=${BOUNDARY}" \
    -H "Accept: application/dicom+json" \
    --data-binary "@${TMPFILE}" 2>/dev/null || true)

  rm -f "$TMPFILE"

  case "$HTTP_CODE" in
    200|202)
      echo "  ✅ ${FILENAME} — uploaded"
      UPLOADED=$((UPLOADED + 1))
      ;;
    409)
      echo "  ℹ️  ${FILENAME} — already exists (duplicate)"
      SKIPPED=$((SKIPPED + 1))
      ;;
    *)
      echo "  ⚠️  ${FILENAME} — HTTP ${HTTP_CODE}"
      FAILED=$((FAILED + 1))
      ;;
  esac
done

echo "📊 DICOM seed complete: ${UPLOADED} uploaded, ${SKIPPED} skipped, ${FAILED} failed"
