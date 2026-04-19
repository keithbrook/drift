#!/usr/bin/env tsx
/**
 * DOSI 벤치마크 러너 — LongMemEval 데이터셋 기반 retrieval recall 측정.
 *
 * 파이프라인:
 *   1. LongMemEval JSON → DOSI 그래프로 변환 (세션→노드, 대화→shard)
 *   2. 각 question으로 resolveContext 호출
 *   3. 반환된 shard의 원본 세션 ID ↔ ground truth answer_session_ids 비교
 *   4. Recall@K, MRR 계산
 *
 * 사용법:
 *   npx tsx benchmark/run-benchmark.ts [--data path/to/longmemeval.json] [--topk 5]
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

interface BenchmarkResult {
  question_id: string;
  question_type: string;
  question: string;
  expected_session_ids: string[];
  retrieved_session_ids: string[];
  recall_at_1: number;
  recall_at_3: number;
  recall_at_5: number;
  reciprocal_rank: number;
  matched_node_count: number;
  shard_count: number;
  domain_mix: Record<string, number>;
}

// ── LongMemEval → DOSI 그래프 변환 (storeMemoryChunked 경로) ──

async function ingestToGraph(
  entries: LongMemEvalEntry[],
  engine: SpatialMemoryEngine,
  _store: JsonStore
): Promise<{ shardToSession: Map<string, string> }> {
  // shardId → sessionId 직접 매핑 (평가에서 노드 경유 없이)
  const shardToSession = new Map<string, string>();
  const allSessionIds = new Set<string>();
  let totalShards = 0;
  let totalNodes = 0;

  // 모든 세션을 수집 → storeMemoryChunked로 인제스트
  for (const entry of entries) {
    for (let i = 0; i < entry.haystack_session_ids.length; i++) {
      const sessId = entry.haystack_session_ids[i];
      if (allSessionIds.has(sessId)) continue;
      allSessionIds.add(sessId);

      const turns = entry.haystack_sessions[i];
      if (!turns || turns.length === 0) continue;

      const fullContent = turns
        .map((t) => `[${t.role}] ${t.content}`)
        .join('\n');

      // 쿼리 요약 (scene 생성 + BM25용)
      const userMsgs = turns.filter(t => t.role === 'user').map(t => t.content).slice(0, 3);
      const summary = userMsgs.join(' ').slice(0, 200);

      // 먼지 분해 경로 — 자동 청킹 + 노드 생성 + 엣지 + scene + 도메인 추론
      const { shard, chunkNodeIds } = await engine.storeMemoryChunked(
        fullContent.slice(0, 4000),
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

// ── 벤치마크 실행 ───────────────────────────────────

async function runBenchmark(
  entries: LongMemEvalEntry[],
  engine: SpatialMemoryEngine,
  shardToSession: Map<string, string>,
  topK: number,
  pureShard = false,
  shardAddress = false,
  addressScope = false,
  districtScope = false,
  districtDong = false,
  streetWalk = false,
  magneticStreet = false,
  spatialRerank = false
): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];

  for (const entry of entries) {
    const retrievedSessionIds: string[] = [];
    const seen = new Set<string>();
    let matchedNodeCount = 0;
    let shardCount = 0;
    let domainMix: Record<string, number> = {};

    if (pureShard || shardAddress || addressScope || districtScope || districtDong || streetWalk || magneticStreet || spatialRerank) {
      // ── shard 검색 모드 ──
      const shardHits = spatialRerank
        ? await engine.searchShardsWithSpatialRerank(entry.question, topK * 2)
        : magneticStreet
        ? await engine.searchShardsWithMagneticStreet(entry.question, topK * 2)
        : streetWalk
          ? await engine.searchShardsWithStreetWalk(entry.question, topK * 2)
          : districtDong
            ? await engine.searchShardsWithDistrictScopeDongWeight(entry.question, topK * 2)
            : districtScope
              ? await engine.searchShardsWithDistrictScope(entry.question, topK * 2)
              : addressScope
                ? await engine.searchShardsWithDongScope(entry.question, topK * 2)
                : shardAddress
                  ? await engine.searchShardsWithAddressHint(entry.question, topK * 2)
                  : await engine.searchShardsOnly(entry.question, topK * 2);
      shardCount = shardHits.length;

      // shard → session 직접 매핑 (노드 경유 없음)
      for (const hit of shardHits) {
        const sessId = shardToSession.get(hit.shardId);
        if (sessId && !seen.has(sessId)) {
          seen.add(sessId);
          retrievedSessionIds.push(sessId);
        }
      }
    } else {
      // ── 기존 전체 파이프라인 ──
      const ctx = await engine.resolveContext(entry.question, topK);
      matchedNodeCount = ctx.matchedNodes.length;
      shardCount = ctx.relevantShards.length;
      domainMix = ctx.domainMix;

      // shard → session 직접 매핑
      for (const shard of ctx.relevantShards) {
        const sessId = shardToSession.get(shard.id);
        if (sessId && !seen.has(sessId)) {
          seen.add(sessId);
          retrievedSessionIds.push(sessId);
        }
      }
    }

    // Recall@K 계산
    const expected = new Set(entry.answer_session_ids);
    const recallAt = (k: number) => {
      const topRetrieved = new Set(retrievedSessionIds.slice(0, k));
      const hits = [...expected].filter((id) => topRetrieved.has(id)).length;
      return expected.size > 0 ? hits / expected.size : 0;
    };

    // MRR 계산
    let reciprocalRank = 0;
    for (let i = 0; i < retrievedSessionIds.length; i++) {
      if (expected.has(retrievedSessionIds[i])) {
        reciprocalRank = 1 / (i + 1);
        break;
      }
    }

    results.push({
      question_id: entry.question_id,
      question_type: entry.question_type,
      question: entry.question,
      expected_session_ids: entry.answer_session_ids,
      retrieved_session_ids: retrievedSessionIds.slice(0, topK),
      recall_at_1: recallAt(1),
      recall_at_3: recallAt(3),
      recall_at_5: recallAt(5),
      reciprocal_rank: reciprocalRank,
      matched_node_count: matchedNodeCount,
      shard_count: shardCount,
      domain_mix: domainMix,
    });
  }

  return results;
}

// ── 결과 분석 ───────────────────────────────────────

function analyzeResults(results: BenchmarkResult[]): string {
  const lines: string[] = [];

  lines.push('# DOSI 벤치마크 결과');
  lines.push(`총 ${results.length}개 질문\n`);

  // 전체 평균
  const avg = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / arr.length;
  const allR1 = results.map((r) => r.recall_at_1);
  const allR3 = results.map((r) => r.recall_at_3);
  const allR5 = results.map((r) => r.recall_at_5);
  const allMRR = results.map((r) => r.reciprocal_rank);

  lines.push('## 전체 성능');
  lines.push(`| 지표 | 값 |`);
  lines.push(`|------|------|`);
  lines.push(`| R@1 | ${(avg(allR1) * 100).toFixed(1)}% |`);
  lines.push(`| R@3 | ${(avg(allR3) * 100).toFixed(1)}% |`);
  lines.push(`| R@5 | ${(avg(allR5) * 100).toFixed(1)}% |`);
  lines.push(`| MRR | ${avg(allMRR).toFixed(3)} |`);
  lines.push('');

  // 유형별 분석
  const byType = new Map<string, BenchmarkResult[]>();
  for (const r of results) {
    if (!byType.has(r.question_type)) byType.set(r.question_type, []);
    byType.get(r.question_type)!.push(r);
  }

  lines.push('## 유형별 성능');
  lines.push(`| 유형 | N | R@1 | R@3 | R@5 | MRR |`);
  lines.push(`|------|---|-----|-----|-----|-----|`);

  for (const [type, typeResults] of byType) {
    const n = typeResults.length;
    const r1 = avg(typeResults.map((r) => r.recall_at_1));
    const r3 = avg(typeResults.map((r) => r.recall_at_3));
    const r5 = avg(typeResults.map((r) => r.recall_at_5));
    const mrr = avg(typeResults.map((r) => r.reciprocal_rank));
    lines.push(
      `| ${type} | ${n} | ${(r1 * 100).toFixed(0)}% | ${(r3 * 100).toFixed(0)}% | ${(r5 * 100).toFixed(0)}% | ${mrr.toFixed(3)} |`
    );
  }
  lines.push('');

  // 실패 케이스
  const failures = results.filter((r) => r.recall_at_5 === 0);
  if (failures.length > 0) {
    lines.push('## 실패 케이스 (R@5 = 0)');
    for (const f of failures) {
      lines.push(`- **${f.question_id}** [${f.question_type}]: "${f.question}"`);
      lines.push(`  기대: ${f.expected_session_ids.join(', ')} / 반환: ${f.retrieved_session_ids.slice(0, 3).join(', ') || '(없음)'}`);
    }
    lines.push('');
  }

  // 개별 결과
  lines.push('## 개별 결과');
  for (const r of results) {
    const status = r.recall_at_5 > 0 ? '✅' : '❌';
    lines.push(`${status} **${r.question_id}** [${r.question_type}] R@1=${(r.recall_at_1 * 100).toFixed(0)}% R@5=${(r.recall_at_5 * 100).toFixed(0)}% MRR=${r.reciprocal_rank.toFixed(2)}`);
    lines.push(`  Q: "${r.question}"`);
    lines.push(`  노드: ${r.matched_node_count}개, shard: ${r.shard_count}개, domain: ${JSON.stringify(r.domain_mix)}`);
  }

  return lines.join('\n');
}

// ── 메인 ────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  let dataPath = join(import.meta.dirname, 'data', 'longmemeval_oracle_sample.json');
  let topK = 5;

  // 인자 파싱
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data' && args[i + 1]) dataPath = args[++i];
    if (args[i] === '--topk' && args[i + 1]) topK = parseInt(args[++i]);
  }

  // 실제 데이터 파일 탐색 (다운로드된 것 우선)
  const oraclePath = join(import.meta.dirname, 'data', 'longmemeval_oracle.json');
  const sPath = join(import.meta.dirname, 'data', 'longmemeval_s_cleaned.json');
  if (existsSync(oraclePath) && !args.includes('--data')) {
    dataPath = oraclePath;
    console.log('📂 LongMemEval Oracle 데이터셋 사용');
  } else if (existsSync(sPath) && !args.includes('--data')) {
    dataPath = sPath;
    console.log('📂 LongMemEval S 데이터셋 사용');
  } else {
    console.log('📂 샘플 데이터셋 사용 (10개 질문)');
  }

  console.log(`  파일: ${dataPath}`);
  console.log(`  topK: ${topK}`);
  console.log('');

  // 데이터 로드
  const raw = readFileSync(dataPath, 'utf8');
  const entries: LongMemEvalEntry[] = JSON.parse(raw);
  console.log(`📥 ${entries.length}개 질문 로드`);

  // 임시 데이터 디렉토리 (기존 데이터와 분리)
  const benchDir = join(tmpdir(), `dosi-bench-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });

  // 빈 그래프로 시작
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');

  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);

  // 옵션 체크
  const pureShard = args.includes('--pure-shard');
  const shardAddress = args.includes('--shard-address');
  const addressScope = args.includes('--address-scope');
  const districtScope = args.includes('--district-scope');
  const districtDong = args.includes('--district-dong');
  const streetWalk = args.includes('--street-walk');
  const magneticStreet = args.includes('--magnetic-street');
  const spatialRerank = args.includes('--spatial-rerank');
  if (pureShard) {
    console.log('  🔬 순수 shard 검색 모드 (Layer 0 천장 측정)');
  }
  if (shardAddress) {
    console.log('  🏘️ shard 검색 + 공간정보 힌트 모드');
  }
  if (addressScope) {
    console.log('  🎯 ADDRESS-FIRST 동 scope 검색 모드');
  }
  if (districtScope) {
    console.log('  🏙️ A: Shard embedding 기반 구(district) scope 검색');
  }
  if (districtDong) {
    console.log('  🏙️🏘️ B: 구 scope + 동 soft weight 검색');
  }
  if (streetWalk) {
    console.log('  🛤️ C: Street walk — shard 히트에서 엣지/스트리트 따라 이웃 탐색');
  }
  if (magneticStreet) {
    console.log('  🧲 Magnetic Street — shard 매칭 + 시/길이름 자기장 방사');
  }
  if (spatialRerank) {
    console.log('  🌐 Spatial Coherence Re-rank — 후보풀 내 거리/시 군집도 re-ranking');
  }

  // 1. 데이터 인제스트 (storeMemoryChunked — 먼지 분해 경로)
  console.log('\n🔄 Phase 1: LongMemEval → DOSI 그래프 변환 (먼지 분해)');
  const { shardToSession } = await ingestToGraph(entries, engine, store);

  // 1.5. Embedding 인덱스 구축
  console.log('\n🧠 Phase 1.5: Embedding 인덱스 구축');
  await engine.rebuildIndex();

  // 1.6. 공간 구조 재구축 (주소 + 스트리트)
  console.log('\n🏘️ Phase 1.6: 공간 구조 재구축 (주소·스트리트)');
  await engine.rebuildSpatial();

  // 2. 벤치마크 실행
  const modeLabel = magneticStreet ? 'magnetic street (시/길 자기장)' : streetWalk ? 'street walk' : districtDong ? '구 scope + 동 soft weight' : districtScope ? '구(district) scope' : addressScope ? 'ADDRESS-FIRST 동 scope' : shardAddress ? 'shard + 공간정보 힌트' : pureShard ? '순수 shard 검색' : '하이브리드 BM25 + Embedding (먼지 분해)';
  console.log(`\n🧪 Phase 2: 벤치마크 실행 (${modeLabel})`);
  const results = await runBenchmark(entries, engine, shardToSession, topK, pureShard, shardAddress, addressScope, districtScope, districtDong, streetWalk, magneticStreet, spatialRerank);
  console.log(`  ${results.length}개 질문 완료`);

  // 3. 결과 분석
  console.log('\n📊 Phase 3: 결과 분석\n');
  const report = analyzeResults(results);
  console.log(report);

  // 결과 저장
  const resultDir = join(import.meta.dirname, 'results');
  mkdirSync(resultDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(
    join(resultDir, `bench-${timestamp}.json`),
    JSON.stringify(results, null, 2)
  );
  writeFileSync(
    join(resultDir, `bench-${timestamp}.md`),
    report
  );
  console.log(`\n💾 결과 저장: benchmark/results/bench-${timestamp}.*`);

  // 임시 디렉토리 정리
  // (OS가 자동 정리하므로 별도 처리 없음)
}

main();
