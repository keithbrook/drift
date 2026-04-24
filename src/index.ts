#!/usr/bin/env node
/**
 * DOSI MCP Server
 *
 * 공간정보체계를 활용한 LLM 맥락 해상 엔진을 MCP로 노출.
 *
 * 도구:
 *   resolve_context  — 쿼리 기반 맥락 해상 (BM25 + 공간 확산 + shard 탐색)
 *   store_memory     — 대화 결과를 shard로 저장 (노드 앵커링)
 *   add_node         — 새 개념/파일을 그래프에 추가
 *   query_graph      — 그래프 구조 조회/탐색
 *   add_edge         — 노드 간 관계 추가
 *
 * 데이터: ~/.dosi/ 에 JSON 파일로 영속.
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
  process.env.DOSI_DATA_DIR ?? join(homedir(), '.dosi');

const store = new JsonStore(DATA_DIR);
const engine = new SpatialMemoryEngine(store);

// ── MCP Server ───────────────────────────────────

const server = new McpServer({
  name: 'dosi',
  version: '0.2.0',
});

// ── Tool: resolve_context ────────────────────────

server.tool(
  'resolve_context',
  `쿼리 기반 공간 기억 맥락 해상 (하이브리드 검색).
BM25 키워드 매칭 + Embedding 시맨틱 매칭 → 점수 병합 → 공간 근접 확산 → domain mix 분석 → 관련 shard 탐색.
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
    const result = await engine.resolveContext(query, top_k);
    // R-I3/R-I9/R-I10 경계: MCP 응답에 내부 식별자(streetId 등) 노출 금지.
    // G1 · PromptRenderer는 이미 scenePrompt 문자열에서 안전 처리함.
    // 여기선 spatialHints struct를 MCP 응답용으로 sanitize.
    const hints = result.spatialHints;
    const sanitizedHints = hints ? {
      activeStreets: hints.activeStreets.map((s) => ({
        memberNodeLabels: s.memberNodeLabels,
        shardCount: s.shardCount,
        density: s.density,
      })),
      activeDomains: hints.activeDomains,
      activeDistrictUnits: hints.activeDistrictUnits.map((u) => ({
        // districtId 는 내부 id 지만 "{domain}-gu-N" 형태로 인간친화적 — 노출 허용.
        districtId: u.districtId,
        domain: u.domain,
        character: u.character,
        shardCount: u.shardCount,
      })),
      magneticContext: hints.magneticContext.map((mc) => ({
        memberNodeLabels: mc.memberNodeLabels,
        relatedShardIds: mc.relatedShardIds,
      })),
      interDistance: hints.interDistance,
      dispersion: hints.dispersion,
      gapContext: hints.gapContext,
      anomalies: hints.anomalies,
    } : null;
    // Phase III · citation payload (2026-04-18 v1.0).
    //   LLM 에게는 prompt 안의 [scene#N:shard#M] 마커를 보여주고,
    //   MCP caller (agent / 테스트) 에게는 여기서 marker → UUID 매핑을 JSON 으로 전달.
    //   cite_memory 후속 호출은 이 JSON 의 sceneId/shardId 를 그대로 사용.
    const citationsPayload = result.citations?.map((c) => ({
      marker: `scene#${c.sceneMarker}`,
      sceneId: c.sceneId,
      sceneSummary: c.sceneSummary,
      domain: c.domain,
      districtId: c.districtId,
      reason: c.reason,
      shards: c.shards.map((s) => ({
        marker: `scene#${c.sceneMarker}:shard#${s.shardMarker}`,
        shardId: s.shardId,
        preview: s.preview,
        createdAt: s.createdAt,
        score: Number(s.score.toFixed(4)),
      })),
    })) ?? [];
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
              relevantShardCount: result.relevantShards.length,
              domainMix: result.domainMix,
              spatialHints: sanitizedHints,
              topShards: result.relevantShards.slice(0, 5).map((s) => ({
                id: s.id,
                preview: s.content.slice(0, 100),
              })),
              citations: citationsPayload,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ── Tool: cite_memory ────────────────────────────

server.tool(
  'cite_memory',
  `Phase III · Citation deep-dive (2026-04-18 v1.0).
resolve_context 응답의 citations 마커 [scene#N:shard#M] 로 원문 shard 또는 scene 전체 맥락을 조회.

사용법:
  · shard_id 만 전달 → 그 shard 의 full content + 소속 scene 메타 반환
  · scene_id 만 전달 → scene summary + 그 scene 에 속한 모든 shard (top-N preview) 반환
  · 둘 다 전달 → shard 와 scene 모두 반환 (marker 교차 확인용)

DOSI 인용 체계:
  shard (원문 덩어리) → scene (맥락 주소) → domain (시) → districtId (구 · 라벨 전용, 2026-04-18 B1 격하)

caller 는 LLM 답변에 "[scene#2:shard#1] 에 따르면…" 형태로 인용 후,
필요시 이 도구로 full content 재확인 가능. 원문 hallucination 방지 축.`,
  {
    scene_id: z
      .string()
      .optional()
      .describe('Scene 내부 식별자 (resolve_context JSON 의 citations[].sceneId)'),
    shard_id: z
      .string()
      .optional()
      .describe('Shard 내부 식별자 (resolve_context JSON 의 citations[].shards[].shardId)'),
    max_shards: z
      .number()
      .optional()
      .default(10)
      .describe('scene_id 만 준 경우 반환할 shard 수 상한 (기본 10)'),
  },
  async ({ scene_id, shard_id, max_shards }) => {
    if (!scene_id && !shard_id) {
      return {
        content: [
          {
            type: 'text' as const,
            text: '오류: scene_id 또는 shard_id 중 최소 하나가 필요합니다.',
          },
        ],
      };
    }

    const allShards = store.getShards();
    const payload: Record<string, unknown> = {};

    if (shard_id) {
      const shard = allShards.find((s) => s.id === shard_id);
      if (!shard) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `오류: shard '${shard_id}' 를 찾을 수 없습니다.`,
            },
          ],
        };
      }
      payload.shard = {
        id: shard.id,
        content: shard.content,
        query: shard.query,
        createdAt: shard.createdAt,
        // External MCP payload key stays `anchorSceneIds` (API compat) — internal is `anchorClusterIds`.
        anchorSceneIds: shard.anchorClusterIds,
        parentShardIds: shard.parentShardIds,
        consolidated: shard.consolidated ?? false,
      };
    }

    const sceneIdToLookUp = scene_id
      ?? (shard_id && payload.shard
            ? (payload.shard as { anchorSceneIds: string[] }).anchorSceneIds[0]
            : undefined);

    if (sceneIdToLookUp) {
      const scene = store.getShardCluster(sceneIdToLookUp);
      if (!scene) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `오류: scene '${sceneIdToLookUp}' 를 찾을 수 없습니다.`,
            },
          ],
        };
      }
      const sceneShards = store.getShardsForCluster(scene.id);
      // districtId 집계 (B1 — citation label 전용)
      const districtTally = new Map<string, number>();
      // domain 집계 (자연어, 출력 가능)
      const domainTally = new Map<string, number>();
      for (const s of sceneShards) {
        // engine 의 private map 접근 대신, shard domain 재추론은 생략.
        //   현재 Scene 자체에 domain 필드가 없으므로 sceneShards 중 첫 shard 의 query 로는 유추 못 함.
        //   Phase III v1.0 은 scene.summary 만 노출. domain 노출은 v1.1 에서 Scene 에 domain 필드 추가 후.
        void districtTally; void domainTally; void s; // 예약된 집계 hook (Phase III v1.1)
      }
      payload.scene = {
        id: scene.id,
        summary: scene.summary,
        shardCount: scene.shardIds.length,
        createdAt: scene.createdAt,
        updatedAt: scene.updatedAt,
        // 내부 식별자 (district/street) 은 여기서도 차단 — resolve_context 의 citations.districtId 로만 노출.
      };
      payload.sceneShards = sceneShards.slice(0, max_shards).map((s) => ({
        id: s.id,
        preview: s.content.slice(0, 200),
        createdAt: s.createdAt,
        consolidated: s.consolidated ?? false,
      }));
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }
);

// ── Tool: store_memory ───────────────────────────

server.tool(
  'store_memory',
  `대화 결과를 공간 기억으로 저장.
결론, 결정, 발견을 shard로 기록합니다.
텍스트는 의미 단위로 분해(먼지 분해)되어 공간 그래프에 노드로 배치되고,
shard는 이 노드들에 앵커링되어 공간 주소를 갖게 됩니다.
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
      .describe('명시적으로 연결할 노드 ID 목록 (비어있으면 먼지 분해 자동 생성)'),
  },
  async ({ content, query, anchor_node_ids }) => {
    // 명시적 앵커 노드가 있으면 레거시 경로, 없으면 먼지 분해 경로
    if (anchor_node_ids && anchor_node_ids.length > 0) {
      const shard = engine.storeMemory(content, query, anchor_node_ids);
      return {
        content: [
          {
            type: 'text' as const,
            text: `기억 저장 완료.\n\n- ID: ${shard.id}\n- 앵커 scene: ${(shard.anchorClusterIds ?? []).join(', ') || '(없음)'}\n- 앵커 노드: ${shard.anchorNodeIds.length}개\n- 부모 shard: ${shard.parentShardIds.length}개 연결`,
          },
        ],
      };
    }

    // 먼지 분해 경로 — 텍스트 → 청킹 → 노드 생성 → shard 앵커링
    const { shard, chunkNodeIds } = await engine.storeMemoryChunked(content, query);
    return {
      content: [
        {
          type: 'text' as const,
          text: `기억 저장 완료 (먼지 분해).\n\n- ID: ${shard.id}\n- 분해 노드: ${chunkNodeIds.length}개 생성\n- 앵커 scene: ${(shard.anchorClusterIds ?? []).join(', ') || '(없음)'}\n- 부모 shard: ${shard.parentShardIds.length}개 연결`,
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
    // embedding + 공간 구조 갱신 (백그라운드, debounce)
    engine.scheduleRebuild();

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
  // Embedding 인덱스 초기화 (첫 호출 시 모델 다운로드 ~80MB)
  console.error('[dosi] embedding 인덱스 초기화 중...');
  await engine.rebuildIndex();
  console.error('[dosi] embedding 인덱스 준비 완료');

  // 공간 구조 재구축 (주소 산출 + 스트리트 발견)
  console.error('[dosi] 공간 구조 재구축 중...');
  await engine.rebuildSpatial();
  console.error('[dosi] 공간 구조 준비 완료');

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[dosi] MCP 서버 시작 — 데이터: ${DATA_DIR}`
  );
}

main().catch((err) => {
  console.error('[dosi] 시작 실패:', err);
  process.exit(1);
});
