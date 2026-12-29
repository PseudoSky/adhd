#!/usr/bin/env bash
# Seed the cache used by fastembed-js for the real-model backlog tests.
set -euo pipefail

projects=$(npx nx show projects --affected --withTarget=e2e --projects=backlog --json)
if [[ "$projects" == "[]" ]]; then
  exit 0
fi
if [[ "$projects" != '["backlog"]' ]]; then
  echo "Unexpected Nx project selection: $projects" >&2
  exit 1
fi

# The pinned fastembed release tries the legacy qdrant-fastembed bucket when the model is
# absent. Fetch Qdrant's ONNX release from its current model repository instead.
model_revision=7021ef442942185d51f02bcd836e17a062e43b04
model_url="https://huggingface.co/Qdrant/bge-base-en-v1.5-onnx-Q/resolve/$model_revision"
cache_dir=$(mktemp -d "${RUNNER_TEMP:?}/adhd-fastembed.XXXXXX")
model_dir="$cache_dir/fast-bge-base-en-v1.5"
mkdir "$model_dir"
for file in config.json tokenizer.json tokenizer_config.json special_tokens_map.json model_optimized.onnx; do
  curl --fail --silent --show-error --location --retry 3 --output "$model_dir/$file" "$model_url/$file"
done
(
  cd "$model_dir"
  echo '4e556722bc4f65716c544c8a931f1e90fb3f866e5741fd93a96f051d673339c7  model_optimized.onnx' | sha256sum -c -
)
printf 'SOX_EMBED_CACHE_DIR=%s\n' "$cache_dir" >> "${GITHUB_ENV:?}"
