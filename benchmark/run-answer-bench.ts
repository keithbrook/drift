#!/usr/bin/env tsx
/**
 * DOSI Answer Accuracy 벤치마크
 *
 * 목적: 공간 힌트가 **추론 품질**에 기여하는지 직접 측정.
 * retrieval recall이 아닌 answer containment / answer accuracy로 평가.
 *
 * Tier 1 — Answer Containment (LLM 불필요):
 *   retrieved shard 내용에 정답 텍스트가 포함되는가?
 *   두 조건 비교: (A) pure shard vs (B) spatial rerank
 *
 * Tier 2 — LLM Generation (API 키 필요, 추후):
 *   shard 내용 → LLM → 답 생성 → ground truth 비교
 *
 * 사용법:
 *   npx tsx benchmark/run-answer-bench.ts [--topk 5]
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../src/storage.js';
import { SpatialMemoryEngine } from '../src/engine.js';

// ── 타입 ────────────────────────────────────────────

interface LongMemEvalEntry {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date?: string;
  haystack_session_ids: string[];
  haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>;
  answer_session_ids: string[];
}

interface AnswerResult {
  question_id: string;
  question_type: string;
  question: string;
  ground_truth: string;
  // Condition A: pure shard
  pure_shard_contained: boolean;
  pure_shard_fuzzy_score: number;
  pure_shard_context_chars: number;
  pure_answer_in_top1: boolean;   // 정답이 1위 shard에 있는가
  pure_answer_in_top3: boolean;   // 정답이 상위 3개 shard에 있는가
  pure_top1_fuzzy: number;        // 1위 shard의 fuzzy score
  // Condition B: spatial rerank
  spatial_contained: boolean;
  spatial_fuzzy_score: number;
  spatial_context_chars: number;
  spatial_answer_in_top1: boolean;
  spatial_answer_in_top3: boolean;
  spatial_top1_fuzzy: number;
  // retrieval recall (참고용)
  pure_recall_at_5: number;
  spatial_recall_at_5: number;
}

// ── 불용어 (checkContainment fuzzy용) ──────────────────
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'shall', 'can', 'need', 'dare', 'ought',
  'used', 'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
  'as', 'into', 'through', 'during', 'before', 'after', 'above', 'below',
  'between', 'out', 'off', 'over', 'under', 'again', 'further', 'then',
  'once', 'here', 'there', 'when', 'where', 'why', 'how', 'all', 'both',
  'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor',
  'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'just',
  'because', 'but', 'and', 'or', 'if', 'while', 'about', 'up', 'that',
  'this', 'it', 'its', 'i', 'me', 'my', 'we', 'our', 'you', 'your',
  'he', 'him', 'his', 'she', 'her', 'they', 'them', 'their', 'what',
  'which', 'who', 'whom', 'these', 'those', 'am', 'also', 'get', 'got',
  'like', 'know', 'think', 'want', 'going', 'go', 'went', 'come', 'came',
  'make', 'made', 'take', 'took', 'see', 'saw', 'say', 'said', 'tell',
  'told', 'give', 'gave', 'find', 'found', 'try', 'tried', 'let', 'put',
  'well', 'back', 'even', 'still', 'way', 'much', 'thing', 'things',
  'really', 'actually', 'something', 'anything', 'everything', 'nothing',
  'sure', 'right', 'yeah', 'yes', 'okay', 'ok', 'oh', 'hey', 'hi',
  'hello', 'thanks', 'thank', 'please', 'sorry', 'user', 'assistant',
  'don', 've', 're', 'll', 't', 's', 'd', 'm', 'isn', 'aren', 'wasn',
  'weren', 'doesn', 'didn', 'won', 'wouldn', 'couldn', 'shouldn', 'haven',
  'hasn', 'hadn', 'one', 'two', 'first', 'new', 'time', 'day', 'long',
  'great', 'good', 'best', 'better', 'work', 'help', 'use', 'look',
  'feel', 'start', 'keep', 'part', 'every', 'people', 'many', 'different',
]);

// ── 인제스트 (storeMemoryChunked 경로) ──────────────────

async function ingestToGraph(
  entries: LongMemEvalEntry[],
  engine: SpatialMemoryEngine,
  _store: JsonStore
): Promise<{ shardToSession: Map<string, string> }> {
  const shardToSession = new Map<string, string>();
  const allSessionIds = new Set<string>();
  let totalShards = 0;
  let totalNodes = 0;

  for (const entry of entries) {
    for (let si = 0; si < entry.haystack_sessions.length; si++) {
      const session = entry.haystack_sessions[si];
      const sessId = entry.haystack_session_ids[si];
      if (allSessionIds.has(sessId)) continue;
      allSessionIds.add(sessId);

      if (!session || session.length === 0) continue;

      const fullText = session.map(t => `${t.role}: ${t.content}`).join('\n');

      // 쿼리 요약 (scene 생성 + BM25용)
      const userMsgs = session.filter(t => t.role === 'user').map(t => t.content).slice(0, 3);
      const summary = userMsgs.join(' ').slice(0, 200);

      // 먼지 분해 경로 — 자동 청킹 + 노드 생성 + 엣지 + scene + 도메인 추론
      const { shard, chunkNodeIds } = await engine.storeMemoryChunked(
        fullText.slice(0, 4000),
        summary
      );

      shardToSession.set(shard.id, sessId);
      totalShards++;
      totalNodes += chunkNodeIds.length;

      // 진행 표시 (100개마다)
      if (allSessionIds.size % 100 === 0) {
        console.log(`    ... ${allSessionIds.size}개 세션 인제스트 완료`);
      }
    }
  }

  console.log(
    `  📊 변환 완료: ${allSessionIds.size}개 세션 → ` +
    `${totalShards}개 shard, ${totalNodes}개 노드 (먼지 분해), ` +
    `${shardToSession.size}개 shard→session 매핑`
  );
  return { shardToSession };
}

// ── Answer Containment 측정 ────────────────────────────

/**
 * 정답 텍스트가 shard 내용에 포함되는지 검사.
 * - exact: 정답 전체가 포함
 * - fuzzy: 정답의 핵심 토큰이 얼마나 포함되는지 (0~1)
 * - positional: top-1, top-3 shard에 정답이 있는지 (순서 민감)
 */
