/**
 * DOSI Query Rewriter (Phase III v1.0 · 2026-04-18).
 *
 * ── 동기 ───────────────────────────────────────────────
 *   NEXT-SESSION-PROMPT §2.C: BM25 fundamental miss 4 Q — "seed 가 엉뚱한 scene
 *   감지 → DOSI 공간 구조로 도달 불가". 이게 현재 DOSI 의 95% retrieval 상한.
 *
 *   Query rewriting = 같은 의미의 다른 표현으로 query 를 확장 → BM25 seed miss 감소.
 *   LLM downstream 이 top-1 에 민감하다는 γ finding 과 직교 — 두 개선이 곱해진다.
 *
 * ── 설계 원칙 ──────────────────────────────────────────
 *   1. Opt-in. env `DOSI_QUERY_REWRITE` 로 전환.
 *         'off'        = default. identity rewriter.
 *         'heuristic'  = 국지 synonym 테이블 + 어미/조사 정규화 (LLM 불필요).
 *         'llm'        = LLM 1-shot 확장 (미구현, Phase III.5 예정).
 *   2. Rewriter 는 **query 를 확장** — 원본 query 는 항상 유지, rewriter 는 추가 후보만 낸다.
 *   3. Pipeline: rewriter(query) → query 배열 → 각각 searchShardsOnly → union (점수 max).
 *         union 후 γ scope rerank 가 여전히 적용되어 citation 결과에도 자연 반영.
 *   4. 안전장치: query variant 는 cap 3 이하. 과도한 확장은 BM25 noise 증가.
 *
 * ── 현재 구현 범위 (v1.0) ─────────────────────────────
 *   · QueryRewriter interface 정의 (stable contract)
 *   · identityRewriter (no-op) + heuristicRewriter (한국어 조사 제거, 영어 stopword 제거,
 *     어휘 대체 최소 테이블)
 *   · LLM rewriter 는 추후 세션 구현 — interface 만 있는 plug-in point.
 *
 * ── 통합 포인트 ────────────────────────────────────────
 *   engine.ts resolveContext:
 *     const queries = await this.queryRewriter.rewrite(query);
 *     const seedCandidates = await this.searchShardsOnlyMulti(queries, topK * 3);
 *
 *   searchShardsOnlyMulti 는 variant 별 searchShardsOnly 를 돌리고 shardId 별 score max.
 */

export interface QueryRewriter {
  readonly name: string;
  /** query 를 확장된 variant 배열로 변환. 원본은 항상 포함 (index 0). */
  rewrite(query: string): Promise<string[]>;
}

// ═══════════════════════════════════════════════════════════
// identity — default, 항상 원본만. DOSI_QUERY_REWRITE='off'.
// ═══════════════════════════════════════════════════════════

export const identityRewriter: QueryRewriter = {
  name: 'identity',
  async rewrite(query: string): Promise<string[]> {
    return [query];
  },
};

// ═══════════════════════════════════════════════════════════
// heuristic — LLM 불필요, 국지 synonym + 정규화.
// ═══════════════════════════════════════════════════════════

/** 최소 한영 synonym 테이블. 정교화는 사용 데이터 수집 후 v1.1. */
const SYNONYMS: Record<string, string[]> = {
  // travel
  '치앙마이': ['chiang mai', '치앙마이시'],
  '자전거': ['bicycle', 'cycling', 'bike'],
  // health
  '무릎': ['knee', '무릎관절'],
  '통증': ['pain', 'ache', '아픔'],
  'PT': ['physio', 'physical therapy', '물리치료'],
  // tech/work
  'MCP': ['model context protocol'],
  '서버': ['server'],
};

/** 한국어 조사 제거 (대략) — 어미까지 정규화는 morpheme analyzer 필요. 최소화. */
function stripKoreanParticles(token: string): string {
  // 자주 붙는 조사만 꼬리로 잡기 — 과잉 제거 방지
  return token.replace(/(은|는|이|가|을|를|에|의|와|과|로|으로|도|만|부터|까지)$/, '');
}

export const heuristicRewriter: QueryRewriter = {
  name: 'heuristic',
  async rewrite(query: string): Promise<string[]> {
    const variants = new Set<string>();
    variants.add(query);

    // 1. 조사 제거형
    const normalized = query
      .split(/\s+/)
      .map(stripKoreanParticles)
      .filter((t) => t.length > 0)
      .join(' ');
    if (normalized !== query && normalized.length > 0) variants.add(normalized);

    // 2. Synonym 치환 — 각 synonym 을 독립 variant 로. cap 2 개까지만 추가 (noise 관리).
    const tokens = normalized.split(/\s+/);
    const added: string[] = [];
    for (const tok of tokens) {
      const syns = SYNONYMS[tok] ?? SYNONYMS[tok.toLowerCase()];
      if (!syns) continue;
      for (const syn of syns) {
        if (added.length >= 2) break;
        const replaced = tokens.map((t) => (t === tok ? syn : t)).join(' ');
        if (replaced !== normalized) {
          variants.add(replaced);
          added.push(replaced);
        }
      }
    }

    return [...variants].slice(0, 3);
  },
};

