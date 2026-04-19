#!/bin/bash
# Download LongMemEval dataset from HuggingFace
# Run this script from the benchmark/ directory
#
# Dataset: https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned
# Paper: "LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory" (ICLR 2025)

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DATA_DIR="$SCRIPT_DIR/data"

mkdir -p "$DATA_DIR"

echo "Downloading LongMemEval dataset..."

# Oracle variant (~smallest, only evidence sessions included in history)
echo "[1/3] Downloading longmemeval_oracle.json..."
curl -L "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json" \
  -o "$DATA_DIR/longmemeval_oracle.json"

# S variant (~115k tokens, ~40 history sessions per question)
echo "[2/3] Downloading longmemeval_s_cleaned.json..."
curl -L "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json" \
  -o "$DATA_DIR/longmemeval_s_cleaned.json"

# M variant (~500 sessions per question, largest)
echo "[3/3] Downloading longmemeval_m_cleaned.json..."
curl -L "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_m_cleaned.json" \
  -o "$DATA_DIR/longmemeval_m_cleaned.json"

echo ""
echo "Download complete. Files saved to: $DATA_DIR"
echo ""

# Verify downloads
for f in longmemeval_oracle.json longmemeval_s_cleaned.json longmemeval_m_cleaned.json; do
  SIZE=$(wc -c < "$DATA_DIR/$f" 2>/dev/null || echo "0")
  if [ "$SIZE" -gt 100 ]; then
    echo "  OK: $f ($SIZE bytes)"
  else
    echo "  FAILED: $f (file missing or empty)"
  fi
done

echo ""
echo "Quick stats on oracle variant:"
python3 -c "
import json
with open('$DATA_DIR/longmemeval_oracle.json') as f:
    data = json.load(f)
print(f'  Total questions: {len(data)}')
from collections import Counter
types = Counter(d['question_type'] for d in data)
for t, c in sorted(types.items()):
    print(f'  {t}: {c}')
" 2>/dev/null || echo "  (install python3 to see stats)"
