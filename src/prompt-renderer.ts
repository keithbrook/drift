/**
 * DOSI PromptRenderer — G1 R-I Enforcement 경계층.
 *
 * 내부 scene 구조체 → LLM/사용자-safe 자연어 렌더러.
 *
 * 설계 원칙 (도시/기능명세 G1):
 *   1. 맵이 사용자에게 보여주는 시각 수준에 정확히 맞춘 출력
 *      = 도메인 이름 + 노드 라벨 + 관계어 + 집계치만 노출
 *   2. 익명 metric 층(구·동)과 익명 구조 층(거리 "이름")은 **출력 금지**
 *      (맵에도 그려지지 않음 — 내부 주소화 체계일 뿐)
 *   3. 원시 ID(streetId)는 struct 안에 존재하지만 렌더러 코드에서 참조 금지
 *      (디버깅/back-reference용 보존이지 출력 대상 아님)
 *   4. MUNGI response-validator.ts 와 대응: 프롬프트 선처리 R-I 경계
 *
 * 순수 함수 — graph/store 접근 없음. 단위 테스트 용이.
 *
 * @see docs 도시/기능명세.md §G1
 */

import type { Shard, SpatialHint, SceneCitation } from './types.js';

// ── 공개 타입 ─────────────────────────────────────

/**
 * 렌더러가 소비하는 내부 scene 구조체.
 *
 * engine.ts `buildScenePromptInternal()`이 생성, 렌더러 또는 harness가 소비.
 * SpatialHint가 이미 원시 ID를 감싸고 있으므로 그대로 포함 (memberNodeLabels 사전 해석된 상태).
 */
export interface ScenePromptInternal {
  /** 고해상도 shard (추론의 직접 표면) — full content */
  highResShards: Shard[];
  /** 저해상도 shard (consolidated 또는 예산 부족) — summary only */
  lowResShards: Array<{ shard: Shard; summary: string }>;
  /** domain (시) 분포 — key는 domain name (자연어), value는 0..1 비율 */
  domainMix: Record<string, number>;
  /** domain 라벨 lookup (색상 등도 포함) */
  domains: Record<string, { label: string; color: string }>;
  /** 활성 scene들의 summary 리스트 (이미 자연어) */
  sceneSummaries: string[];
  /** 공간 힌트 — SpatialHint 전체. memberNodeLabels 사전 해석됨. */
  spatialHints: SpatialHint;
  /** Phase III · citation 배열 (2026-04-18 v1.0). scene + shard marker 로 "관련 기억" 라벨링. */
  citations?: SceneCitation[];
  /** shardId → "scene#N:shard#M" lookup. 렌더러가 bullet 라벨링에 사용. */
  shardMarkerByShardId?: Map<string, string>;
}

/**
 * 렌더링 옵션.
 * - `mode: 'beta'`  → 기본: 노드 라벨 + 도메인 + 관계어 전부 노출
 * - `mode: 'alpha'` → ablation: spatial naming(노드 라벨 리스트) 제거, 나머지 구조 유지
 * - `layout: 'flat'`         → V1: "### 관련 기억" 아래 shards 를 평평하게 bullet (기본)
 * - `layout: 'scene-grouped'` → V3: scene 헤더(`#### [scene#N] summary`) 아래 shards 그룹화
 *    · V3 동기 (NEXT-SESSION-PROMPT §2.A): scene scope filter 정체성이 확정된 위에
 *      prompt 구조도 scene 중심으로 정렬 → LLM 이 scene 경계를 더 명확히 인지.
 *    · V2 (scene digest 만) 는 원문 소실로 기각됨 (Phase II V4 anchor 실패).
 *    · Phase III.5 에서 60Q QA ablation 으로 V1 vs V3 비교 예정.
 */
export interface RenderOptions {
  /** 렌더 모드. 기본 'beta'. */
  mode?: 'beta' | 'alpha';
  /** 레이아웃. renderer 자체 fallback 은 'flat' (V1 호환), 엔진 경유 호출은 명시적으로
   *  engine.promptLayout 을 주입 — production default 는 'scene-grouped' (#41 2026-04-20). */
  layout?: 'flat' | 'scene-grouped';
  /** 토큰 cap (대략). 미지정 시 cap 없음. */
  maxTokens?: number;
  /** 언어. 현재 'ko' 고정 (다국어 확장 여지). */
  language?: 'ko';
}

