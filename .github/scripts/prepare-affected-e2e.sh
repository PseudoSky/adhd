#!/usr/bin/env bash
set -euo pipefail

projects=$(npx nx show projects --affected --withTarget=e2e --json)
jq -e 'type == "array" and all(.[]; type == "string")' >/dev/null <<<"$projects"

affected() {
  local selected
  selected=$(jq -r --arg project "$1" 'index($project) != null' <<<"$projects")
  [[ "$selected" == true ]]
}

if affected '@adhd/nx-plugins'; then
  # The gate tests exercise the real standards engine from its public source.
  standards_revision=0c2ffbb4731de0d6fcf55ea672813f77398b3d21
  standards_checkout="$RUNNER_TEMP/adhd-workspace-standards"
  git init --quiet "$standards_checkout"
  git -C "$standards_checkout" remote add origin https://github.com/PseudoSky/sox.git
  git -C "$standards_checkout" sparse-checkout set extensions/skills/workspace-standards/engine
  git -C "$standards_checkout" fetch --quiet --depth=1 --filter=blob:none origin "$standards_revision"
  git -C "$standards_checkout" checkout --quiet --detach FETCH_HEAD
  standards_engine="$standards_checkout/extensions/skills/workspace-standards/engine/cli.mjs"
  node --check "$standards_engine"
  printf 'WORKSPACE_STANDARDS_ENGINE=%s\n' "$standards_engine" >> "$GITHUB_ENV"
fi

if affected apigen-plugin-py-grpc; then
  # The parity capture uses the real gRPC client and requires it on PATH.
  grpc_bin="$RUNNER_TEMP/adhd-grpc-bin"
  mkdir -p "$grpc_bin"
  GOBIN="$grpc_bin" go install github.com/fullstorydev/grpcurl/cmd/grpcurl@8974a61423e8438a70e32e9a0194fb0cf5601bdc
  "$grpc_bin/grpcurl" -version
  printf '%s\n' "$grpc_bin" >> "$GITHUB_PATH"
fi
