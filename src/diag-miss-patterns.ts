/**
 * Miss 패턴 진단 (2026-04-20).
 *
 * 목적: 10k baseline 의 16.7% miss (recall@50 = 83.3%) 가
 *   - (A) 후보 pool 안에는 있는데 ranking 에서 밀린 case (50<rank≤200)  → 쿼리 확장/reverse-HyDE/rerank 로 해결 가능
 *   - (B) 후보 pool 밖으로 떨어진 case (rank > 200 or 없음)            → 청크/임베딩 자체 재설계 필요
 *   중 어느 쪽이 다수인지 결정.
 *
 * 추가 측정: 쿼리 ↔ 답 세션 어휘 오버랩 (Jaccard, simple word overlap).
 *   - 오버랩 낮으면 (≤0.10) → 어휘 미스매치 → reverse-HyDE 가 효과적
 *   - 오버랩 높은데 miss → ranking/embedding 문제
 *
 * 사용:
 *   unset DOSI_DOMAIN_INFERENCE
 *   npx tsx src/diag-miss-patterns.ts \
 *     --persist /tmp/dosi-scale-10k-keyword-1776650617207-83993 \
 *     --scale 10k \
 *     --probe-k 200 \
 *     --hit-k 50 \
 *     --out /tmp/miss-patterns.json
 */

import fs from 'node:fs';
import path from 'node:path';

interface Args {
  scale: '1k' | '10k' | '50k' | '100k';
  data: string;
  persist: string;
  probeK: number;   // 어디까지 확장해서 후보 pool 검사 (예: 200)
  hitK: number;     // hit 기준 (예: 50)
  out: string;
}
function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const get = (k: string, d?: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };
  const persist = get('--persist');
  if (!persist) throw new Error('--persist 필수');
  const scale = (get('--scale', '10k')! as Args['scale']);
  return {
    scale,
    data: get('--data', 'benchmark/data/longmemeval_s_cleaned.json')!,
    persist,
    probeK: parseInt(get('--probe-k', '200')!, 10),
    hitK: parseInt(get('--hit-k', '50')!, 10),
    out: get('--out', '/tmp/miss-patterns.json')!,
  };
}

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
interface LMEQuestion {
  id: string;
  type: string;
  question: string;
  answer: string;
  expectedSessionIds: string[];
}

