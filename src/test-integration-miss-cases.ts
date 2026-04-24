/**
 * Miss-case 통합 테스트 하네스 (2026-04-20).
 *
 * ── 역할 ──────────────────────────────────────────────
 *   "MOIM query understanding → DOSI searchShards (variant union) → hit@k"
 *   파이프라인을 fixture 기반으로 측정. MOIM 본체는 별도 세션에서 구현 중이므로
 *   이 하네스는 analyzer 를 plug-in 으로 받아서 stub / real / rewriter lifted
 *   어느 것이든 동일하게 측정한다.
 *
 * ── 실행 ──────────────────────────────────────────────
 *   unset DOSI_DOMAIN_INFERENCE
 *   npx tsx src/test-integration-miss-cases.ts \
 *     --persist /tmp/dosi-scale-10k-keyword-1776650617207-83993 \
 *     --fixture benchmark/fixtures/miss-cases-p2p3.json \
 *     --analyzer identity \
 *     --topk 50
 *
 *   fixture 대신 diag JSON 을 직접 먹여 miss 케이스만 추출하려면:
 *     --from-diag benchmark/results/diagnose/miss-patterns-10k-nobudget.json \
 *     --include-cats near,far,out            # hit 제외
 *
 * ── analyzer 선택 ────────────────────────────────────
 *   identity       : stub, raw query 만 (MOIM 없음 baseline)
 *   toy            : stub, 상대시점 정규식 하나
 *   qr-heuristic   : 기존 heuristic QueryRewriter 를 contract 로 lifting
 *   qr-llm         : 기존 LLM QueryRewriter lifting (ANTHROPIC_API_KEY 필요)
 *
 * ── 출력 ──────────────────────────────────────────────
 *   · 표준출력: 요약 (전체 hit/miss · 카테고리별 · analyzer 비교용)
 *   · --out path 지정 시 JSON 상세 (케이스별 variants · 첫 hit rank · 등)
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  MoimQueryAnalyzer,
  MoimQueryUnderstanding,
} from './types/moim-contract.js';
import { fromQueryRewriter } from './types/moim-contract.js';
import { identityMoimStub, toyMoimStub } from './test/moim-stub.js';

// ── CLI ───────────────────────────────────────────────
interface Args {
  persist: string;
  fixture?: string;
  fromDiag?: string;
  includeCats: Set<'hit' | 'near' | 'far' | 'out'>;
  analyzer: 'identity' | 'toy' | 'qr-heuristic' | 'qr-llm';
  topK: number;
  scale: '1k' | '10k' | '50k' | '100k';
  out?: string;
  data: string;
  now?: string;
}
function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const get = (k: string, d?: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist 필수');
  const fixture = get('--fixture');
  const fromDiag = get('--from-diag');
  if (!fixture && !fromDiag) {
    throw new Error('--fixture 또는 --from-diag 중 하나 필요');
  }
  const analyzerRaw = get('--analyzer', 'identity')!;
  if (!['identity', 'toy', 'qr-heuristic', 'qr-llm'].includes(analyzerRaw)) {
    throw new Error(`--analyzer 는 identity|toy|qr-heuristic|qr-llm. 받음: ${analyzerRaw}`);
  }
  const scale = (get('--scale', '10k')! as Args['scale']);
  const catsRaw = get('--include-cats', 'near,far,out')!;
  const cats = new Set(
    catsRaw.split(',').map((s) => s.trim()).filter(Boolean)
  ) as Set<'hit' | 'near' | 'far' | 'out'>;
  return {
    persist,
    fixture,
    fromDiag,
    includeCats: cats,
    analyzer: analyzerRaw as Args['analyzer'],
    topK: parseInt(get('--topk', '50')!, 10),
    scale,
    out: get('--out'),
    data: get('--data', 'benchmark/data/longmemeval_s_cleaned.json')!,
    now: get('--now'), // ISO 문자열, MOIM toy stub 에 전달
  };
}

// ── fixture 구조 (stable) ─────────────────────────────
interface MissFixture {
  qid: string;
  q: string;
  expectedSessionIds: string[];
  qType?: string;
  /** 원래 진단 카테고리 (near/far/out) 혹은 sanity-anchor(hit). */
  cat?: 'hit' | 'near' | 'far' | 'out' | 'sanity-anchor';
  notes?: string;
}

