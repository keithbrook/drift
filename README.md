# DOSI — 공간정보체계를 활용한 LLM 맥락 해상 엔진

> 경험을 도시처럼 배치하고, AI가 그 도시를 유영하며 맥락을 해상한다.

## 구조

DOSI는 MUNGI(시각화/서비스 레이어)와 독립된 엔진이다.

- **DOSI** (`mcp-server/`): 공간 기억 엔진. MCP 서버로 노출.
- **MUNGI** (`agent-os` 루트): DOSI 위의 서비스 레이어. 네트워크맵 시각화 + 사용자 참여.

## 핵심 개념

- **Shard**: 추론의 직접 표면. 완성문/결과.
- **Scene/먼지**: 맥락의 구름. shard가 시간이 지나면 scene으로 분해. 주소(거리/구)를 가짐. 앵커 역할.
- **Node**: 공간체계 최하단 인프라. 추론에 직접 참조 안 함. scene의 주소를 만드는 하부 구조.

자세한 설계: [ARCHITECTURE.md](./ARCHITECTURE.md)

## 설치

```bash
cd mcp-server
npm install
npm run build
```

## Claude Desktop 연동

`~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "dosi": {
      "command": "node",
      "args": ["<path-to>/mcp-server/dist/index.js"]
    }
  }
}
```

## 벤치마크

```bash
# Retrieval recall (LongMemEval 500Q)
npx tsx benchmark/run-benchmark.ts --pure-shard
npx tsx benchmark/run-benchmark.ts --spatial-rerank

# Answer accuracy (Pure vs Spatial 비교)
npx tsx benchmark/run-answer-bench.ts --sample
npx tsx benchmark/run-answer-bench.ts --medium
```