function loadLongMemEval(dataPath: string, targetSessionCount: number): {
  sessions: LMESession[];
  questions: LMEQuestion[];
} {
  const abs = path.isAbsolute(dataPath) ? dataPath : path.resolve(process.cwd(), dataPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Array<{
    question_id: string;
    question_type: string;
    question: string;
    answer: string;
    haystack_dates: string[];
    haystack_session_ids: string[];
    haystack_sessions: Array<Array<{ role: string; content: string }>>;
    answer_session_ids: string[];
  }>;
  const sessionMap = new Map<string, LMESession>();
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
  const sessions = Array.from(sessionMap.values());
  const sessionIdSet = new Set(sessions.map((s) => s.sessionId));
  const questions: LMEQuestion[] = [];
  for (const entry of raw) {
    const expected = (entry.answer_session_ids ?? []).filter((sid) => sessionIdSet.has(sid));
    if (expected.length === 0) continue;
    questions.push({
      id: entry.question_id,
      type: entry.question_type,
      question: entry.question,
      answer: entry.answer,
      expectedSessionIds: expected,
    });
  }
  return { sessions, questions };
}

// ── 어휘 오버랩 (BM25 가 보는 토큰 공간 근사) ─────────────
const STOP = new Set([
  'a','an','the','i','my','me','is','was','were','are','am','be','been','being',
  'do','did','does','done','have','has','had','will','would','can','could',
  'should','may','might','must','what','when','where','who','why','how','which',
  'this','that','these','those','of','to','in','on','at','by','for','with','from',
  'and','or','but','not','no','yes','it','its','as','about','if','then','than',
  'so','too','very','just','also','any','some','all','each','every','both','few',
  'more','most','other','such','only','own','same','out','up','down','off',
  'into','onto','over','under','again','further','here','there','now','well',
  'you','your','we','us','our','they','them','their','he','him','his','she','her',
]);
function tokens(s: string): Set<string> {
  const matched = s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return new Set(matched.filter((t) => t.length >= 3 && !STOP.has(t)));
}
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

// ── 메인 ──────────────────────────────────────────────
async function main() {
  const args = parseArgs();
  const targetSessions = SCALE_TO_SESSIONS[args.scale];
  console.log('═══ Miss Pattern Diagnosis ═══');
  console.log(`  scale   = ${args.scale} (${targetSessions} sessions)`);
  console.log(`  persist = ${args.persist}`);
  console.log(`  probeK  = ${args.probeK} (이 깊이까지 후보 pool 검사)`);
  console.log(`  hitK    = ${args.hitK} (이 안에 들면 hit 으로 간주)`);

  process.env.DOSI_DATA_DIR = path.resolve(args.persist);

  console.log(`\n[1/4] 데이터 로드…`);
  const { sessions, questions } = loadLongMemEval(args.data, targetSessions);
  console.log(`  sessions=${sessions.length} · questions=${questions.length}`);

  console.log(`\n[2/4] 엔진 init (BGE 임베딩 재계산 ~20분)…`);
  const { JsonStore } = await import('./storage.js');
  const { SpatialMemoryEngine } = await import('./engine.js');
  const store = new JsonStore(path.resolve(args.persist));
  const engine = new SpatialMemoryEngine(store);
  const initT0 = Date.now();
  await engine.rebuildIndex();
  console.log(`  init done · ${((Date.now() - initT0) / 1000).toFixed(0)}s · ${store.getNodes().length} nodes · ${store.getShards().length} shards`);

  // session ↔ shard 매핑 (test-retrieval-scale.ts 와 동일하게 createdAt 순서로 매칭)
  const sessionToShards = new Map<string, string[]>();
  const shardToSession = new Map<string, string>();
  const sorted = [...store.getShards()].sort((a, b) => a.createdAt - b.createdAt);
  for (let i = 0; i < sessions.length && i < sorted.length; i++) {
    sessionToShards.set(sessions[i].sessionId, [sorted[i].id]);
    shardToSession.set(sorted[i].id, sessions[i].sessionId);
  }

  console.log(`\n[3/4] 모든 질문 retrieve (probeK=${args.probeK})…`);
  interface MissCase {
    qid: string;
    q: string;
    qType: string;
    expectedSessionIds: string[];
    firstHitRank: number;          // -1 = pool 밖
    poolDepth: number;             // ranked.length (실제 반환된 unique session 수)
    cat: 'hit' | 'near' | 'far' | 'out';
    qTokens: number;
    ansTokens: number;
    overlap: number;
    jaccard: number;
    ansSnippet: string;
  }
  const cases: MissCase[] = [];
  const t0 = Date.now();
  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi];
    // P0 (2026-04-20): searchShards 로 교체. token budget 우회.
    const result = await engine.searchShards(q.question, args.probeK, {
      includeSceneShards: true,
      handoffMode: 'gamma',
    });
    const orderedShards = result.shards.map((s) => s.id);
    const seen = new Set<string>();
    const ranked: string[] = [];
    for (const sid of orderedShards) {
      const ses = shardToSession.get(sid);
      if (!ses || seen.has(ses)) continue;
      seen.add(ses);
      ranked.push(ses);
    }
    const expectedSet = new Set(q.expectedSessionIds);
    let firstHit = -1;
    for (let k = 0; k < ranked.length; k++) {
      if (expectedSet.has(ranked[k])) { firstHit = k + 1; break; }
    }
    let cat: MissCase['cat'];
    if (firstHit > 0 && firstHit <= args.hitK) cat = 'hit';
    else if (firstHit > 0 && firstHit <= 100) cat = 'near';      // 50 < rank ≤ 100
    else if (firstHit > 0 && firstHit <= args.probeK) cat = 'far'; // 100 < rank ≤ 200
    else cat = 'out';                                               // pool 밖

    // 어휘 오버랩 — 첫 expected session 1개 기준 (가장 informative)
    const ansSes = sessions.find((s) => s.sessionId === q.expectedSessionIds[0]);
    const qTok = tokens(q.question);
    const ansContent = ansSes ? ansSes.turns.map((t) => t.content).join(' ') : '';
    const aTok = tokens(ansContent);
    let inter = 0;
    for (const t of qTok) if (aTok.has(t)) inter++;
    const j = jaccard(qTok, aTok);
    const snippet = ansSes
      ? ansSes.turns.slice(0, 3).map((t) => `[${t.role}] ${t.content.slice(0, 150)}`).join(' / ')
      : '';

    cases.push({
      qid: q.id,
      q: q.question,
      qType: q.type,
      expectedSessionIds: q.expectedSessionIds,
      firstHitRank: firstHit,
      poolDepth: ranked.length,
      cat,
      qTokens: qTok.size,
      ansTokens: aTok.size,
      overlap: inter,
      jaccard: j,
      ansSnippet: snippet,
    });
    if ((qi + 1) % 25 === 0 || qi + 1 === questions.length) {
      const el = ((Date.now() - t0) / 1000).toFixed(0);
      process.stderr.write(`\r  [${qi + 1}/${questions.length}] ${el}s`);
    }
  }
  console.log('');

  // ── [4/4] 집계 + 샘플 ─────────
  console.log(`\n[4/4] 분석…`);
  const by: Record<MissCase['cat'], MissCase[]> = { hit: [], near: [], far: [], out: [] };
  for (const c of cases) by[c.cat].push(c);

  const totals = (arr: MissCase[]) => {
    const n = arr.length;
    const avgJ = n ? arr.reduce((s, c) => s + c.jaccard, 0) / n : 0;
    const avgOverlap = n ? arr.reduce((s, c) => s + c.overlap, 0) / n : 0;
    const avgQTok = n ? arr.reduce((s, c) => s + c.qTokens, 0) / n : 0;
    return { n, pct: cases.length ? n / cases.length : 0, avgJ, avgOverlap, avgQTok };
  };
  const summary = {
    hit: totals(by.hit),
    near: totals(by.near),
    far: totals(by.far),
    out: totals(by.out),
  };

  console.log(`\n╔══════════════════════════════════════════════════════════════╗`);
  console.log(`║ Miss Pattern · 전체 ${cases.length}개 질문, hitK=${args.hitK}, probeK=${args.probeK}${' '.repeat(Math.max(0, 6))}║`);
  console.log(`╠══════════════════════════════════════════════════════════════╣`);
  console.log(`║ category  | 개수    | %      | avg Jaccard | avg overlap   ║`);
  for (const cat of ['hit', 'near', 'far', 'out'] as const) {
    const s = summary[cat];
    console.log(
      `║ ${cat.padEnd(9)} | ${String(s.n).padEnd(7)} | ${(s.pct * 100).toFixed(1).padStart(5)}% | ${s.avgJ.toFixed(3).padStart(11)} | ${s.avgOverlap.toFixed(2).padStart(13)} ║`
    );
  }
  console.log(`╚══════════════════════════════════════════════════════════════╝`);

  console.log(`\n해석 가이드:`);
  console.log(`  · near + far ≫ out → 후보 pool 안에 있음 → ranking/rerank 문제 (Phase 1.5: rerank/HyDE)`);
  console.log(`  · out ≫ near+far  → pool 밖으로 떨어짐 → 청크/임베딩 문제 (Phase 2: reverse-HyDE/multi-vec)`);
  console.log(`  · miss 의 avg Jaccard ≪ hit 의 avg Jaccard → 어휘 미스매치 → reverse-HyDE 가 효과적`);

  // 카테고리별 샘플
  for (const cat of ['near', 'far', 'out'] as const) {
    const arr = by[cat];
    if (arr.length === 0) continue;
    // jaccard 낮은 순으로 정렬해서 worst case 부터 보여주기
    const sorted = [...arr].sort((a, b) => a.jaccard - b.jaccard);
    console.log(`\n[${cat}] ${arr.length}개 — 어휘 오버랩 낮은 worst 5:`);
    for (const c of sorted.slice(0, 5)) {
      console.log(`  · qid=${c.qid} type=${c.qType} rank=${c.firstHitRank} jaccard=${c.jaccard.toFixed(2)} (overlap ${c.overlap}/${c.qTokens})`);
      console.log(`    Q: "${c.q.slice(0, 100)}"`);
      console.log(`    A snippet: ${c.ansSnippet.slice(0, 250).replace(/\n/g, ' ')}`);
    }
  }

  // JSON 저장 (전체 case + summary)
  fs.writeFileSync(args.out, JSON.stringify({
    scale: args.scale,
    persist: args.persist,
    probeK: args.probeK,
    hitK: args.hitK,
    totalQuestions: cases.length,
    summary,
    cases,
  }, null, 2));
  console.log(`\n결과: ${args.out}`);
}

main().catch((e) => {
  console.error('\n❌ ERROR:', e);
  process.exit(1);
});
