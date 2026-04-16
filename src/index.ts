#!/usr/bin/env node
/**
 * drift MCP Server
 *
 * 공간 기억 체계 — Agent-OS의 공간 그래프 기반 맥락 해상 엔진을 MCP로 노출.
 *
 * 도구:
 *   resolve_context  — 쿼리 기반 맥락 해상 (BM25 + 공간 확산 + shard 탐색)
 *   store_memory     — 대화 결과를 shard로 저장 (노드 앵커링)
 *   add_node         — 새 개념/파일을 그래프에 추가
 *   query_graph      — 그래프 구조 조회/탐색
 *   add_edge         — 노드 간 관계 추가
 *
 * 데이터: ~/.drift/ 에 JSON 파일로 영속.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { JsonStore } from './storage.js';
import { SpatialMemoryEngine } from './engine.js';

// ── 데이터 디렉토리 ──────────────────────────────

const DATA_DIR =
  process.env.DRIFT_DATA_DIR ?? join(homedir(), '.drift');

const store = new JsonStore(DATA_DIR);
const engine = new SpatialMemoryEngine(store);

// ── MCP Server ───────────────────────────────────

const server = new McpServer({
  name: 'drift',
  version: '0.1.0',
});

// ── Tool: resolve_context ────────────────────────

server.tool(
  'resolve_context',
  `쿼리 기반 공간 기억 맥락 해상.
BM25 텍스트 매칭 → 공간 근접 확산 → domain mix 분석 → 관련 shard 탐색.
대화 시작 시 또는 주제가 바뀔 때 호출하면, 관련 기억과 맥락이 공간적으로 정리되어 반환됩니다.`,
  {
    query: z
      .string()
      .describe('검색할 자연어 쿼리 (예: "세션 라이프사이클 리팩터링", "건강 관리 루틴")'),
    top_k: z
      .number()
      .optional()
      .default(15)
      .describe('반환할 최대 노드 수'),
  },
  async ({ query, top_k }) => {
    const result = engine.resolveContext(query, top_k);
    return {
      content: [
        {
          type: 'text' as const,
          text: result.scenePrompt,
        },
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              matchedNodeCount: result.matchedNodes.length,
              relevantShardCount: result.relevantShards.length,
              domainMix: result.domainMix,
              centroid: result.centroid,
              topNodes: result.matchedNodes.slice(0, 5).map((n) => ({
                id: n.id,
                label: n.label,
                domain: n.domain,
                score: +n.score.toFixed(3),
              })),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool: store_memory ───────────────────────────

server.tool(
  'store_memory',
  `대화 결과를 공간 기억으로 저장.
결론, 결정, 발견을 shard로 기록하고 관련 노드에 앵커링합니다.
저장된 기억은 이후 resolve_context에서 자동으로 탐색됩니다.`,
  {
    content: z
      .string()
      .describe('저장할 내용 (결론, 결정, 발견 등)'),
    query: z
      .string()
      .describe('이 기억이 생성된 맥락/질문'),
    anchor_node_ids: z
      .array(z.string())
      .optional()
      .describe('명시적으로 연결할 노드 ID 목록 (비어있으면 자동 매칭)'),
  },
  async ({ content, query, anchor_node_ids }) => {
    const shard = engine.storeMemory(content, query, anchor_node_ids);
    return {
      content: [
        {
          type: 'text' as const,
          text: `기억 저장 완료.\n\n- ID: ${shard.id}\n- 앵커 노드: ${shard.anchorNodeIds.join(', ') || '(없음)'}\n- 부모 shard: ${shard.parentShardIds.length}개 연결`,
        },
      ],
    };
  }
);

// ── Tool: add_node ───────────────────────────────

server.tool(
  'add_node',
  `새로운 개념, 파일, 주제를 공간 그래프에 추가.
도메인(영역)과 선택적 narrative(설명)를 지정. 위치는 같은 도메인 근처에 자동 배치됩니다.
near_node_id로 특정 노드 근처에 배치할 수도 있습니다.`,
  {
    label: z.string().describe('노드 이름 (예: "MCP 서버 아키텍처")'),
    domain: z.string().describe('소속 영역 (예: "업무", "건강", "성장")'),
    narrative: z
      .string()
      .optional()
      .describe('1-2문장 설명'),
    near_node_id: z
      .string()
      .optional()
      .describe('이 노드 근처에 배치 (ID)'),
  },
  async ({ label, domain, narrative, near_node_id }) => {
    const node = engine.addNode(label, domain, narrative, near_node_id);

    // 도메인이 없으면 자동 등록
    const domains = store.getDomains();
    if (!domains[domain]) {
      const PALETTE = [
        '#bad4ba', '#bac4d4', '#d4caba', '#d4baba', '#d4d0ba',
        '#cad4ba', '#bad4cf', '#babdd4', '#d4bad0', '#cebad4',
      ];
      const usedColors = new Set(Object.values(domains).map((d) => d.color));
      const color =
        PALETTE.find((c) => !usedColors.has(c)) ?? PALETTE[0];
      store.setDomain(domain, { label: domain, color });
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: `노드 추가 완료.\n\n- ID: ${node.id}\n- 라벨: ${node.label}\n- 도메인: ${node.domain}\n- 좌표: (${node.x}, ${node.y})${narrative ? `\n- 설명: ${narrative}` : ''}`,
        },
      ],
    };
  }
);

// ── Tool: add_edge ───────────────────────────────

server.tool(
  'add_edge',
  `두 노드 사이에 관계(엣지)를 추가.
관련 있는 개념을 연결하면 공간 확산 매칭 시 함께 활성화됩니다.`,
  {
    source_id: z.string().describe('출발 노드 ID'),
    target_id: z.string().describe('도착 노드 ID'),
  },
  async ({ source_id, target_id }) => {
    const src = store.getNode(source_id);
    const tgt = store.getNode(target_id);
    if (!src || !tgt) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `오류: ${!src ? source_id : target_id} 노드를 찾을 수 없습니다.`,
          },
        ],
      };
    }
    store.addEdge({ source: source_id, target: target_id });
    return {
      content: [
        {
          type: 'text' as const,
          text: `엣지 추가: ${src.label} → ${tgt.label}`,
        },
      ],
    };
  }
);

// ── Tool: query_graph ────────────────────────────

server.tool(
  'query_graph',
  `그래프 구조를 조회.
전체 통계, 특정 도메인 노드, 키워드 검색 등. 그래프의 현재 상태를 파악할 때 사용.`,
  {
    domain: z
      .string()
      .optional()
      .describe('특정 도메인만 필터'),
    search: z
      .string()
      .optional()
      .describe('키워드 검색'),
    limit: z
      .number()
      .optional()
      .default(30)
      .describe('최대 반환 노드 수'),
  },
  async ({ domain, search, limit }) => {
    const result = engine.queryGraph({ domain, search, limit });
    const lines: string[] = [];

    lines.push(`## 그래프 상태`);
    lines.push(
      `노드 ${result.stats.nodeCount}개 · 엣지 ${result.stats.edgeCount}개 · 도메인 ${result.stats.domainCount}개 · shard ${result.stats.shardCount}개`
    );
    lines.push('');

    if (Object.keys(result.domains).length > 0) {
      lines.push('### 도메인');
      for (const [key, meta] of Object.entries(result.domains)) {
        const count = result.nodes.filter((n) => n.domain === key).length;
        lines.push(`- **${meta.label}** (${count}개 노드)`);
      }
      lines.push('');
    }

    if (result.nodes.length > 0) {
      lines.push(`### 노드 (${result.nodes.length}개)`);
      for (const n of result.nodes.slice(0, limit)) {
        const narr = n.narrative ? ` — ${n.narrative}` : '';
        lines.push(`- \`${n.id}\` **${n.label}** [${n.domain}]${narr}`);
      }
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: lines.join('\n'),
        },
      ],
    };
  }
);

// ── Graceful shutdown ────────────────────────────

process.on('SIGINT', () => {
  store.saveNow();
  process.exit(0);
});
process.on('SIGTERM', () => {
  store.saveNow();
  process.exit(0);
});

// ── Start ────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[drift] MCP 서버 시작 — 데이터: ${DATA_DIR}`
  );
}

main().catch((err) => {
  console.error('[drift] 시작 실패:', err);
  process.exit(1);
});
