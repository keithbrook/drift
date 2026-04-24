/**
 * MOIM ↔ DOSI 계약 (2026-04-20).
 *
 * ── 배경 ──────────────────────────────────────────────
 *   LongMemEval 10k · P0 적용 후 r@50 = 94.4% 달성. 남은 18건 miss 중 대부분은
 *   쿼리가 질의 의미로 문장화되어 있어 문서 embedding(declarative)과 비대칭인
 *   케이스 + 상대시점("four weeks ago") 해석 필요 케이스. MOIM 쪽 query
 *   understanding 이 이 부분을 흡수하도록 책임 분할.
 *
 * ── 설계 원칙 ─────────────────────────────────────────
 *   1. fan-out 구조. MOIM 이 쿼리를 해석한 "구조화된 이해 객체" 를 내놓고,
 *      DOSI 와 MOIM 이 각자 필요한 필드만 소비한다. 직렬 파이프라인 아님.
 *   2. semanticVariants[0] = raw query 강제. MOIM 이 사라져도 DOSI 는 최소
 *      baseline (=raw query 검색) 을 보장받는다.
 *   3. 타입 필드(intent · qType · entities)는 열린 구조 — 스키마 강제 없음.
 *      MOIM 쪽에서 값이 오든 비어오든 DOSI 동작에 영향 없음.
 *   4. dateRange 는 from ≤ to, undefined = 시간 정보 없음. inline 아니라
 *      별도 필드 (BGE embedding 이 ISO 날짜를 못 다룸 + DOSI·MOIM 양쪽 소비).
 *   5. semanticVariants cap 5. noise 증가 방지.
 *
 * ── 소비 매트릭스 ─────────────────────────────────────
 *   field              | DOSI | MOIM
 *   semanticVariants   |  ✓   |  -   (union retrieval)
 *   dateRange          |  ✓   |  ✓   (shard filter · 추론)
 *   intent             |  -   |  ✓
 *   qType              |  -   |  ✓
 *   entities           |  △   |  ✓   (DOSI 는 향후 anchor pull 에 활용 가능)
 *
 * ── 기존 QueryRewriter 와의 관계 ──────────────────────
 *   src/query-rewriter.ts 의 QueryRewriter (rewrite: query → string[]) 는
 *   MoimQueryUnderstanding 의 부분집합. fromQueryRewriter() 어댑터로 lifting
 *   가능 — 기존 heuristic/llm rewriter 를 재사용하면서 MOIM 계약에 맞춤.
 *
 * ── 버전 정책 ─────────────────────────────────────────
 *   MOIM_CONTRACT_VERSION 은 breaking change 가 있을 때만 증가.
 *   field 추가(optional)는 버전 유지.
 */

export const MOIM_CONTRACT_VERSION = 1;

/**
 * MOIM 이 내놓는 "쿼리 이해 객체".
 *   DOSI 와 MOIM 이 각자 필요한 필드만 읽어 쓰는 fan-out payload.
 */
export interface MoimQueryUnderstanding {
  /**
   * semantic retrieval 용 variants 배열.
   *   · [0] 은 반드시 원본 query (DOSI fallback 보장).
   *   · cap 5. 초과분은 MOIM 쪽에서 잘라서 넘기거나, DOSI 소비 시점에 slice.
   *   · MOIM 실패 → [rawQuery] 하나만.
   */
  semanticVariants: string[];

  /**
   * 절대시점 범위.
   *   · from ≤ to 보장.
   *   · 시간 정보 없음 / 해석 실패 = undefined.
   *   · DOSI 는 shard.createdAt 범위 필터에 사용, MOIM 은 downstream 추론에 사용.
   */
  dateRange?: { from: Date; to: Date };

  /** 쿼리 의도 라벨 (MOIM 내부 소비용). DOSI 는 기본적으로 무시. */
  intent?: string;

  /** 쿼리 타입 (LongMemEval qType 과 호환되는 분류 등). MOIM 내부 소비용. */
  qType?: string;

  /** 추출된 엔티티 목록 (MOIM 소비용). DOSI 는 향후 anchor pull 에 활용 가능성 열어둠. */
  entities?: string[];

  /** 분석기 이름 — 디버깅·트레이싱용. 실 로직에 영향 없음. */
  analyzerName?: string;
}

/**
 * MOIM Query Analyzer 인터페이스 — 이 세션(DOSI) 와 MOIM 세션이 공유하는
 * 유일한 접점. 양 세션은 이 타입만 import 하면 됨.
 */
export interface MoimQueryAnalyzer {
  readonly name: string;
  analyze(
    query: string,
    ctx?: { now?: Date }
  ): Promise<MoimQueryUnderstanding>;
}

/**
 * 기존 QueryRewriter 를 MoimQueryAnalyzer 로 lifting.
 *   heuristic/llm rewriter 를 그대로 MOIM 진입점 자리에 꽂을 수 있게 함.
 *   raw query 가 [0] 위치에 오도록 강제.
 */
export function fromQueryRewriter(rewriter: {
  name: string;
  rewrite(query: string): Promise<string[]>;
}): MoimQueryAnalyzer {
  const name = `qr:${rewriter.name}`;
  return {
    name,
    async analyze(query: string): Promise<MoimQueryUnderstanding> {
      const vars = await rewriter.rewrite(query);
      const dedup: string[] = [query];
      for (const v of vars) {
        if (v !== query && !dedup.includes(v)) dedup.push(v);
        if (dedup.length >= 5) break;
      }
      return {
        semanticVariants: dedup,
        analyzerName: name,
      };
    },
  };
}
