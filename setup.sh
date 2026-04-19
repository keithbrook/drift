#!/bin/bash
# DOSI MCP — 초기 설정 스크립트
# 1) ~/.dosi/ 에 데이터 복사
# 2) npm 의존성 설치
# 3) 빌드
# 4) Claude 설정 안내

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DATA_DIR="$HOME/.dosi"

echo "=== DOSI 초기 설정 ==="
echo ""

# 1. 데이터 디렉토리 생성 + 복사
mkdir -p "$DATA_DIR"
if [ -f "$SCRIPT_DIR/.dosi-data/graph.json" ]; then
  cp "$SCRIPT_DIR/.dosi-data/graph.json" "$DATA_DIR/graph.json"
  cp "$SCRIPT_DIR/.dosi-data/shards.json" "$DATA_DIR/shards.json"
  echo "✅ 데이터 → $DATA_DIR (graph.json + shards.json)"
else
  echo "⚠️  .dosi-data/ 폴더가 없습니다. seed 스크립트를 먼저 실행하세요."
  exit 1
fi

# 2. npm install
echo ""
echo "📦 의존성 설치..."
cd "$SCRIPT_DIR"
npm install --silent 2>&1

# 3. 빌드
echo "🔨 빌드..."
npm run build 2>&1

echo ""
echo "✅ 설정 완료!"
echo ""
echo "=== Claude Desktop 설정 ==="
echo ""
echo "~/Library/Application Support/Claude/claude_desktop_config.json 에 추가:"
echo ""
cat <<CONF
{
  "mcpServers": {
    "dosi": {
      "command": "node",
      "args": ["$SCRIPT_DIR/dist/index.js"]
    }
  }
}
CONF
echo ""
echo "=== Claude Code 설정 ==="
echo ""
echo "터미널에서:"
echo "  claude mcp add dosi node $SCRIPT_DIR/dist/index.js"
echo ""
