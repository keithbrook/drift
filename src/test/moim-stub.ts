/**
 * MOIM Stub (2026-04-20).
 *
 * 목적: MOIM 진짜 구현이 다른 세션에서 준비 중. 이 세션 통합 테스트 하네스
 *      가 돌아가려면 contract 를 만족하는 최소 구현이 필요.
 *
 * 제공 stub:
 *   · identityMoimStub : MOIM 없음 baseline. 원본 query 만 돌려줌.
 *   · toyMoimStub      : 상대시점 1개 정규식만 박은 toy. smoke-level 확인용.
 *
 * ⚠️  이 stubs 는 MOIM 대체가 아님. 진짜 MOIM 이 오면 이 파일은 삭제/보관.
 *     contract 호환성만 유지하면 됨.
 */

import type {
  MoimQueryAnalyzer,
  MoimQueryUnderstanding,
} from '../types/moim-contract.js';

// ═══════════════════════════════════════════════════════════
// identity — MOIM 없음 baseline.
// ═══════════════════════════════════════════════════════════

export const identityMoimStub: MoimQueryAnalyzer = {
  name: 'moim-stub:identity',
  async analyze(query: string): Promise<MoimQueryUnderstanding> {
    return {
      semanticVariants: [query],
      analyzerName: 'moim-stub:identity',
    };
  },
};

// ═══════════════════════════════════════════════════════════
// toy — 상대시점 정규식 하나짜리. integration smoke 용.
// ═══════════════════════════════════════════════════════════

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  a: 1,
  an: 1,
  few: 3,
  several: 5,
  couple: 2,
};

const UNIT_MS: Record<string, number> = {
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
  year: 365 * 86_400_000,
};

function parseNumberWord(s: string): number {
  const k = s.toLowerCase();
  if (k in NUMBER_WORDS) return NUMBER_WORDS[k];
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/**
 * "four weeks ago", "3 months ago", "several years ago" 등 상대시점 뽑기.
 *  해석 성공 시 해당 시점 ±0.5 unit 범위를 dateRange 로 반환.
 */
function extractRelativeDateRange(
  query: string,
  now: Date
): { from: Date; to: Date } | undefined {
  const m = query.match(
    /(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an|few|several|couple)\s*(day|week|month|year)s?\s*ago/i
  );
  if (!m) return undefined;
  const n = parseNumberWord(m[1]);
  const unit = m[2].toLowerCase();
  const unitMs = UNIT_MS[unit];
  if (!unitMs) return undefined;
  const centerMs = now.getTime() - n * unitMs;
  const half = unitMs * 0.5;
  return {
    from: new Date(centerMs - half),
    to: new Date(centerMs + half),
  };
}

export const toyMoimStub: MoimQueryAnalyzer = {
  name: 'moim-stub:toy',
  async analyze(
    query: string,
    ctx?: { now?: Date }
  ): Promise<MoimQueryUnderstanding> {
    const now = ctx?.now ?? new Date();
    const dateRange = extractRelativeDateRange(query, now);
    return {
      semanticVariants: [query],
      dateRange,
      analyzerName: 'moim-stub:toy',
    };
  },
};
