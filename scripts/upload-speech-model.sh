#!/usr/bin/env bash
# Copies an on-device speech model for the Sandesh app into the sandesh-speech-models PVC, which the API
# serves read-only at /api/v1/speech-models/<model>/<file> (SPEECH_MODELS_DIR=/data/speech-models).
#
#   usage: scripts/upload-speech-model.sh <model-dir> [kube-context]
#   e.g.   scripts/upload-speech-model.sh ~/models/rani-v1 homeserver
#
# <model-dir> is named after the model id (rani-v1) and holds manifest.json plus every file it lists.
# Hashes are checked locally and again inside the cluster before the model is moved into place, so the
# app never sees a half-copied version. Run after Argo has synced the PVC (manifests/apps/sandesh).
set -euo pipefail

SRC=${1:?usage: $0 <model-dir> [kube-context]}
CTX=${2:-homeserver}
NS=sandesh
PVC=sandesh-speech-models
POD=speech-model-upload-$$
SRC=$(cd "$SRC" && pwd)
ID=$(basename "$SRC")
K=(kubectl --context "$CTX" -n "$NS")

[[ "$ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { echo "bad model id: $ID" >&2; exit 1; }
[ -f "$SRC/manifest.json" ] || { echo "$SRC/manifest.json missing" >&2; exit 1; }

# sha256sum -c input from the manifest: "<hash>  <name>" per file.
SUMS=$(python3 -c '
import json, sys
m = json.load(open(sys.argv[1]))
assert m["id"] == sys.argv[2], "manifest id %s != directory %s" % (m["id"], sys.argv[2])
for f in m["files"]:
    print("%s  %s" % (f["sha256"], f["name"]))
' "$SRC/manifest.json" "$ID")
echo "Checking files locally"
(cd "$SRC" && shasum -a 256 -c <<<"$SUMS")

"${K[@]}" get pvc "$PVC" >/dev/null
cleanup() { "${K[@]}" delete pod "$POD" --ignore-not-found --wait=false >/dev/null; }
trap cleanup EXIT

# Same user as the API (uid 1000), so the files are its own; no root needed.
"${K[@]}" apply -f - <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: $POD
spec:
  restartPolicy: Never
  securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: upload
      image: busybox:1.37
      command: [sleep, "3600"]
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: models, mountPath: /models }]
  volumes:
    - name: models
      persistentVolumeClaim: { claimName: $PVC }
EOF
"${K[@]}" wait --for=condition=Ready "pod/$POD" --timeout=180s

TMP="/models/.upload-$ID-$$"
"${K[@]}" exec "$POD" -- mkdir -p "$TMP"
for f in manifest.json $(cut -d' ' -f3- <<<"$SUMS"); do
  echo "Copying $f"
  "${K[@]}" cp "$SRC/$f" "$POD:$TMP/$f"
done
echo "Checking files in the cluster"
"${K[@]}" exec -i "$POD" -- sh -c "cd '$TMP' && sha256sum -c -" <<<"$SUMS"
# Swap in the new copy (an older upload of the same id is replaced).
"${K[@]}" exec "$POD" -- sh -c "chmod -R a+rX '$TMP' && rm -rf '/models/$ID.old' && { [ ! -e '/models/$ID' ] || mv '/models/$ID' '/models/$ID.old'; } && mv '$TMP' '/models/$ID' && rm -rf '/models/$ID.old' && ls -l '/models/$ID'"
echo "Done: https://sandesh.aadarshadhakal.com.np/api/v1/speech-models/$ID/manifest.json"