function loadFixtureFromDiag(
  diagPath: string,
  includeCats: Set<'hit' | 'near' | 'far' | 'out'>
): MissFixture[] {
  const abs = path.isAbsolute(diagPath) ? diagPath : path.resolve(process.cwd(), diagPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as {
    cases: Array<{
      qid: string;
      q: string;
      qType?: string;
      expectedSessionIds: string[];
      cat: 'hit' | 'near' | 'far' | 'out';
    }>;
  };
  return raw.cases
    .filter((c) => includeCats.has(c.cat))
    .map((c) => ({
      qid: c.qid,
      q: c.q,
      expectedSessionIds: c.expectedSessionIds,
      qType: c.qType,
      cat: c.cat,
    }));
}

function loadFixture(fixturePath: string): MissFixture[] {
  const abs = path.isAbsolute(fixturePath) ? fixturePath : path.resolve(process.cwd(), fixturePath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as MissFixture[];
  return raw;
}

// ── Session 로더 (shard ↔ session 매핑 복원용) ────────
const SCALE_TO_SESSIONS: Record<Args['scale'], number> = {
  '1k': 65,
  '10k': 640,
  '50k': 3200,
  '100k': 6400,
};
interface LMESession {
  sessionId: string;
  date: string;
  turns: Array<{ role: string; content: string }>;
}
function loadSessions(dataPath: string, targetSessionCount: number): LMESession[] {
  const abs = path.isAbsolute(dataPath) ? dataPath : path.resolve(process.cwd(), dataPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Array<{
    haystack_dates: string[];
    haystack_session_ids: string[];
    haystack_sessions: Array<Array<{ role: string; content: string }>>;
    answer_session_ids: string[];
  }>;
  const sessionMap = new Map<string, LMESession>();
  // answer 세션 우선 시드
  outer1:
  for (const entry of raw) {
    const idToIdx = new Map<string, number>();
    for (let i = 0; i < entry.haystack_session_ids.length; i++) {
      idToIdx.set(entry.haystack_session_ids[i], i);
    }
    for (const ansId of entry.answer_session_ids ?? []) {
      if (sessionMap.has(ansId)) continue;
      const idx = idToIdx.get(ansId);
      if (idx === undefined) continue;
      sessionMap.set(ansId, {
        sessionId: ansId,
        date: entry.haystack_dates[idx] ?? '',
        turns: entry.haystack_sessions[idx] ?? [],
      });
      if (sessionMap.size >= targetSessionCount) break outer1;
    }
  }
  outer2:
  for (const entry of raw) {
    for (let i = 0; i < entry.haystack_session_ids.length; i++) {
      const sid = entry.haystack_session_ids[i];
      if (sessionMap.has(sid)) continue;
      sessionMap.set(sid, {
        sessionId: sid,
        date: entry.haystack_dates[i] ?? '',
        turns: entry.haystack_sessions[i] ?? [],
      });
      if (sessionMap.size >= targetSessionCount) break outer2;
    }
  }
  return Array.from(sessionMap.values());
}

// ── analyzer 팩토리 ───────────────────────────────────
async function buildAnalyzer(kind: Args['analyzer']): Promise<MoimQueryAnalyzer> {
  if (kind === 'identity') return identityMoimStub;
  if (kind === 'toy') return toyMoimStub;
  if (kind === 'qr-heuristic') {
    const { heuristicRewriter } = await import('./query-rewriter.js');
    return fromQueryRewriter(heuristicRewriter);
  }
  if (kind === 'qr-llm') {
    const { llmRewriter } = await import('./query-rewriter.js');
    return fromQueryRewriter(llmRewriter);
  }
  throw new Error(`unknown analyzer: ${kind}`);
}

// ── 결과 구조 ──────────────────────────────────────────
interface CaseResult {
  qid: string;
  q: string;
  qType?: string;
  cat?: MissFixture['cat'];
  variants: string[];
  dateRange?: { from: string; to: string };
  poolDepth: number;          // unique session 수
  firstHitRank: number | null; // 1-indexed, topK 밖이면 null
  hit: boolean;                // firstHitRank <= topK
  expectedSessionIds: string[];
  latencyMs: number;
}

interface Summary {
  analyzerName: string;
  fixtureSource: string;
  totalCases: number;
  hits: number;
  misses: number;
  hitRate: number;
  byCat: Record<string, { n: number; hit: number; hitRate: number }>;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

// ── 메인 ──────────────────────────────────────────────
async function main() {
  const args = parseArgs();
  console.log('═══ Miss-case Integration Test ═══');
  console.log(`  persist  = ${args.persist}`);
  console.log(`  analyzer = ${args.analyzer}`);
  console.log(`  topK     = ${args.topK}`);
  console.log(`  scale    = ${args.scale}`);

  // fixture 로드
  const fixtures: MissFixture[] = args.fixture
    ? loadFixture(args.fixture)
    : loadFixtureFromDiag(args.fromDiag!, args.includeCats);
  const fixtureSource = args.fixture ?? `${args.fromDiag} (cats=${[...args.includeCats].join(',')})`;
  console.log(`  fixture  = ${fixtureSource}`);
  console.log(`  cases    = ${fixtures.length}`);
  if (fixtures.length === 0) {
    console.error('❌ fixture 비어있음.');
    process.exit(1);
  }

  // 엔진 init
  process.env.DOSI_DATA_DIR = path.resolve(args.persist);
  const { JsonStore } = await import('./storage.js');
  const { SpatialMemoryEngine } = await import('./engine.js');
  const store = new JsonStore(path.resolve(args.persist));
  const engine = new SpatialMemoryEngine(store);
  console.log(`\n  엔진 init (임베딩 재계산 필요 시 수 분)…`);
  const initT0 = Date.now();
  await engine.rebuildIndex();
  console.log(`  init done · ${((Date.now() - initT0) / 1000).toFixed(0)}s · ${store.getNodes().length} nodes · ${store.getShards().length} shards`);

  // session ↔ shard 매핑 복원 (createdAt 정렬)
  const targetSessions = SCALE_TO_SESSIONS[args.scale];
  const sessions = loadSessions(args.data, targetSessions);
  const shardToSession = new Map<string, string>();
  const sorted = [...store.getShards()].sort((a, b) => a.createdAt - b.createdAt);
  for (let i = 0; i < sessions.length && i < sorted.length; i++) {
    shardToSession.set(sorted[i].id, sessions[i].sessionId);
  }
  console.log(`  mapping  = ${shardToSession.size} shard→session`);

  // analyzer 준비
  const analyzer = await buildAnalyzer(args.analyzer);
  console.log(`  analyzer = ${analyzer.name}`);
  const now = args.now ? new Date(args.now) : new Date();

  // ── 실측 루프 ────────────────────────────────────────
  console.log(`\n  ▶ ${fixtures.length} cases 돌리는 중…`);
  const results: CaseResult[] = [];
  const latencies: number[] = [];

  for (const fx of fixtures) {
    const t0 = performance.now();
    const understanding: MoimQueryUnderstanding = await analyzer.analyze(fx.q, { now });
    const variants = understanding.semanticVariants.slice(0, 5);
    // raw query [0] 강제 보정 (계약 위반 방어)
    if (variants[0] !== fx.q) variants.unshift(fx.q);

    // variant 별로 searchShards 후 session-level union
    const unionScore = new Map<string, number>();
    const firstSeenRank = new Map<string, number>();
    for (const v of variants) {
      const r = await engine.searchShards(v, args.topK * 3, {
        includeSceneShards: true,
        handoffMode: 'gamma',
      });
      const seenSes = new Set<string>();
      let rank = 0;
      for (const sh of r.shards) {
        const ses = shardToSession.get(sh.id);
        if (!ses || seenSes.has(ses)) continue;
        seenSes.add(ses);
        rank++;
        const score = r.scores.get(sh.id) ?? 1 / rank;
        const prev = unionScore.get(ses) ?? -Infinity;
        if (score > prev) unionScore.set(ses, score);
        if (!firstSeenRank.has(ses)) firstSeenRank.set(ses, rank);
      }
    }

    // dateRange 필터 (stub) — shard.createdAt 이 ingest 시점이라 현재 unused.
    //   진짜 구현 시에는 shard 원본 타임스탬프를 따로 보존해서 적용.
    //   현 시점에선 MOIM 이 dateRange 를 준 경우 표시만 해둠.

    const ranked = [...unionScore.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([ses]) => ses);
    const expectedSet = new Set(fx.expectedSessionIds);
    let firstHit: number | null = null;
    for (let k = 0; k < ranked.length; k++) {
      if (expectedSet.has(ranked[k])) { firstHit = k + 1; break; }
    }
    const hit = firstHit !== null && firstHit <= args.topK;
    const latency = performance.now() - t0;
    latencies.push(latency);

    results.push({
      qid: fx.qid,
      q: fx.q,
      qType: fx.qType,
      cat: fx.cat,
      variants,
      dateRange: understanding.dateRange
        ? {
            from: understanding.dateRange.from.toISOString(),
            to: understanding.dateRange.to.toISOString(),
          }
        : undefined,
      poolDepth: ranked.length,
      firstHitRank: firstHit,
      hit,
      expectedSessionIds: fx.expectedSessionIds,
      latencyMs: latency,
    });
  }

  // ── 집계 ─────────────────────────────────────────────
  const hits = results.filter((r) => r.hit).length;
  const misses = results.length - hits;
  const byCat: Record<string, { n: number; hit: number; hitRate: number }> = {};
  for (const r of results) {
    const key = r.cat ?? 'unknown';
    const bucket = byCat[key] ?? { n: 0, hit: 0, hitRate: 0 };
    bucket.n++;
    if (r.hit) bucket.hit++;
    byCat[key] = bucket;
  }
  for (const k of Object.keys(byCat)) {
    byCat[k].hitRate = byCat[k].n ? byCat[k].hit / byCat[k].n : 0;
  }
  const lsorted = [...latencies].sort((a, b) => a - b);
  const avgLat = latencies.reduce((s, v) => s + v, 0) / Math.max(1, latencies.length);
  const p95Lat = lsorted[Math.floor(lsorted.length * 0.95)] ?? 0;

  const summary: Summary = {
    analyzerName: analyzer.name,
    fixtureSource,
    totalCases: results.length,
    hits,
    misses,
    hitRate: hits / Math.max(1, results.length),
    byCat,
    avgLatencyMs: avgLat,
    p95LatencyMs: p95Lat,
  };

  console.log(`\n╔══════════════════════════════════════════════════════════════╗`);
  console.log(`║  Integration Test · analyzer=${analyzer.name.padEnd(30)}║`);
  console.log(`╠══════════════════════════════════════════════════════════════╣`);
  console.log(`║  total      = ${String(summary.totalCases).padEnd(47)}║`);
  console.log(`║  hit        = ${String(summary.hits).padEnd(12)} (${(summary.hitRate * 100).toFixed(1)}%)${' '.repeat(26)}║`);
  console.log(`║  miss       = ${String(summary.misses).padEnd(47)}║`);
  console.log(`║  avg latency= ${avgLat.toFixed(0)}ms · p95=${p95Lat.toFixed(0)}ms${' '.repeat(20)}║`);
  console.log(`╠══════════════════════════════════════════════════════════════╣`);
  console.log(`║  category   | n     | hit   | rate                           ║`);
  for (const [k, v] of Object.entries(byCat)) {
    console.log(
      `║  ${k.padEnd(10)} | ${String(v.n).padEnd(5)} | ${String(v.hit).padEnd(5)} | ${(v.hitRate * 100).toFixed(1).padStart(5)}%${' '.repeat(25)}║`
    );
  }
  console.log(`╚══════════════════════════════════════════════════════════════╝`);

  if (args.out) {
    const outAbs = path.isAbsolute(args.out) ? args.out : path.resolve(process.cwd(), args.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(
      outAbs,
      JSON.stringify({ summary, cases: results }, null, 2),
      'utf8'
    );
    console.log(`\n  결과: ${outAbs}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
