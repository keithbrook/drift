#!/usr/bin/env tsx
/**
 * Diagnose-Scene-Network — scene 간 adjacency 구축 가능성 진단.
 *
 * 이전 진단 (scene-state):
 *   · 22 scene 이 자연스럽게 clustering (내 이전 추측 틀림)
 *   · multi-session 질문의 90% 가 scene 을 건너뜀 → scene 간 bridge 필요
 *   · scene.spatialNodeIds 는 shard 전용 chunk node 라 scene 간 공유 없음
 *
 * 이 진단에서 확인:
 *   (1) 10 개 singleton scene 내용 — 고유한가, 편입 가능한가
 *   (2) scene adjacency 구축용 신호 — summary keyword / content keyword / domain overlap
 *   (3) cutoff 별 scene 네트워크 구조 (connected components, degree)
 *   (4) 기대 세션 scene 쌍이 이 adjacency 로 연결되는 비율 (bridge 가능성)
 *
 * 이 결과가 "sceneAdj 를 엔진에 구현할 만한 가치가 있는가" 판정 기준.
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-scene-network.ts --sample
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore } from '../../src/storage.js';
import { SpatialMemoryEngine } from '../../src/engine.js';
import { createAlphaRetriever } from './retrieval-alpha.js';
import { inferDomain } from '../../src/chunker.js';
import type { SessionRecord, QAQuestion } from './types.js';

interface LongMemEvalEntry {
  question_id: string; question_type: string; question: string; answer: unknown;
  haystack_session_ids: string[]; haystack_dates?: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
  answer_session_ids: string[];
}

function parseLongMemEval(entries: LongMemEvalEntry[]) {
  const sessionMap = new Map<string, SessionRecord>();
  const questions: QAQuestion[] = [];
  for (const e of entries) {
    let gt: string;
    if (typeof e.answer === 'string') gt = e.answer;
    else if (Array.isArray(e.answer)) gt = (e.answer as unknown[]).map(String).join(' | ');
    else gt = e.answer == null ? '' : String(e.answer);
    questions.push({
      id: e.question_id, type: e.question_type, question: e.question,
      groundTruth: gt, expectedSessionIds: e.answer_session_ids ?? [],
    });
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
  return { questions, sessions: Array.from(sessionMap.values()) };
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'were', 'have', 'has', 'not', 'you', 'your', 'but', 'from', 'can', 'will', 'would', 'could', 'should', 'some', 'any', 'all', 'what', 'when', 'where', 'how', 'why', 'user', 'assistant', 'about', 'like', 'just', 'think', 'want', 'need', 'going', 'know', 'time', 'make', 'made', 'help']);

function tokens(text: string, minLen = 4): Set<string> {
  const s = new Set<string>();
  for (const w of text.toLowerCase().split(/[\s.,!?;:()\[\]{}'"\-_/]+/)) {
    if (w.length < minLen || STOP.has(w)) continue;
    s.add(w);
  }
  return s;
}
function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const uni = a.size + b.size - inter;
  return uni === 0 ? 0 : inter / uni;
}

async function main() {
  const args = process.argv.slice(2);
  const useSample = args.includes('--sample');
  const dataFile = useSample ? 'longmemeval_oracle_50.json' : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);

  console.log('═══════════════════════════════════════════════════');
  console.log('🕸 Diagnose-Scene-Network');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${questions.length}Q / ${sessions.length}S`);

  const benchDir = join(tmpdir(), `dosi-scenenet-${Date.now()}`);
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
  const shardById = new Map(shards.map((s: { id: string; content: string }) => [s.id, s] as const));

  // scene → aggregated tokens (member shards 의 content 합쳐서)
  const sceneTokens = new Map<string, Set<string>>();
  const sceneSummaryTokens = new Map<string, Set<string>>();
  const sceneDomain = new Map<string, string>();
  for (const sc of scenes) {
    const agg = new Set<string>();
    for (const sid of sc.shardIds) {
      const sh = shardById.get(sid);
      if (!sh) continue;
      for (const t of tokens(sh.content, 4)) agg.add(t);
    }
    sceneTokens.set(sc.id, agg);
    sceneSummaryTokens.set(sc.id, tokens(sc.summary, 4));
    // domain: scene member shards 의 dominant domain (inferDomain)
    const domFreq = new Map<string, number>();
    for (const sid of sc.shardIds) {
      const sh = shardById.get(sid);
      if (!sh) continue;
      const d = inferDomain(sh.content);
      domFreq.set(d, (domFreq.get(d) ?? 0) + 1);
    }
    const dom = [...domFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'general';
    sceneDomain.set(sc.id, dom);
  }

  // ─────────────────────────────────────────────────
  // (1) Singleton scene 분석
  // ─────────────────────────────────────────────────
  console.log('\n═══ (1) Singleton scene 10 개 ═══');
  const singletons = scenes.filter((sc: { shardIds: string[] }) => sc.shardIds.length === 1);
  for (const sc of singletons) {
    const sh = shardById.get(sc.shardIds[0]);
    const contentHead = sh?.content?.slice(0, 120).replace(/\s+/g, ' ') ?? '(없음)';
    const dom = sceneDomain.get(sc.id);
    console.log(`  [${dom}] ${contentHead}…`);
  }

  // ─────────────────────────────────────────────────
  // (2) Scene 쌍 adjacency 원자재 측정
  // ─────────────────────────────────────────────────
  console.log('\n═══ (2) Scene 쌍 adjacency — content keyword Jaccard 분포 ═══');
  const pairs: Array<{ a: string; b: string; sumJ: number; conJ: number; sameDom: boolean }> = [];
  for (let i = 0; i < scenes.length; i++) {
    for (let j = i + 1; j < scenes.length; j++) {
      const a = scenes[i], b = scenes[j];
      const sumJ = jaccard(sceneSummaryTokens.get(a.id)!, sceneSummaryTokens.get(b.id)!);
      const conJ = jaccard(sceneTokens.get(a.id)!, sceneTokens.get(b.id)!);
      const sameDom = sceneDomain.get(a.id) === sceneDomain.get(b.id);
      pairs.push({ a: a.id, b: b.id, sumJ, conJ, sameDom });
    }
  }
  const conVals = pairs.map((p) => p.conJ).sort((a, b) => a - b);
  const bucket = (lo: number, hi: number) => conVals.filter((v) => v >= lo && v < hi).length;
  console.log('| content Jaccard bucket | pair count |');
  console.log('|---|---|');
  console.log(`| 0.00–0.05 | ${bucket(0.00, 0.05)} |`);
  console.log(`| 0.05–0.10 | ${bucket(0.05, 0.10)} |`);
  console.log(`| 0.10–0.15 | ${bucket(0.10, 0.15)} |`);
  console.log(`| 0.15–0.20 | ${bucket(0.15, 0.20)} |`);
  console.log(`| 0.20–0.30 | ${bucket(0.20, 0.30)} |`);
  console.log(`| 0.30+    | ${conVals.filter((v) => v >= 0.30).length} |`);
  const p50 = conVals[Math.floor(conVals.length * 0.5)] ?? 0;
  const p90 = conVals[Math.floor(conVals.length * 0.9)] ?? 0;
  const p95 = conVals[Math.floor(conVals.length * 0.95)] ?? 0;
  console.log(`  총 pair: ${pairs.length} · median ${p50.toFixed(3)} · p90 ${p90.toFixed(3)} · p95 ${p95.toFixed(3)}`);

  // ─────────────────────────────────────────────────
  // (3) cutoff 별 connected components
  // ─────────────────────────────────────────────────
  console.log('\n═══ (3) Adjacency cutoff 별 scene 네트워크 구조 ═══');
  const cutoffs = [0.05, 0.08, 0.10, 0.15, 0.20];
  function connectedComponents(adj: Map<string, Set<string>>): number[] {
    const visited = new Set<string>();
    const comps: number[] = [];
    for (const node of adj.keys()) {
      if (visited.has(node)) continue;
      let size = 0;
      const q = [node];
      visited.add(node);
      while (q.length > 0) {
        const cur = q.pop()!;
        size++;
        for (const nb of adj.get(cur) ?? []) {
          if (!visited.has(nb)) { visited.add(nb); q.push(nb); }
        }
      }
      comps.push(size);
    }
    return comps.sort((a, b) => b - a);
  }
  console.log('| cutoff | edges | components | largest | mean degree |');
  console.log('|---|---|---|---|---|');
  for (const c of cutoffs) {
    const adj = new Map<string, Set<string>>();
    for (const sc of scenes) adj.set(sc.id, new Set());
    let edges = 0;
    for (const p of pairs) {
      if (p.conJ >= c) {
        adj.get(p.a)!.add(p.b);
        adj.get(p.b)!.add(p.a);
        edges++;
      }
    }
    const comps = connectedComponents(adj);
    const meanDeg = edges > 0 ? (2 * edges) / scenes.length : 0;
    console.log(`| ${c.toFixed(2)} | ${edges} | ${comps.length} | ${comps[0]} | ${meanDeg.toFixed(1)} |`);
  }

  // ─────────────────────────────────────────────────
  // (4) 기대 세션 scene 쌍이 sceneAdj 로 연결되는가
  // ─────────────────────────────────────────────────
  console.log('\n═══ (4) 기대 세션 scene 쌍의 adjacency 도달성 ═══');
  const sessionToShard = new Map<string, string>();
  for (let i = 0; i < sessions.length; i++) {
    if (shards[i]) sessionToShard.set(sessions[i].sessionId, shards[i].id);
  }
  const shardToScene = new Map<string, string>();
  for (const sc of scenes) for (const sid of sc.shardIds) shardToScene.set(sid, sc.id);

  function bfsSceneHops(adj: Map<string, Set<string>>, from: string, to: string, maxHops = 3): number {
    if (from === to) return 0;
    const visited = new Set<string>([from]);
    let frontier: string[] = [from];
    for (let h = 1; h <= maxHops; h++) {
      const next: string[] = [];
      for (const s of frontier) {
        const neigh = adj.get(s);
        if (!neigh) continue;
        for (const n of neigh) {
          if (visited.has(n)) continue;
          visited.add(n);
          if (n === to) return h;
          next.push(n);
        }
      }
      frontier = next;
    }
    return Infinity;
  }

  // cutoff 0.10 adjacency 구축 (합리적 중간값)
  const CUTOFF = 0.10;
  const adj = new Map<string, Set<string>>();
  for (const sc of scenes) adj.set(sc.id, new Set());
  for (const p of pairs) {
    if (p.conJ >= CUTOFF) {
      adj.get(p.a)!.add(p.b);
      adj.get(p.b)!.add(p.a);
    }
  }

  const byCat = new Map<string, QAQuestion[]>();
  for (const q of questions) {
    if (!byCat.has(q.type)) byCat.set(q.type, []);
    byCat.get(q.type)!.push(q);
  }
  console.log(`adjacency cutoff ${CUTOFF} 기준:`);
  console.log('| category | multi-expected N | sameScene | 1-hop | 2-hop | unreachable |');
  console.log('|---|---|---|---|---|---|');
  for (const [cat, qs] of [...byCat.entries()].sort()) {
    const multi = qs.filter((q) => q.expectedSessionIds.length >= 2);
    if (multi.length === 0) { console.log(`| ${cat} | 0 | — | — | — | — |`); continue; }
    let same = 0, h1 = 0, h2 = 0, un = 0, total = 0;
    for (const q of multi) {
      const scList = q.expectedSessionIds.map((sid) => {
        const sh = sessionToShard.get(sid);
        return sh ? shardToScene.get(sh) : undefined;
      }).filter((s): s is string => !!s);
      for (let i = 0; i < scList.length; i++) {
        for (let j = i + 1; j < scList.length; j++) {
          total++;
          if (scList[i] === scList[j]) { same++; continue; }
          const h = bfsSceneHops(adj, scList[i], scList[j]);
          if (h === 1) h1++;
          else if (h === 2) h2++;
          else un++;
        }
      }
    }
    if (total === 0) continue;
    const pct = (n: number) => `${n} (${((n / total) * 100).toFixed(0)}%)`;
    console.log(`| ${cat} | ${multi.length} | ${pct(same)} | ${pct(h1)} | ${pct(h2)} | ${pct(un)} |`);
  }

  // (5) domain prior 가미 — same-domain 이면 추가 bridge
  console.log('\n═══ (5) content Jaccard + same-domain bridge (cutoff 0.10 + domain) ═══');
  const adj2 = new Map<string, Set<string>>();
  for (const sc of scenes) adj2.set(sc.id, new Set());
  let edges2 = 0;
  for (const p of pairs) {
    if (p.conJ >= CUTOFF || p.sameDom) {
      adj2.get(p.a)!.add(p.b);
      adj2.get(p.b)!.add(p.a);
      edges2++;
    }
  }
  const comps2 = connectedComponents(adj2);
  console.log(`edges ${edges2} · components ${comps2.length} · largest ${comps2[0]}`);
  console.log('| category | multi-expected | sameScene | 1-hop | 2-hop | unreachable |');
  console.log('|---|---|---|---|---|---|');
  for (const [cat, qs] of [...byCat.entries()].sort()) {
    const multi = qs.filter((q) => q.expectedSessionIds.length >= 2);
    if (multi.length === 0) continue;
    let same = 0, h1 = 0, h2 = 0, un = 0, total = 0;
    for (const q of multi) {
      const scList = q.expectedSessionIds.map((sid) => {
        const sh = sessionToShard.get(sid);
        return sh ? shardToScene.get(sh) : undefined;
      }).filter((s): s is string => !!s);
      for (let i = 0; i < scList.length; i++) {
        for (let j = i + 1; j < scList.length; j++) {
          total++;
          if (scList[i] === scList[j]) { same++; continue; }
          const h = bfsSceneHops(adj2, scList[i], scList[j]);
          if (h === 1) h1++;
          else if (h === 2) h2++;
          else un++;
        }
      }
    }
    if (total === 0) continue;
    const pct = (n: number) => `${n} (${((n / total) * 100).toFixed(0)}%)`;
    console.log(`| ${cat} | ${multi.length} | ${pct(same)} | ${pct(h1)} | ${pct(h2)} | ${pct(un)} |`);
  }

  // ─────────────────────────────────────────────────
  // 저장
  // ─────────────────────────────────────────────────
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `scene-network-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({
    singletons: singletons.map((sc: { id: string; shardIds: string[] }) => {
      const sh = shardById.get(sc.shardIds[0]);
      return { id: sc.id, domain: sceneDomain.get(sc.id), content: sh?.content?.slice(0, 200) };
    }),
    pairCount: pairs.length,
    cutoffAnalysis: 'see console',
  }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