// ═══════════════════════════════════════════════════════════
// llm — Haiku 1-shot query expansion (Phase III.5 · 2026-04-18).
//   목표: CROSS-SESSION-NOTE §B "4 Q structural miss" 회복.
//         BM25 seed 가 엉뚱한 scene 으로 가는 경우를 LLM 이 "같은 질문의 다른 표현"
//         을 생성해 재시도 → hit@5 +5-10pp 기대.
//
//   비용: query 당 ~$0.0005 (Haiku 4.5 · input 150 tok · output 80 tok).
//         60Q 는 ~$0.03. 500Q 는 ~$0.25.
//   캐시: query 문자열 키로 파일 캐시. 반복 실험 비용 절감.
//
//   fallback:
//     · ANTHROPIC_API_KEY 없으면 heuristic 으로 강등 (silent, warn 1회)
//     · API 호출 실패 시 heuristic 강등 — 원본 query 보장.
// ═══════════════════════════════════════════════════════════

const LLM_REWRITER_SYSTEM = `You are a query rewriting assistant. Given a user query, output 2 alternative phrasings that could retrieve the same information from a memory store. Rules:
1. Preserve the core subject and intent.
2. Use synonyms, rephrase word order, or add implied context.
3. Do NOT answer the query — only rephrase.
4. Output exactly 2 lines, one alternative per line. No numbering, no prefix, no quotes.`;

interface LLMRewriteCache {
  version: 1;
  entries: Record<string, string[]>; // queryKey -> [original, ...variants]
}

let _cacheLoaded = false;
let _cache: LLMRewriteCache = { version: 1, entries: {} };
let _cachePath = '';
let _warnedMissingKey = false;

function rewriteCachePath(): string {
  if (_cachePath) return _cachePath;
  const dataDir = process.env.DOSI_DATA_DIR ?? `${process.env.HOME ?? '/tmp'}/.dosi`;
  _cachePath = process.env.DOSI_REWRITE_CACHE_PATH ?? `${dataDir}/rewrite-cache.json`;
  return _cachePath;
}

async function loadCacheIfNeeded(): Promise<void> {
  if (_cacheLoaded) return;
  _cacheLoaded = true;
  const path = rewriteCachePath();
  try {
    const fs = await import('node:fs');
    if (fs.existsSync(path)) {
      const raw = fs.readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw) as LLMRewriteCache;
      if (parsed && parsed.version === 1 && parsed.entries) {
        _cache = parsed;
      }
    }
  } catch {
    // 캐시 손상 — 빈 캐시로 시작
  }
}

async function persistCache(): Promise<void> {
  const path = rewriteCachePath();
  try {
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    fs.mkdirSync(pathMod.dirname(path), { recursive: true });
    fs.writeFileSync(path, JSON.stringify(_cache), 'utf-8');
  } catch {
    // persist 실패해도 런타임 계속 (메모리 캐시만)
  }
}

async function callAnthropicRewrite(query: string): Promise<string[] | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    if (!_warnedMissingKey) {
      console.error('[dosi-rewriter] ANTHROPIC_API_KEY 미설정 — heuristic 강등.');
      _warnedMissingKey = true;
    }
    return null;
  }
  const model = process.env.DOSI_REWRITE_MODEL ?? 'claude-haiku-4-5-20251001';
  const body = {
    model,
    max_tokens: 200,
    temperature: 0,
    system: LLM_REWRITER_SYSTEM,
    messages: [{ role: 'user', content: `Query: ${query}` }],
  };
  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      console.error(`[dosi-rewriter] Anthropic API ${resp.status} — heuristic 강등.`);
      return null;
    }
    const data = await resp.json() as {
      content?: Array<{ type: string; text: string }>;
    };
    const text = data.content?.find((c) => c.type === 'text')?.text ?? '';
    const lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && l.length < 500)
      // 숫자·기호 prefix 제거, 따옴표 제거
      .map((l) => l.replace(/^[\s\-*\d.)\]]+/, '').replace(/^["'「]|["'」]$/g, '').trim())
      .filter((l) => l.length > 0);
    return lines.slice(0, 2);
  } catch (e) {
    console.error(`[dosi-rewriter] fetch 실패: ${(e as Error).message} — heuristic 강등.`);
    return null;
  }
}

export const llmRewriter: QueryRewriter = {
  name: 'llm',
  async rewrite(query: string): Promise<string[]> {
    await loadCacheIfNeeded();
    // 캐시 hit
    const cached = _cache.entries[query];
    if (cached && cached.length > 0) return cached;

    const variants = await callAnthropicRewrite(query);
    if (!variants || variants.length === 0) {
      // API 실패 → heuristic 강등. 원본 query 보장 (identity 와 동등).
      return heuristicRewriter.rewrite(query);
    }
    // 원본을 index 0 으로 강제, 중복 제거 후 최대 3 variants
    const out: string[] = [query];
    for (const v of variants) {
      if (v !== query && !out.includes(v)) out.push(v);
      if (out.length >= 3) break;
    }
    _cache.entries[query] = out;
    void persistCache();
    return out;
  },
};

// ═══════════════════════════════════════════════════════════
// Factory — env 에 따라 rewriter 선택.
// ═══════════════════════════════════════════════════════════

export function getQueryRewriter(): QueryRewriter {
  const mode = process.env.DOSI_QUERY_REWRITE ?? 'off';
  if (mode === 'heuristic') return heuristicRewriter;
  if (mode === 'llm') return llmRewriter;
  return identityRewriter;
}