// ── 내부 유틸 ─────────────────────────────────────

/** 단순 경과 시간 포맷. engine.ts formatAge와 동등 (의도적 중복 — circular import 회피). */
function formatAge(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '방금';
  if (mins < 60) return `${mins}분 전`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}시간 전`;
  const days = Math.floor(hours / 24);
  return `${days}일 전`;
}

/** 노드 라벨 리스트를 자연스러운 문구로 조합. β mode 전용. */
function formatLabelGroup(labels: string[]): string {
  if (labels.length === 0) return '';
  if (labels.length === 1) return `[${labels[0]}]`;
  return `[${labels.join(' · ')}]`;
}

/** R-I 위반 감지 — 개발 시간 assertion. 출력 직전 최종 방어선. */
function assertNoInternalIds(text: string): void {
  // Production에선 비활성. 개발·테스트 환경에선 throw.
  // 패턴: dust-xxx (legacy street ID), node-xxx, 좌표 튜플 (x, y) 계수
  const forbidden = [
    /\bdust-[a-z0-9-]+\b/i,
    /\bnode-\d+[a-z0-9-]*\b/i,
  ];
  for (const re of forbidden) {
    if (re.test(text)) {
      // 조용히 log — throw 하면 prod 영향. 추후 dev flag로 엄격 모드 제공.
      if (process.env.DOSI_STRICT_RI === '1') {
        throw new Error(`R-I 위반 감지: 내부 ID가 출력에 포함됨 (pattern: ${re}). text=${text.slice(0, 200)}`);
      }
      console.error(`[dosi] R-I 경고: 내부 ID 패턴 ${re} 이 출력에 보임. text=${text.slice(0, 200)}`);
    }
  }
}

// ── 메인 렌더 ─────────────────────────────────────

/**
 * 내부 scene 구조체를 LLM/사용자-safe 자연어로 렌더.
 *
 * @param internal  engine이 생성한 scene 구조체
 * @param options   렌더 옵션. 기본 `{ mode: 'beta' }`
 * @returns         프롬프트 문자열 (system/user 메시지에 embedding 가능)
 */
export function renderScenePrompt(
  internal: ScenePromptInternal,
  options: RenderOptions = {}
): string {
  const mode = options.mode ?? 'beta';
  const layout = options.layout ?? 'flat';
  const {
    highResShards,
    lowResShards,
    domainMix,
    domains,
    sceneSummaries,
    spatialHints,
    citations,
    shardMarkerByShardId,
  } = internal;
  const lines: string[] = [];

  lines.push('## 공간 기억 맥락 (Spatial Memory Context)\n');

  // scene 앵커 (맥락 정체성) — β/α 공통
  if (sceneSummaries.length > 0) {
    lines.push(`**맥락**: ${sceneSummaries.slice(0, 3).join(' / ')}`);
  }

  // domain mix — β/α 공통. 이미 자연어.
  if (Object.keys(domainMix).length > 0) {
    const mixStr = Object.entries(domainMix)
      .sort((a, b) => b[1] - a[1])
      .map(([d, r]) => {
        const label = domains[d]?.label ?? d;
        return `${label}(${(r * 100).toFixed(0)}%)`;
      })
      .join(' · ');
    lines.push(`**영역**: ${mixStr}`);
  }

  // 공간 힌트 — 즉석 생성 (구 `summary` 필드 폐기)
  const hint = renderSpatialHintLine(spatialHints, mode);
  if (hint) lines.push(`**공간 힌트**: ${hint}`);

  lines.push('');

  // 고해상도 shard — β/α 공통.
  // 개수 cap 없음: engine.ts 의 TOKEN_BUDGET 이 이미 상한을 지배 (7개 하드코딩 제거 2026-04-18).
  // Phase III: shardMarkerByShardId 가 있으면 [scene#N:shard#M · {age}] 형태로 라벨링.
  //   Citation 마커는 LLM 답변에서 "[scene#2:shard#1] 에 따르면…" 형태로 재인용 가능.
  // V1 (flat, default): 전체 shards 를 평평하게 bullet.
  // V3 (scene-grouped): scene 헤더 아래 그 scene 에 속한 shards 만 모아 그룹화.
  if (highResShards.length > 0) {
    if (layout === 'scene-grouped' && citations && citations.length > 0) {
      // V3 경로 — scene 단위 그룹. citation 순서 (sceneMarker 오름) 를 섹션 순서로.
      //   citation 에 포함되지 않은 shard (multi-scene anchor 의 비-primary scene 등) 는
      //   "부가 맥락" 블록에 fallback — 원문 소실 방지.
      lines.push('### 관련 기억 (scene 그룹)\n');
      const renderedShardIds = new Set<string>();
      for (const c of citations) {
        const domainPart = c.domain ? ` · ${c.domain}` : '';
        const summary = c.sceneSummary.length > 60
          ? c.sceneSummary.slice(0, 60) + '…'
          : c.sceneSummary;
        const reasonPart = c.reason === 'seed' ? '' : ` *(${c.reason})*`;
        lines.push(`#### [scene#${c.sceneMarker}] ${summary}${domainPart}${reasonPart}\n`);

        // P2-S6-F · 2026-04-20 · street citation 의 경우 v1 cluster 서브그룹 유지.
        //   street 은 spatial chain 으로 여러 LPA 영역(scene)을 품을 수 있음 → shard 들이
        //   semantic 으로 이질일 수 있음. cluster 별로 ##### A./B./C. 서브헤더를 둬
        //   LLM 이 "한 street 안에서도 다른 토픽"임을 인지하게 한다.
        //   cg=scene (sceneId 가 street:* 가 아님) 에선 sceneId == primary cluster id 라
        //   서브그룹 의미 없음 → 평평 렌더 (else branch).
        const isStreet = c.sceneId.startsWith('street:');
        const distinctClusters = isStreet
          ? new Set(c.shards.map((s) => s.clusterId).filter((x): x is string => !!x))
          : new Set<string>();
        const useSubGroups = isStreet && distinctClusters.size > 1;

        if (useSubGroups) {
          // clusterId 첫 등장 순서 보존 (입력 shards 가 이미 score 정렬). undefined 는 별도 버킷.
          const groupOrder: Array<string | null> = [];
          const byCluster = new Map<string | null, typeof c.shards>();
          for (const cs of c.shards) {
            const key = cs.clusterId ?? null;
            if (!byCluster.has(key)) {
              byCluster.set(key, []);
              groupOrder.push(key);
            }
            byCluster.get(key)!.push(cs);
          }
          let subIdx = 0;
          for (const key of groupOrder) {
            const group = byCluster.get(key)!;
            const letter = String.fromCharCode(65 + subIdx); // A, B, C, ...
            subIdx += 1;
            // 서브그룹 토픽 힌트 — 첫 shard 의 content 앞 40자 (R-I3: cluster id 노출 X).
            const firstShard = highResShards.find((s) => s.id === group[0].shardId);
            const hint = firstShard
              ? firstShard.content.slice(0, 40).replace(/\s+/g, ' ').trim()
              : '';
            const label = key === null ? '미배정 토픽' : (hint || '토픽');
            lines.push(`##### ${letter}. ${label}\n`);
            for (const cs of group) {
              const shard = highResShards.find((s) => s.id === cs.shardId);
              if (!shard) continue;
              renderedShardIds.add(shard.id);
              const age = formatAge(shard.createdAt);
              const preview = shard.content.length > 1200
                ? shard.content.slice(0, 1200) + '…'
                : shard.content;
              lines.push(`- [shard#${cs.shardMarker} · ${age}] ${preview}`);
            }
            lines.push('');
          }
        } else {
          for (const cs of c.shards) {
            const shard = highResShards.find((s) => s.id === cs.shardId);
            if (!shard) continue;
            renderedShardIds.add(shard.id);
            const age = formatAge(shard.createdAt);
            const preview = shard.content.length > 1200
              ? shard.content.slice(0, 1200) + '…'
              : shard.content;
            lines.push(`- [shard#${cs.shardMarker} · ${age}] ${preview}`);
          }
          lines.push('');
        }
      }
      // citation 에 들어가지 않은 high-res (multi-scene anchor 케이스) 는 fallback block.
      const orphans = highResShards.filter((s) => !renderedShardIds.has(s.id));
      if (orphans.length > 0) {
        lines.push('#### 부가 맥락 (non-primary scene)\n');
        for (const s of orphans) {
          const age = formatAge(s.createdAt);
          const preview = s.content.length > 1200
            ? s.content.slice(0, 1200) + '…'
            : s.content;
          const marker = shardMarkerByShardId?.get(s.id);
          const tag = marker ? `[${marker} · ${age}]` : `[${age}]`;
          lines.push(`- ${tag} ${preview}`);
        }
        lines.push('');
      }
    } else {
      // V1 경로 (flat) — 기존 동작 그대로.
      lines.push('### 관련 기억\n');
      for (const s of highResShards) {
        const age = formatAge(s.createdAt);
        const preview = s.content.length > 1200
          ? s.content.slice(0, 1200) + '…'
          : s.content;
        const marker = shardMarkerByShardId?.get(s.id);
        const tag = marker ? `[${marker} · ${age}]` : `[${age}]`;
        lines.push(`- ${tag} ${preview}`);
      }
      lines.push('');
    }
  }

  // 저해상도 shard — 개수 cap 없음 (동일 근거).
  // citation 마커는 high-res 만 — low-res 는 summary 만 보유해 원문 인용 불가.
  if (lowResShards.length > 0) {
    lines.push('### 배경 맥락\n');
    for (const { shard, summary } of lowResShards) {
      const age = formatAge(shard.createdAt);
      lines.push(`- [${age}] ${summary}`);
    }
    lines.push('');
  }

  // Phase III · 인용 색인 — citation 사용 권고 + scene → 자연어 요약 매핑.
  // LLM 가 답변에 [scene#N:shard#M] 마커를 인용할 수 있음을 명시.
  // R-I3: scene 자연어 summary + domain 만 노출. UUID 는 절대 X.
  if (citations && citations.length > 0) {
    lines.push('### 인용 색인\n');
    lines.push('답변 시 근거 shard 를 [scene#N:shard#M] 형식으로 표시 가능.\n');
    for (const c of citations) {
      const domainPart = c.domain ? ` · ${c.domain}` : '';
      const summary = c.sceneSummary.length > 80
        ? c.sceneSummary.slice(0, 80) + '…'
        : c.sceneSummary;
      lines.push(`- **scene#${c.sceneMarker}**${domainPart} — ${summary} (shards: ${c.shards.length})`);
    }
    lines.push('');
  }

  // 인접 맥락 (자기장) — β는 [노드 라벨] 프리픽스 표시, α는 프리픽스 생략
  if (spatialHints.magneticContext.length > 0) {
    lines.push('### 인접 맥락 (자기장 감지)\n');
    for (const mc of spatialHints.magneticContext.slice(0, 3)) {
      // shard content 해석은 엔진 쪽에서 이미 완료되어야 함 — 여기는 labels만 씀.
      // 현재 struct는 shardIds만 있고 content를 엔진이 resolve 해 넣어줘야 함 —
      // 임시로: relatedShardIds 개수만 노출 (추후 엔진에 preview 필드 추가 권장).
      if (mc.relatedShardIds.length === 0) continue;
      const prefix = mode === 'beta' && mc.memberNodeLabels.length > 0
        ? `${formatLabelGroup(mc.memberNodeLabels)} `
        : '';
      lines.push(`- ${prefix}관련 맥락 ${mc.relatedShardIds.length}개`);
    }
    lines.push('');
  }

  // gap context (잠재 연결) — β/α 공통 (scene summary는 이미 자연어)
  if (spatialHints.gapContext && spatialHints.gapContext.length > 0) {
    lines.push('### 잠재 연결\n');
    for (const gap of spatialHints.gapContext.slice(0, 3)) {
      lines.push(`- ${gap.summary}`);
    }
    lines.push('');
  }

  // anomaly (빈출) — β/α 공통
  if (spatialHints.anomalies && spatialHints.anomalies.length > 0) {
    lines.push('### 최근 활발한 맥락\n');
    for (const a of spatialHints.anomalies.slice(0, 2)) {
      lines.push(`- ${a.summary} (최근 ${a.frequency}회)`);
    }
    lines.push('');
  }

  const rendered = lines.join('\n');
  assertNoInternalIds(rendered);

  // maxTokens cap — 거칠게 끝에서 자름 (shard는 이미 예산 내). 보호막 수준.
  if (options.maxTokens && rendered.length > options.maxTokens * 4) {
    return rendered.slice(0, options.maxTokens * 4) + '…';
  }
  return rendered;
}