function checkContainment(
  answer: string,
  shardContents: string[]  // 순서 유지 (점수순)
): {
  contained: boolean; fuzzyScore: number; totalChars: number;
  answerInTop1: boolean; answerInTop3: boolean; top1Fuzzy: number;
} {
  const ansStr = typeof answer === 'string' ? answer : JSON.stringify(answer);
  const ansLower = ansStr.toLowerCase().trim();

  // "The information provided is not enough" 같은 비정상 답은 스킵
  if (ansLower.startsWith('the information provided is not enough')) {
    return { contained: true, fuzzyScore: 1.0, totalChars: 0, answerInTop1: true, answerInTop3: true, top1Fuzzy: 1.0 };
  }

  // 정답 핵심 토큰 (fuzzy용)
  const ansTokens = ansLower
    .replace(/[^a-z0-9가-힣\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2 && !STOP_WORDS.has(t));

  const fuzzyForText = (text: string): number => {
    if (ansTokens.length === 0) return 1.0;
    const lower = text.toLowerCase();
    let hits = 0;
    for (const t of ansTokens) {
      if (lower.includes(t)) hits++;
    }
    return hits / ansTokens.length;
  };

  const exactIn = (text: string): boolean => text.toLowerCase().includes(ansLower);

  // 전체 결합
  const combined = shardContents.join(' ');
  const totalChars = combined.length;
  const contained = exactIn(combined);
  const fuzzyScore = ansTokens.length === 0 ? 1.0 : fuzzyForText(combined);

  // positional: top-1
  const answerInTop1 = shardContents.length >= 1 && exactIn(shardContents[0]);
  const top1Fuzzy = shardContents.length >= 1 ? fuzzyForText(shardContents[0]) : 0;

  // positional: top-3
  const top3 = shardContents.slice(0, 3).join(' ');
  const answerInTop3 = exactIn(top3);

  return { contained, fuzzyScore, totalChars, answerInTop1, answerInTop3, top1Fuzzy };
}

// ── Recall 계산 (참고용) ───────────────────────────────

function recallAtK(
  retrievedSessionIds: string[],
  expectedSessionIds: string[],
  k: number
): number {
  const expected = new Set(expectedSessionIds);
  const topRetrieved = new Set(retrievedSessionIds.slice(0, k));
  const hits = [...expected].filter(id => topRetrieved.has(id)).length;
  return expected.size > 0 ? hits / expected.size : 0;
}

// ── 결과 분석 ──────────────────────────────────────────

function analyzeResults(results: AnswerResult[]): string {
  const lines: string[] = [];
  const avg = (arr: number[]) => arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0;
  const pct = (n: number) => (n * 100).toFixed(1) + '%';

  lines.push('# DOSI Answer Accuracy 벤치마크 결과');
  lines.push(`총 ${results.length}개 질문\n`);

  // ── 전체 비교 ──
  const pureContained = results.filter(r => r.pure_shard_contained).length;
  const spatialContained = results.filter(r => r.spatial_contained).length;
  const pureFuzzy = avg(results.map(r => r.pure_shard_fuzzy_score));
  const spatialFuzzy = avg(results.map(r => r.spatial_fuzzy_score));
  const pureR5 = avg(results.map(r => r.pure_recall_at_5));
  const spatialR5 = avg(results.map(r => r.spatial_recall_at_5));

  // positional metrics
  const pureTop1 = results.filter(r => r.pure_answer_in_top1).length;
  const spatialTop1 = results.filter(r => r.spatial_answer_in_top1).length;
  const pureTop3 = results.filter(r => r.pure_answer_in_top3).length;
  const spatialTop3 = results.filter(r => r.spatial_answer_in_top3).length;
  const pureTop1Fuzzy = avg(results.map(r => r.pure_top1_fuzzy));
  const spatialTop1Fuzzy = avg(results.map(r => r.spatial_top1_fuzzy));

  const delta = (a: number, b: number) => {
    const d = ((a - b) / results.length * 100);
    return (d >= 0 ? '+' : '') + d.toFixed(1) + '%p';
  };
  const deltaNum = (a: number, b: number) => (a - b >= 0 ? '+' : '') + (a - b).toFixed(3);

  lines.push('## 전체 비교: Pure Shard vs Spatial Rerank\n');
  lines.push('| 지표 | Pure Shard | Spatial Rerank | Delta |');
  lines.push('|------|-----------|---------------|-------|');
  lines.push(`| **Answer in Top-1** (순서 민감) | ${pct(pureTop1 / results.length)} | ${pct(spatialTop1 / results.length)} | ${delta(spatialTop1, pureTop1)} |`);
  lines.push(`| **Answer in Top-3** (순서 민감) | ${pct(pureTop3 / results.length)} | ${pct(spatialTop3 / results.length)} | ${delta(spatialTop3, pureTop3)} |`);
  lines.push(`| Answer Containment (전체) | ${pct(pureContained / results.length)} | ${pct(spatialContained / results.length)} | ${delta(spatialContained, pureContained)} |`);
  lines.push(`| Top-1 Fuzzy Score | ${pureTop1Fuzzy.toFixed(3)} | ${spatialTop1Fuzzy.toFixed(3)} | ${deltaNum(spatialTop1Fuzzy, pureTop1Fuzzy)} |`);
  lines.push(`| Overall Fuzzy Score | ${pureFuzzy.toFixed(3)} | ${spatialFuzzy.toFixed(3)} | ${deltaNum(spatialFuzzy, pureFuzzy)} |`);
  lines.push(`| Retrieval R@5 (참고) | ${pct(pureR5)} | ${pct(spatialR5)} | ${((spatialR5 - pureR5) * 100).toFixed(1)}%p |`);
  lines.push('');

  // ── 유형별 ──
  const byType = new Map<string, AnswerResult[]>();
  for (const r of results) {
    if (!byType.has(r.question_type)) byType.set(r.question_type, []);
    byType.get(r.question_type)!.push(r);
  }

  lines.push('## 유형별 성능 (순서 민감 지표)\n');
  lines.push('| 유형 | N | Pure Top-1 | Spatial Top-1 | Delta | Pure Top-3 | Spatial Top-3 | Delta |');
  lines.push('|------|---|-----------|--------------|-------|-----------|--------------|-------|');

  for (const [type, typeResults] of byType) {
    const n = typeResults.length;
    const pt1 = typeResults.filter(r => r.pure_answer_in_top1).length;
    const st1 = typeResults.filter(r => r.spatial_answer_in_top1).length;
    const pt3 = typeResults.filter(r => r.pure_answer_in_top3).length;
    const st3 = typeResults.filter(r => r.spatial_answer_in_top3).length;
    const d1 = ((st1 - pt1) / n * 100).toFixed(1);
    const d3 = ((st3 - pt3) / n * 100).toFixed(1);
    lines.push(`| ${type} | ${n} | ${pct(pt1 / n)} | ${pct(st1 / n)} | ${d1}%p | ${pct(pt3 / n)} | ${pct(st3 / n)} | ${d3}%p |`);
  }
  lines.push('');

  // ── Spatial이 개선한 케이스 (positional) ──
  const improved = results.filter(r => !r.pure_answer_in_top1 && r.spatial_answer_in_top1);
  const regressed = results.filter(r => r.pure_answer_in_top1 && !r.spatial_answer_in_top1);

  lines.push('## Spatial Rerank 영향 분석 (Top-1 기준)\n');
  lines.push(`- Spatial이 Top-1으로 올린 케이스: ${improved.length}개`);
  lines.push(`- Spatial이 Top-1에서 밀어낸 케이스 (퇴보): ${regressed.length}개`);
  lines.push(`- 순 개선: ${improved.length - regressed.length}개`);
  lines.push('');

  if (improved.length > 0) {
    lines.push('### Spatial이 Top-1으로 올린 질문\n');
    for (const r of improved.slice(0, 10)) {
      lines.push(`- **${r.question_id}** [${r.question_type}]: "${r.question}"`);
      lines.push(`  정답: "${(typeof r.ground_truth === 'string' ? r.ground_truth : JSON.stringify(r.ground_truth)).slice(0, 80)}"`);
    }
    lines.push('');
  }

  if (regressed.length > 0) {
    lines.push('### Spatial이 Top-1에서 밀어낸 질문 (퇴보)\n');
    for (const r of regressed.slice(0, 10)) {
      lines.push(`- **${r.question_id}** [${r.question_type}]: "${r.question}"`);
      lines.push(`  정답: "${(typeof r.ground_truth === 'string' ? r.ground_truth : JSON.stringify(r.ground_truth)).slice(0, 80)}"`);
    }
    lines.push('');
  }

  // ── Fuzzy score 개선 분포 ──
  const fuzzyDeltas = results.map(r => r.spatial_fuzzy_score - r.pure_shard_fuzzy_score);
  const improved_fuzzy = fuzzyDeltas.filter(d => d > 0.01).length;
  const same_fuzzy = fuzzyDeltas.filter(d => Math.abs(d) <= 0.01).length;
  const worse_fuzzy = fuzzyDeltas.filter(d => d < -0.01).length;

  lines.push('## Fuzzy Score 변화 분포\n');
  lines.push(`- 개선 (+0.01 초과): ${improved_fuzzy}개 (${pct(improved_fuzzy / results.length)})`);
  lines.push(`- 동일 (±0.01): ${same_fuzzy}개 (${pct(same_fuzzy / results.length)})`);
  lines.push(`- 악화 (-0.01 미만): ${worse_fuzzy}개 (${pct(worse_fuzzy / results.length)})`);

  return lines.join('\n');
}

// ── 메인 ────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  let topK = 5;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--topk' && args[i + 1]) topK = parseInt(args[++i]);
  }

  // 데이터 파일
  // --sample 플래그로 50개 샘플 사용
  const useSample = args.includes('--sample');
  const useMedium = args.includes('--medium');
  const oraclePath = join(import.meta.dirname, 'data',
    useSample ? 'longmemeval_oracle_50.json'
    : useMedium ? 'longmemeval_oracle_200.json'
    : 'longmemeval_oracle.json');
  if (!existsSync(oraclePath)) {
    console.error('❌ 데이터 파일 없음:', oraclePath);
    process.exit(1);
  }

  console.log('📂 DOSI Answer Accuracy 벤치마크');
  console.log(`  데이터: ${oraclePath}`);
  console.log(`  topK: ${topK}`);
  console.log(`  비교: (A) Pure Shard vs (B) Spatial Coherence Re-rank\n`);

  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(oraclePath, 'utf8'));
  console.log(`📥 ${entries.length}개 질문 로드`);

  // 엔진 초기화
  const benchDir = join(tmpdir(), `dosi-answer-bench-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');

  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);

  // Phase 1: 인제스트
  console.log('\n🔄 Phase 1: 인제스트');
  const { shardToSession } = await ingestToGraph(entries, engine, store);

  // Phase 1.5: 인덱스 구축
  console.log('\n🧠 Phase 1.5: Embedding 인덱스 구축');
  await engine.rebuildIndex();

  // Phase 1.6: 공간 구조
  console.log('\n🏘️ Phase 1.6: 공간 구조 재구축');
  await engine.rebuildSpatial();

  // shard ID → content 매핑
  const shardMap = new Map(store.getShards().map(s => [s.id, s]));

  // Phase 2: 두 조건으로 벤치마크
  console.log('\n🧪 Phase 2: Answer Accuracy 측정\n');
  const results: AnswerResult[] = [];

  for (let qi = 0; qi < entries.length; qi++) {
    const entry = entries[qi];
    const expected = new Set(entry.answer_session_ids);

    // ── Condition A: Pure Shard ──
    const pureHits = await engine.searchShardsOnly(entry.question, topK * 2);
    const pureSessions: string[] = [];
    const pureContents: string[] = [];
    const seenA = new Set<string>();
    for (const hit of pureHits) {
      const sessId = shardToSession.get(hit.shardId);
      if (sessId && !seenA.has(sessId)) {
        seenA.add(sessId);
        pureSessions.push(sessId);
      }
      const shard = shardMap.get(hit.shardId);
      if (shard) pureContents.push(shard.content);
    }

    // ── Condition B: Spatial Rerank ──
    const spatialHits = await engine.searchShardsWithSpatialRerank(entry.question, topK * 2);
    const spatialSessions: string[] = [];
    const spatialContents: string[] = [];
    const seenB = new Set<string>();
    for (const hit of spatialHits) {
      const sessId = shardToSession.get(hit.shardId);
      if (sessId && !seenB.has(sessId)) {
        seenB.add(sessId);
        spatialSessions.push(sessId);
      }
      const shard = shardMap.get(hit.shardId);
      if (shard) spatialContents.push(shard.content);
    }

    // ── Containment 체크 ──
    const pureCheck = checkContainment(entry.answer, pureContents);
    const spatialCheck = checkContainment(entry.answer, spatialContents);

    const result: AnswerResult = {
      question_id: entry.question_id,
      question_type: entry.question_type,
      question: entry.question,
      ground_truth: entry.answer,
      pure_shard_contained: pureCheck.contained,
      pure_shard_fuzzy_score: pureCheck.fuzzyScore,
      pure_shard_context_chars: pureCheck.totalChars,
      pure_answer_in_top1: pureCheck.answerInTop1,
      pure_answer_in_top3: pureCheck.answerInTop3,
      pure_top1_fuzzy: pureCheck.top1Fuzzy,
      spatial_contained: spatialCheck.contained,
      spatial_fuzzy_score: spatialCheck.fuzzyScore,
      spatial_context_chars: spatialCheck.totalChars,
      spatial_answer_in_top1: spatialCheck.answerInTop1,
      spatial_answer_in_top3: spatialCheck.answerInTop3,
      spatial_top1_fuzzy: spatialCheck.top1Fuzzy,
      pure_recall_at_5: recallAtK(pureSessions, entry.answer_session_ids, topK),
      spatial_recall_at_5: recallAtK(spatialSessions, entry.answer_session_ids, topK),
    };

    results.push(result);

    // 진행 표시 (50개마다)
    if ((qi + 1) % 50 === 0 || qi === entries.length - 1) {
      const pRate = results.filter(r => r.pure_shard_contained).length / results.length;
      const sRate = results.filter(r => r.spatial_contained).length / results.length;
      console.log(`  [${qi + 1}/${entries.length}] Pure: ${(pRate * 100).toFixed(1)}% / Spatial: ${(sRate * 100).toFixed(1)}%`);
    }
  }

  // Phase 3: 결과 분석
  console.log('\n📊 Phase 3: 결과 분석\n');
  const report = analyzeResults(results);
  console.log(report);

  // 결과 저장
  const resultDir = join(import.meta.dirname, 'results');
  mkdirSync(resultDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = `answer-bench-${timestamp}`;

  writeFileSync(join(resultDir, `${prefix}.json`), JSON.stringify(results, null, 2));
  writeFileSync(join(resultDir, `${prefix}.md`), report);
  console.log(`\n💾 결과 저장: benchmark/results/${prefix}.*`);
}

main();
