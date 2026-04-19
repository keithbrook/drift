#!/usr/bin/env tsx
/**
 * Diagnose-Spatial-Flow (A') — DOSI 공간 흐름 진단.
 *
 * 설계 취지:
 *   "구가 얼마나 응집됐나" 닫힌 질문 대신, 주소+네트워크를 **능동적으로 건들어** 흐름을 파악.
 *   자기장 · 유동인구 이미지에 맞는 4 지표:
 *
 *     A1. 구 응집도 (static)         — baseline: 자리를 제대로 잡았나?
 *     A2. 거리-구 브리지 비율         — 흐름 채널(highway) 존재하는가?
 *     A3. 쿼리-흐름 추적 (propagation)— 자기장이 정답까지 끌어오는가?
 *     A4. 기대 세션 분산도            — 정답이 같은 구에 뭉쳤나, 거리 건너 흩어졌나?
 *                                       (카테고리별 분해 — single-session vs multi-session vs temporal)
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-spatial-flow.ts --sample --topk 5
 *   npx tsx benchmark/ablation/diagnose-spatial-flow.ts --sample --topk 5 --modes similarity,urban_plan
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord, QAQuestion, Retriever } from './types.js';

type Mode = 'off' | 'similarity' | 'urban_plan';

interface LongMemEvalEntry {
  question_id: string;
  question_type: string;
  question: string;
  answer: unknown;
  question_date?: string;
  haystack_session_ids: string[];
  haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>;
  answer_session_ids: string[];
}

function parseLongMemEval(entries: LongMemEvalEntry[]) {
  const questions: QAQuestion[] = [];
  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    let gt: string;
    if (typeof e.answer === 'string') gt = e.answer;
    else if (Array.isArray(e.answer)) gt = (e.answer as unknown[]).map(String).join(' | ');
    else if (e.answer == null) gt = '';
    else gt = String(e.answer);
    questions.push({
      id: e.question_id, type: e.question_type, question: e.question,
      groundTruth: gt, expectedSessionIds: e.answer_session_ids ?? [],
      questionDate: e.question_date,
    });
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    const haystacks = e.haystack_sessions ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (haystacks[i] ?? []).map((t) => ({
          role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content,
        })),
      });
    }
  }
  return { questions, sessions: Array.from(sessionMap.values()) };
}

// ─────────────────────────────────────────────────
// Token helper (shard content → token set)
// ─────────────────────────────────────────────────

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'were', 'have', 'has', 'not', 'you', 'your', 'but', 'from', 'can', 'will', 'would', 'could', 'should', 'some', 'any', 'all', 'what', 'when', 'where', 'how', 'why', 'user', 'assistant']);

function shardTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const w of text.toLowerCase().split(/[\s.,!?;:()\[\]{}'"\-_/]+/)) {
    if (w.length < 4) continue;
    if (STOP.has(w)) continue;
    tokens.add(w);
  }
  return tokens;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const uni = a.size + b.size - inter;
  return uni === 0 ? 0 : inter / uni;
}

// ─────────────────────────────────────────────────
// A1. 구 응집도
// ─────────────────────────────────────────────────

function measureA1(engine: SpatialMemoryEngine): {
  unitCount: number;
  singletonRatio: number;
  weightedMeanJaccard: number;
  medianUnitSize: number;
  perUnitSample: Array<{ id: string; size: number; meanJaccard: number }>;
} {
  const snap = engine.getSpatialFlowSnapshot();
  const shards = engine['store'].getShards();  // private access via bracket — diagnostic only
  const shardById = new Map(shards.map((s: { id: string; content: string }) => [s.id, s] as const));

  const units = Array.from(snap.districtUnits.values());
  if (units.length === 0) {
    return { unitCount: 0, singletonRatio: 0, weightedMeanJaccard: 0, medianUnitSize: 0, perUnitSample: [] };
  }

  let totalPairs = 0;
  let sumJaccard = 0;
  const perUnit: Array<{ id: string; size: number; meanJaccard: number }> = [];
  let singletons = 0;

  for (const u of units) {
    const members = u.shardIds.map((id) => shardById.get(id)).filter(Boolean) as Array<{ id: string; content: string }>;
    if (members.length < 2) {
      singletons++;
      perUnit.push({ id: u.id, size: members.length, meanJaccard: NaN });
      continue;
    }
    const tokenSets = members.map((m) => shardTokens(m.content));
    let unitPairs = 0;
    let unitSum = 0;
    for (let i = 0; i < tokenSets.length; i++) {
      for (let j = i + 1; j < tokenSets.length; j++) {
        unitPairs++;
        unitSum += jaccard(tokenSets[i], tokenSets[j]);
      }
    }
    const mean = unitPairs > 0 ? unitSum / unitPairs : 0;
    perUnit.push({ id: u.id, size: members.length, meanJaccard: mean });
    totalPairs += unitPairs;
    sumJaccard += unitSum;
  }

  const sizes = units.map((u) => u.shardIds.length).sort((a, b) => a - b);
  const medianUnitSize = sizes[Math.floor(sizes.length / 2)] ?? 0;

  return {
    unitCount: units.length,
    singletonRatio: singletons / units.length,
    weightedMeanJaccard: totalPairs > 0 ? sumJaccard / totalPairs : 0,
    medianUnitSize,
    perUnitSample: perUnit.sort((a, b) => b.size - a.size).slice(0, 5),
  };
}

// ─────────────────────────────────────────────────
// A2. 거리-구 브리지 비율
// ─────────────────────────────────────────────────

function measureA2(engine: SpatialMemoryEngine): {
  streetCount: number;
  localStreetCount: number;    // 구 1 개만 있는 거리
  bridgeStreetCount: number;   // 구 2+ 를 관통하는 거리
  bridgeRatio: number;
  topBridges: Array<{ streetId: string; shardCount: number; districts: string[] }>;
  shardsOnBridges: number;
  shardsTotal: number;
} {
  const snap = engine.getSpatialFlowSnapshot();
  if (snap.shardToDistrictUnit.size === 0) {
    return { streetCount: 0, localStreetCount: 0, bridgeStreetCount: 0, bridgeRatio: 0, topBridges: [], shardsOnBridges: 0, shardsTotal: 0 };
  }

  let local = 0, bridge = 0, shardsOnBridges = 0;
  let shardsTotal = 0;
  const bridgeList: Array<{ streetId: string; shardCount: number; districts: string[] }> = [];

  for (const [streetId, shardIds] of snap.streetToShards) {
    const districtsInStreet = new Set<string>();
    for (const sid of shardIds) {
      const d = snap.shardToDistrictUnit.get(sid);
      if (d) districtsInStreet.add(d);
    }
    shardsTotal += shardIds.length;
    if (districtsInStreet.size >= 2) {
      bridge++;
      shardsOnBridges += shardIds.length;
      bridgeList.push({ streetId, shardCount: shardIds.length, districts: Array.from(districtsInStreet) });
    } else {
      local++;
    }
  }

  bridgeList.sort((a, b) => b.shardCount - a.shardCount);
  return {
    streetCount: local + bridge,
    localStreetCount: local,
    bridgeStreetCount: bridge,
    bridgeRatio: (local + bridge) > 0 ? bridge / (local + bridge) : 0,
    topBridges: bridgeList.slice(0, 5).map((b) => ({ ...b, districts: b.districts.slice(0, 5) })),
    shardsOnBridges,
    shardsTotal,
  };
}

// ─────────────────────────────────────────────────
// A3. 쿼리-흐름 추적
//   seed BM25 → district 활성 → street adjacency 전파 → 도달 shard 에 expected session 포함 여부
// ─────────────────────────────────────────────────

async function measureA3(
  engine: SpatialMemoryEngine,
  shardToSession: Map<string, string>,
  questions: QAQuestion[],
  seedK: number
): Promise<{
  overall: { seedHit5: number; propagatedHit5: number; propagatedDelta: number; avgReachedShards: number };
  byCategory: Record<string, { n: number; seedHit5: number; propagatedHit5: number; delta: number }>;
}> {
  const snap = engine.getSpatialFlowSnapshot();
  const hasDistrict = snap.shardToDistrictUnit.size > 0;

  const results: Array<{ qtype: string; seedHit: number; propHit: number; reached: number }> = [];

  for (const q of questions) {
    const expected = new Set(q.expectedSessionIds);

    // seed shards (순수 BM25+embedding)
    const seeds = await engine.searchSeedShards(q.question, seedK);
    const seedShardIds = new Set(seeds.map((s) => s.shardId));
    const seedSessionSet = new Set<string>();
    for (const sid of seedShardIds) {
      const ses = shardToSession.get(sid);
      if (ses) seedSessionSet.add(ses);
    }
    const seedHit = Array.from(seedSessionSet).some((s) => expected.has(s)) ? 1 : 0;

    // propagation: seed 들의 street → adjacent streets → 그 street 의 shard 들
    const reachedShardIds = new Set<string>(seedShardIds);
    if (hasDistrict) {
      // activated districts (from seeds) — 로깅 용, propagation 자체엔 필수 아님
      const seedStreets = new Set<string>();
      for (const sid of seedShardIds) {
        const st = snap.shardToStreet.get(sid);
        if (st) seedStreets.add(st);
      }
      // 1-hop street adjacency 전파
      for (const st of seedStreets) {
        const adj = snap.streetAdj.get(st);
        if (!adj) continue;
        for (const adjSt of adj) {
          const shs = snap.streetToShards.get(adjSt);
          if (!shs) continue;
          for (const s of shs) reachedShardIds.add(s);
        }
      }
    }
    const propSessionSet = new Set<string>();
    for (const sid of reachedShardIds) {
      const ses = shardToSession.get(sid);
      if (ses) propSessionSet.add(ses);
    }
    const propHit = Array.from(propSessionSet).some((s) => expected.has(s)) ? 1 : 0;

    results.push({ qtype: q.type, seedHit, propHit, reached: reachedShardIds.size });
  }

  const mean = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length);
  const overall = {
    seedHit5: mean(results.map((r) => r.seedHit)),
    propagatedHit5: mean(results.map((r) => r.propHit)),
    propagatedDelta: mean(results.map((r) => r.propHit - r.seedHit)),
    avgReachedShards: mean(results.map((r) => r.reached)),
  };
  const byType = new Map<string, typeof results>();
  for (const r of results) {
    if (!byType.has(r.qtype)) byType.set(r.qtype, []);
    byType.get(r.qtype)!.push(r);
  }
  const byCategory: Record<string, { n: number; seedHit5: number; propagatedHit5: number; delta: number }> = {};
  for (const [cat, rows] of byType) {
    byCategory[cat] = {
      n: rows.length,
      seedHit5: mean(rows.map((r) => r.seedHit)),
      propagatedHit5: mean(rows.map((r) => r.propHit)),
      delta: mean(rows.map((r) => r.propHit - r.seedHit)),
    };
  }
  return { overall, byCategory };
}

// ─────────────────────────────────────────────────
// A4. 기대 세션 분산도 (카테고리별 분해)
// ─────────────────────────────────────────────────

function measureA4(
  engine: SpatialMemoryEngine,
  sessionToShards: Map<string, string[]>,
  questions: QAQuestion[]
): {
  byCategory: Record<string, {
    n: number;
    multiSessionQuestions: number;
    sameDistrictRatio: number;       // 기대 세션들이 전부 같은 구에 있는 비율
    avgStreetHops: number;            // 기대 세션들 간 평균 street 최단거리 (0 = 같은 street, 1 = 인접, Inf = 미연결)
    connectedRatio: number;           // 기대 세션들이 street 로 연결된 비율
  }>;
} {
  const snap = engine.getSpatialFlowSnapshot();
  const hasDistrict = snap.shardToDistrictUnit.size > 0;

  // BFS helper on streetAdj
  function streetHops(fromStreet: string, targets: Set<string>, maxHops = 3): number {
    if (targets.has(fromStreet)) return 0;
    const visited = new Set<string>([fromStreet]);
    let frontier: string[] = [fromStreet];
    for (let hop = 1; hop <= maxHops; hop++) {
      const next: string[] = [];
      for (const st of frontier) {
        const adj = snap.streetAdj.get(st);
        if (!adj) continue;
        for (const a of adj) {
          if (visited.has(a)) continue;
          visited.add(a);
          if (targets.has(a)) return hop;
          next.push(a);
        }
      }
      frontier = next;
    }
    return Infinity;
  }

  interface QStat { qtype: string; sameDistrict?: boolean; hops: number[]; connected: number; total: number; }
  const stats: QStat[] = [];

  for (const q of questions) {
    if (q.expectedSessionIds.length < 2) continue; // 분산도는 다중 기대 세션에만 의미
    // 기대 세션들의 shard → district, street
    const expShardIds: string[] = [];
    for (const sid of q.expectedSessionIds) {
      const shIds = sessionToShards.get(sid);
      if (shIds) expShardIds.push(...shIds);
    }
    if (expShardIds.length < 2) continue;

    // district 분산
    let sameDistrict: boolean | undefined;
    if (hasDistrict) {
      const ds = new Set<string>();
      for (const shId of expShardIds) {
        const d = snap.shardToDistrictUnit.get(shId);
        if (d) ds.add(d);
      }
      sameDistrict = ds.size === 1;
    }

    // street 간 최단 hop (pairwise)
    const expStreets = expShardIds
      .map((id) => snap.shardToStreet.get(id))
      .filter((s): s is string => !!s);
    const uniqueStreets = Array.from(new Set(expStreets));
    const hops: number[] = [];
    let connected = 0, total = 0;
    for (let i = 0; i < uniqueStreets.length; i++) {
      for (let j = i + 1; j < uniqueStreets.length; j++) {
        total++;
        const h = streetHops(uniqueStreets[i], new Set([uniqueStreets[j]]));
        if (h < Infinity) {
          hops.push(h);
          connected++;
        }
      }
    }
    stats.push({ qtype: q.type, sameDistrict, hops, connected, total });
  }

  const byType = new Map<string, QStat[]>();
  for (const s of stats) {
    if (!byType.has(s.qtype)) byType.set(s.qtype, []);
    byType.get(s.qtype)!.push(s);
  }
  const byCategory: Record<string, { n: number; multiSessionQuestions: number; sameDistrictRatio: number; avgStreetHops: number; connectedRatio: number }> = {};
  for (const [cat, rows] of byType) {
    const multi = rows.length;
    const sdRows = rows.filter((r) => r.sameDistrict !== undefined);
    const sameDistrictRatio = sdRows.length > 0
      ? sdRows.filter((r) => r.sameDistrict).length / sdRows.length
      : 0;
    const allHops = rows.flatMap((r) => r.hops);
    const avgStreetHops = allHops.length > 0 ? allHops.reduce((s, v) => s + v, 0) / allHops.length : 0;
    const totalPairs = rows.reduce((s, r) => s + r.total, 0);
    const connectedPairs = rows.reduce((s, r) => s + r.connected, 0);
    byCategory[cat] = {
      n: rows.length,
      multiSessionQuestions: multi,
      sameDistrictRatio,
      avgStreetHops,
      connectedRatio: totalPairs > 0 ? connectedPairs / totalPairs : 0,
    };
  }
  return { byCategory };
}

// ─────────────────────────────────────────────────
// Mode runner
// ─────────────────────────────────────────────────

async function runMode(mode: Mode, sessions: SessionRecord[], questions: QAQuestion[], topK: number) {
  const benchDir = join(tmpdir(), `dosi-flow-${mode}-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');

  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode(mode);
  const retr: Retriever = await createAlphaRetriever(engine, { name: `alpha_dosi_${mode}` });

  console.error(`\n── MODE: ${mode} ──`);
  await retr.ingest(sessions);

  // sessionToShards 매핑 복원 — retriever 는 내부에 있지만 외부에 안 내보내서 다시 계산.
  // sessionId → shard.id : 한 session 당 하나씩 storeMemoryChunked 했으므로, createdAt 순서로 shard 를 훑어서 역매핑.
  const sessionToShards = new Map<string, string[]>();
  const shardToSession = new Map<string, string>();
  const allShards = engine['store'].getShards();
  // sessions 순서대로 ingest 됐으니 같은 순서로 매핑
  for (let i = 0; i < sessions.length; i++) {
    const sid = sessions[i].sessionId;
    const shId = allShards[i]?.id;
    if (shId) {
      sessionToShards.set(sid, [shId]);
      shardToSession.set(shId, sid);
    }
  }

  const snap = engine.getDistrictRegistrySnapshot();
  const a1 = measureA1(engine);
  const a2 = measureA2(engine);
  const a3 = await measureA3(engine, shardToSession, questions, topK);
  const a4 = measureA4(engine, sessionToShards, questions);

  return { mode, snap, a1, a2, a3, a4 };
}

// ─────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const useFull = args.includes('--full');
  const topKArg = args.indexOf('--topk');
  const topK = topKArg >= 0 ? parseInt(args[topKArg + 1], 10) : 5;
  const modesArg = args.indexOf('--modes');
  const modes: Mode[] = modesArg >= 0
    ? args[modesArg + 1].split(',').map((s) => s.trim()) as Mode[]
    : ['off', 'similarity', 'urban_plan'];

  const dataFile = useFull ? 'longmemeval_oracle.json'
                 : useSample ? 'longmemeval_oracle_50.json'
                 : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);

  console.log('═══════════════════════════════════════════════════');
  console.log('🌊 Diagnose-Spatial-Flow (A\')');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${questions.length}Q / ${sessions.length}S`);
  console.log(`  seedK: ${topK} · modes: ${modes.join(', ')}`);

  const results = [];
  for (const mode of modes) {
    results.push(await runMode(mode, sessions, questions, topK));
  }

  // ── 출력 ──
  console.log('\n═══ A1. 구 응집도 (static) ═══');
  console.log(`| mode | units | singletons | median size | weighted pairwise Jaccard |`);
  console.log(`|---|---|---|---|---|`);
  for (const r of results) {
    console.log(`| ${r.mode} | ${r.a1.unitCount} | ${(r.a1.singletonRatio * 100).toFixed(1)}% | ${r.a1.medianUnitSize} | ${r.a1.weightedMeanJaccard.toFixed(3)} |`);
  }

  console.log('\n═══ A2. 거리-구 브리지 ═══');
  console.log(`| mode | streets | local | bridge | bridge % | shards on bridges |`);
  console.log(`|---|---|---|---|---|---|`);
  for (const r of results) {
    console.log(`| ${r.mode} | ${r.a2.streetCount} | ${r.a2.localStreetCount} | ${r.a2.bridgeStreetCount} | ${(r.a2.bridgeRatio * 100).toFixed(1)}% | ${r.a2.shardsOnBridges}/${r.a2.shardsTotal} |`);
  }

  console.log('\n═══ A3. 쿼리-흐름 추적 (seed → +street propagation) ═══');
  console.log(`| mode | seed hit@${topK} | propagated hit@${topK} | Δ | avg reached shards |`);
  console.log(`|---|---|---|---|---|`);
  for (const r of results) {
    const o = r.a3.overall;
    console.log(`| ${r.mode} | ${(o.seedHit5 * 100).toFixed(1)}% | ${(o.propagatedHit5 * 100).toFixed(1)}% | ${(o.propagatedDelta * 100).toFixed(1)}pp | ${o.avgReachedShards.toFixed(1)} |`);
  }

  console.log('\n═══ A3 카테고리별 (propagation Δ) ═══');
  const allCats = new Set<string>();
  for (const r of results) for (const c of Object.keys(r.a3.byCategory)) allCats.add(c);
  const catList = Array.from(allCats).sort();
  console.log('| category | N | ' + results.map((r) => `${r.mode} Δ`).join(' | ') + ' |');
  console.log('|---|---|' + results.map(() => '---').join('|') + '|');
  for (const cat of catList) {
    const n = results[0].a3.byCategory[cat]?.n ?? 0;
    const row = `| ${cat} | ${n} | ` +
      results.map((r) => {
        const v = r.a3.byCategory[cat];
        return v ? `${(v.delta * 100).toFixed(1)}pp (${(v.seedHit5 * 100).toFixed(0)}→${(v.propagatedHit5 * 100).toFixed(0)})` : '—';
      }).join(' | ') + ' |';
    console.log(row);
  }

  console.log('\n═══ A4. 기대 세션 분산도 (카테고리별) ═══');
  console.log('단위: sameDistrict% = 기대 세션들 전부 같은 구; hops = 기대 세션 쌍 평균 street 최단거리; conn% = street 로 도달 가능한 쌍 비율');
  for (const r of results) {
    console.log(`\n  [mode = ${r.mode}]`);
    console.log('  | category | n | sameDistrict% | avgStreetHops | connected% |');
    console.log('  |---|---|---|---|---|');
    for (const cat of Object.keys(r.a4.byCategory).sort()) {
      const v = r.a4.byCategory[cat];
      const sd = r.snap.units > 0 ? `${(v.sameDistrictRatio * 100).toFixed(1)}%` : '—';
      const hops = v.avgStreetHops > 0 ? v.avgStreetHops.toFixed(2) : '—';
      console.log(`  | ${cat} | ${v.n} | ${sd} | ${hops} | ${(v.connectedRatio * 100).toFixed(1)}% |`);
    }
  }

  // ── 저장 ──
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `spatial-flow-${ts}.json`);
  writeFileSync(outJson, JSON.stringify(results, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
