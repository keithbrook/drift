#!/usr/bin/env tsx
/**
 * Study-Scene-IDF (D2') — scene adjacency 를 IDF 가중 / extended stopword 로 재구축.
 *
 * 배경 (D1 발견):
 *   · 현재 sceneAdj 가 대화 상투어 ("happy, these, specific, tips, remember, planning")
 *     공유로 Component 1 에 93/102 shards 몰림
 *   · 이게 propagation 실패의 진짜 원인 — pseudo-bridge
 *
 * 이 실험에서 확인:
 *   (a) Token IDF 분포 분석 — 어떤 단어가 상투어 (DF 높음), 어떤 게 domain-specific
 *   (b) Extended stopword 적용 (상투어 top-N 추가 제거) 후 adjacency 재구축
 *   (c) IDF-weighted Jaccard 로 adjacency 재계산
 *   (d) cutoff sweep 으로 component 구조 변화 관찰
 *   (e) Component 1 이 깨져 의미 있는 cluster 로 분리되는지 확인
 *
 * 사용:
 *   npx tsx benchmark/ablation/study-scene-idf.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import type { SessionRecord } from './types.js';

interface LongMemEvalEntry {
  haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
  question: string; question_id: string; question_type: string; answer: unknown;
  answer_session_ids?: string[];
}

const BASE_STOP = new Set(['the','and','for','with','that','this','are','was','were','have','has','you','your','but','from','can','will','would','could','should','some','any','all','what','when','where','how','why','user','assistant','about','like','just','think','want','need','going','know','time','make','made','help','more','than','also','them','they','there','here','into','each','very','well','only','such','most','many','much','been','being','other','sure','really','great','good','thanks','yes','feel','said','say','see','take','look','find','work','try','use','using','used','get','got','gets','one','two','way','back','come','even','down','then','before','after','since']);

function extractTokens(text: string, minLen = 4, stop: Set<string> = BASE_STOP): string[] {
  return text.toLowerCase()
    .split(/[\s.,!?;:()\[\]{}'"\-_/]+/)
    .filter((w) => w.length >= minLen && !stop.has(w));
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));

  const sessionMap = new Map<string, SessionRecord>();
  for (const e of entries) {
    const ids = e.haystack_session_ids ?? [];
    const dates = e.haystack_dates ?? [];
    for (let i = 0; i < ids.length; i++) {
      if (sessionMap.has(ids[i])) continue;
      sessionMap.set(ids[i], {
        sessionId: ids[i], date: dates[i] ?? 'unknown',
        turns: (e.haystack_sessions[i] ?? []).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.content })),
      });
    }
  }
  const sessions = Array.from(sessionMap.values());

  console.log('═══════════════════════════════════════════════════');
  console.log('🔬 Study-Scene-IDF (D2\')');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${sessions.length} 세션\n`);

  // 엔진 + ingest
  const benchDir = join(tmpdir(), `dosi-idf-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off');
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);

  const scenes = engine['store'].getScenes();
  const shards = engine['store'].getShards();
  const shardById = new Map(shards.map((s: { id: string; content: string }) => [s.id, s]));

  // ─────────────────────────────────────────────────
  // (a) 토큰 빈도 분석
  //     sceneDF: 얼마나 많은 scene 에 등장 (document frequency)
  //     sceneTF: scene 내 등장 횟수
  // ─────────────────────────────────────────────────
  const N = scenes.length;
  const sceneTokenSets = new Map<string, Set<string>>();
  const sceneTokenCounts = new Map<string, Map<string, number>>();
  for (const sc of scenes) {
    const members = sc.shardIds.map((id) => shardById.get(id)).filter(Boolean) as Array<{ content: string }>;
    const tset = new Set<string>();
    const tfreq = new Map<string, number>();
    for (const m of members) {
      for (const t of extractTokens(m.content)) {
        tset.add(t);
        tfreq.set(t, (tfreq.get(t) ?? 0) + 1);
      }
    }
    sceneTokenSets.set(sc.id, tset);
    sceneTokenCounts.set(sc.id, tfreq);
  }

  // document frequency — # scenes containing token
  const df = new Map<string, number>();
  for (const [, tset] of sceneTokenSets) {
    for (const t of tset) df.set(t, (df.get(t) ?? 0) + 1);
  }

  // IDF = log(N / df)
  const idf = new Map<string, number>();
  for (const [t, f] of df) idf.set(t, Math.log(N / f));

  console.log('═══ (a) Token DF 분포 — 상위 30 ═══');
  console.log('(높은 DF = 많은 scene 에 등장 = 상투어/filler 후보)\n');
  const dfSorted = [...df.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  console.log(`| token | scene count | IDF | 비율 |`);
  console.log(`|---|---|---|---|`);
  for (const [t, f] of dfSorted) {
    const ratio = (f / N * 100).toFixed(0);
    console.log(`| ${t} | ${f}/${N} | ${idf.get(t)!.toFixed(3)} | ${ratio}% |`);
  }

  // ─────────────────────────────────────────────────
  // (b) Extended stopword 생성 — DF >= N * threshold
  // ─────────────────────────────────────────────────
  console.log('\n═══ (b) Extended stopword 생성 ═══');
  // DF >= N * 0.5 (= 50% 이상 scene 에 등장) 이면 stopword 로 취급
  const DF_THRESHOLD = Math.ceil(N * 0.5);
  const extraStop = new Set<string>();
  for (const [t, f] of df) if (f >= DF_THRESHOLD) extraStop.add(t);
  console.log(`  DF ≥ ${DF_THRESHOLD} (= ${N} scene 중 ${(DF_THRESHOLD/N*100).toFixed(0)}% 이상) 인 ${extraStop.size} 개 token 을 추가 stopword 로:`);
  console.log(`  ${Array.from(extraStop).sort().join(' · ')}\n`);

  const combinedStop = new Set([...BASE_STOP, ...extraStop]);

  // 재계산: extended stopword 적용 후 token set
  const sceneTokensClean = new Map<string, Set<string>>();
  for (const sc of scenes) {
    const members = sc.shardIds.map((id) => shardById.get(id)).filter(Boolean) as Array<{ content: string }>;
    const tset = new Set<string>();
    for (const m of members) for (const t of extractTokens(m.content, 4, combinedStop)) tset.add(t);
    sceneTokensClean.set(sc.id, tset);
  }

  // ─────────────────────────────────────────────────
  // (c) Adjacency 재구축 — 3 방식 비교
  //   방식 1: 기존 (BASE_STOP + raw Jaccard)
  //   방식 2: extended stopword + raw Jaccard
  //   방식 3: base stopword + IDF-weighted overlap
  // ─────────────────────────────────────────────────
  function jaccard(a: Set<string>, b: Set<string>): number {
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    return (a.size + b.size - inter) === 0 ? 0 : inter / (a.size + b.size - inter);
  }

  function weightedOverlap(a: Set<string>, b: Set<string>): number {
    // sum of idf for shared tokens / sum of idf for union
    let interIdf = 0, unionIdf = 0;
    const allTokens = new Set([...a, ...b]);
    for (const t of allTokens) {
      const w = idf.get(t) ?? 0;
      unionIdf += w;
      if (a.has(t) && b.has(t)) interIdf += w;
    }
    return unionIdf === 0 ? 0 : interIdf / unionIdf;
  }

  function buildAdj(
    metric: (a: Set<string>, b: Set<string>) => number,
    tokensMap: Map<string, Set<string>>,
    cutoff: number
  ): Map<string, Set<string>> {
    const adj = new Map<string, Set<string>>();
    for (const sc of scenes) adj.set(sc.id, new Set());
    for (let i = 0; i < scenes.length; i++) {
      for (let j = i + 1; j < scenes.length; j++) {
        const a = tokensMap.get(scenes[i].id)!;
        const b = tokensMap.get(scenes[j].id)!;
        if (metric(a, b) >= cutoff) {
          adj.get(scenes[i].id)!.add(scenes[j].id);
          adj.get(scenes[j].id)!.add(scenes[i].id);
        }
      }
    }
    return adj;
  }

  function componentSizes(adj: Map<string, Set<string>>): number[] {
    const visited = new Set<string>();
    const sizes: number[] = [];
    for (const sc of scenes) {
      if (visited.has(sc.id)) continue;
      let size = 0;
      const q = [sc.id];
      visited.add(sc.id);
      while (q.length > 0) {
        const cur = q.pop()!;
        size++;
        for (const nb of adj.get(cur) ?? []) {
          if (!visited.has(nb)) { visited.add(nb); q.push(nb); }
        }
      }
      sizes.push(size);
    }
    return sizes.sort((a, b) => b - a);
  }

  function edgeCount(adj: Map<string, Set<string>>): number {
    let e = 0;
    for (const [, s] of adj) e += s.size;
    return e / 2;
  }

  console.log('═══ (c) Adjacency 방식 3개 × cutoff sweep ═══');
  console.log('(largest component 가 작을수록 의미 있는 분해, isolated 는 독립적 맥락)\n');

  console.log('### 방식 1: base stopword + raw Jaccard (현재 default)');
  console.log('| cutoff | edges | components | largest | isolated |');
  console.log('|---|---|---|---|---|');
  for (const c of [0.10, 0.15, 0.20]) {
    const adj = buildAdj(jaccard, sceneTokenSets, c);
    const sizes = componentSizes(adj);
    const iso = sizes.filter((s) => s === 1).length;
    console.log(`| ${c.toFixed(2)} | ${edgeCount(adj)} | ${sizes.length} | ${sizes[0]} | ${iso} |`);
  }

  console.log('\n### 방식 2: extended stopword (상투어 제거) + raw Jaccard');
  console.log('| cutoff | edges | components | largest | isolated |');
  console.log('|---|---|---|---|---|');
  for (const c of [0.05, 0.08, 0.10, 0.12, 0.15]) {
    const adj = buildAdj(jaccard, sceneTokensClean, c);
    const sizes = componentSizes(adj);
    const iso = sizes.filter((s) => s === 1).length;
    console.log(`| ${c.toFixed(2)} | ${edgeCount(adj)} | ${sizes.length} | ${sizes[0]} | ${iso} |`);
  }

  console.log('\n### 방식 3: base stopword + IDF-weighted overlap');
  console.log('| cutoff | edges | components | largest | isolated |');
  console.log('|---|---|---|---|---|');
  for (const c of [0.05, 0.08, 0.10, 0.12, 0.15]) {
    const adj = buildAdj(weightedOverlap, sceneTokenSets, c);
    const sizes = componentSizes(adj);
    const iso = sizes.filter((s) => s === 1).length;
    console.log(`| ${c.toFixed(2)} | ${edgeCount(adj)} | ${sizes.length} | ${sizes[0]} | ${iso} |`);
  }

  // ─────────────────────────────────────────────────
  // (d) 방식 2 cutoff=0.10 에서 실제 연결 관계 들여다보기
  // ─────────────────────────────────────────────────
  console.log('\n═══ (d) 방식 2 (extended stopword) cutoff=0.10 — 의미 있는 연결 확인 ═══\n');
  const cleanAdj = buildAdj(jaccard, sceneTokensClean, 0.10);
  for (const sc of scenes.sort((a, b) => b.shardIds.length - a.shardIds.length).slice(0, 10)) {
    const neighbors = Array.from(cleanAdj.get(sc.id) ?? new Set<string>());
    if (neighbors.length === 0) continue;
    const summary = sc.summary.slice(0, 50).replace(/\s+/g, ' ');
    console.log(`[${sc.shardIds.length}] ${summary}…`);
    for (const nb of neighbors.slice(0, 3)) {
      const nbScene = scenes.find((s) => s.id === nb);
      if (!nbScene) continue;
      // 공유 토큰 (clean)
      const mine = sceneTokensClean.get(sc.id)!;
      const theirs = sceneTokensClean.get(nb)!;
      const shared: string[] = [];
      for (const t of mine) if (theirs.has(t)) shared.push(t);
      const nbSumm = nbScene.summary.slice(0, 40).replace(/\s+/g, ' ');
      console.log(`   ↔ ${nbSumm}… | 공유: ${shared.slice(0, 5).join('·')}`);
    }
    console.log('');
  }

  // ─────────────────────────────────────────────────
  // (e) 방식 3 IDF-weighted cutoff=0.10 연결 확인
  // ─────────────────────────────────────────────────
  console.log('\n═══ (e) 방식 3 (IDF-weighted) cutoff=0.10 연결 확인 ═══\n');
  const idfAdj = buildAdj(weightedOverlap, sceneTokenSets, 0.10);
  for (const sc of scenes.sort((a, b) => b.shardIds.length - a.shardIds.length).slice(0, 10)) {
    const neighbors = Array.from(idfAdj.get(sc.id) ?? new Set<string>());
    if (neighbors.length === 0) continue;
    const summary = sc.summary.slice(0, 50).replace(/\s+/g, ' ');
    console.log(`[${sc.shardIds.length}] ${summary}…`);
    for (const nb of neighbors.slice(0, 3)) {
      const nbScene = scenes.find((s) => s.id === nb);
      if (!nbScene) continue;
      const mine = sceneTokenSets.get(sc.id)!;
      const theirs = sceneTokenSets.get(nb)!;
      const shared: Array<{ t: string; idf: number }> = [];
      for (const t of mine) if (theirs.has(t)) shared.push({ t, idf: idf.get(t) ?? 0 });
      shared.sort((a, b) => b.idf - a.idf);
      const nbSumm = nbScene.summary.slice(0, 40).replace(/\s+/g, ' ');
      console.log(`   ↔ ${nbSumm}… | 공유 (IDF순): ${shared.slice(0, 5).map((s) => `${s.t}(${s.idf.toFixed(1)})`).join(' · ')}`);
    }
    console.log('');
  }

  // 저장
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `study-scene-idf-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({
    extraStopwords: Array.from(extraStop),
    dfDistribution: Array.from(df.entries()).sort((a, b) => b[1] - a[1]).slice(0, 50),
  }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