/**
 * 공간 힌트 한 줄 요약 생성. β/α 모드에 따라 spatial naming 포함 여부 결정.
 *
 * β mode: "주요 노드 [marathon · knee · PT] 근처 5개 맥락 밀집. 한 영역에 집중..."
 * α mode: "5개 맥락 밀집. 한 영역에 집중..."
 */
function renderSpatialHintLine(
  hints: SpatialHint,
  mode: 'beta' | 'alpha'
): string {
  const parts: string[] = [];

  if (hints.activeStreets.length > 0) {
    const top = hints.activeStreets[0];
    if (mode === 'beta') {
      // β mode (2026-04-18 DistrictUnit 시대): activeStreets 는 LPA community.
      // profile(AddressProfile) 층은 제거됨 — street 는 memberNodeLabels 기반.
      // Semantic narrative 는 DistrictUnit.character (아래) 에서 대체 공급.
      if (top.memberNodeLabels.length > 0) {
        parts.push(
          `주요 노드 ${formatLabelGroup(top.memberNodeLabels)} 근처 ${top.shardCount}개 맥락 밀집`
        );
      } else {
        parts.push(`${top.shardCount}개 맥락 밀집`);
      }
    } else {
      parts.push(`${top.shardCount}개 맥락 밀집`);
    }
  }

  // 시(domain) — β/α 공통 노출. raw narrative 없이 domain 이름만.
  if (hints.activeDomains.length > 0) {
    const topDomain = hints.activeDomains[0];
    parts.push(`영역 '${topDomain.domain}'이(가) 주 활성 구역`);
  }

  // 구(DistrictUnit) — character digest 를 β mode 에 한해 노출 (2026-04-18 Phase I).
  // 한 줄 symbolic 포맷 ("{domain}시 / 키워드·키워드·…") — raw narrative 금지.
  if (mode === 'beta' && hints.activeDistrictUnits.length > 0) {
    const topUnit = hints.activeDistrictUnits[0];
    if (topUnit.character && topUnit.shardCount >= 2) {
      parts.push(`구 성격 — ${topUnit.character}`);
    }
  }

  if (hints.dispersion === 'cross-context') {
    parts.push('여러 영역을 가로지르는 교차 맥락');
  } else if (hints.dispersion === 'focused') {
    parts.push('한 영역에 집중된 맥락');
  }

  if (hints.magneticContext.length > 0) {
    if (mode === 'beta') {
      // 인접 거리들의 대표 라벨을 나열
      const labels = hints.magneticContext
        .slice(0, 2)
        .map((mc) => mc.memberNodeLabels)
        .filter((ls) => ls.length > 0)
        .flat();
      if (labels.length > 0) {
        parts.push(`인접 ${formatLabelGroup(labels.slice(0, 3))} 쪽 ${hints.magneticContext.length}개 감지`);
      } else {
        parts.push(`인접 ${hints.magneticContext.length}개 감지`);
      }
    } else {
      parts.push(`인접 ${hints.magneticContext.length}개 감지`);
    }
  }

  if (hints.gapContext && hints.gapContext.length > 0) {
    parts.push(`인접 ${hints.gapContext.length}개 맥락이 잠재 연결`);
  }

  if (hints.anomalies && hints.anomalies.length > 0) {
    parts.push(`'${hints.anomalies[0].summary.slice(0, 20)}' 맥락이 최근 활발`);
  }

  return parts.length > 0 ? parts.join('. ') + '.' : '';
}
