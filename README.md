# Drift

경험을 도시처럼 배치하고, AI가 그 도시를 유영하며 맥락을 해상한다.

공간 기억 체계 MCP 서버. 노드(개념)를 2D 공간에 배치하고, 도메인(영역)으로 묶고, 대화 기억(shard)을 노드에 앵커링한다. 새 세션에서 쿼리하면 BM25 매칭 → 공간 근접 확산 → domain mix 분석을 거쳐 관련 맥락이 자동으로 올라온다.

세션은 휘발되지만, 공간 기억은 영속한다.

## 설치

```bash
npm install
npm run build
```

## Claude Desktop 연동

`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "drift": {
      "command": "node",
      "args": ["<path-to>/mcp-server/dist/index.js"]
    }
  }
}
```

## Claude Code 연동

프로젝트 루트 `.mcp.json`:

```json
{
  "mcpServers": {
    "drift": {
      "command": "node",
      "args": ["./mcp-server/dist/index.js"]
    }
  }
}
```

## 도구

| 도구 | 설명 |
|------|------|
| `resolve_context` | 쿼리 → 관련 노드 + shard + scene prompt |
| `store_memory` | 대화 결론을 shard로 저장 (노드 앵커링) |
| `add_node` | 새 개념을 그래프에 추가 |
| `add_edge` | 노드 간 관계 추가 |
| `query_graph` | 그래프 구조 조회 |

## 데이터

`~/.drift/` 에 JSON 파일로 영속.

- `graph.json` — 노드, 엣지, 도메인
- `shards.json` — 대화 기억

`DRIFT_DATA_DIR` 환경변수로 경로 변경 가능.

## 시드

기존 agent-os 앱 데이터를 가져오려면:

```bash
npx tsx src/export-graph.ts
```
