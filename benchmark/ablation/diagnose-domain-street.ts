#!/usr/bin/env tsx
/**
 * Diagnose-Domain-Street — 시(domain) + 거리(street) 조합의 retrieval 가치 진단.
 *
 * 배경:
 *   A' 진단에서 두 가지 구조적 문제 드러남:
 *     ① 구(District) 가 과분할 (urban_plan 88% singleton)
 *     ② LPA street 가 1 개로 수렴 — 자기장 원자재 없음
 *   동시에 시(domain) 레벨은 "계산만 되고 retrieval 에 사용 안됨" 상태.
 *
 *   → 이번 진단은 "시 + 거리 조합" 이 실제 retrieval 에 의미 있는 좌표축이 될 수 있는가 검증.
 *
 * 지표 (4 축):
 *   D1. 시 분포 품질            — 편중(skew) 과 내부 일관성
 *   D2. 시 간 구별력            — 시 사이 keyword 겹침
 *   D3. 기대 세션 시 동거율      — multi-session/temporal 질문의 정답이 같은 시에 모였나
 *   D4. 시+거리 조합 도달성      — 기대 세션 쌍이 (같은 시, 같은 거리) / (같은 시, 다른 거리) /
 *                                 (다른 시, 거리 연결됨) / (다른 시, 미연결) 중 어디에 속하는가
 *   D5. 시 scope + street-reach simulation — domain filter → BM25 → hit@k
 *                                            vs. BM25-only
 *
 * 사용:
 *   npx tsx benchmark/ablation/diagnose-domain-street.ts --sample --topk 5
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
// Token helpers
// ─────────────────────────────────────────────────

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'were', 'have', 'has', 'not', 'you', 'your', 'but', 'from', 'can', 'will', 'would', 'could', 'should', 'some', 'any', 'all', 'what', 'when', 'where', 'how', 'why', 'user', 'assistant']);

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

// ─────────────────────────────────────────────────
// Session content digest
// ─────────────────────────────────────────────────

function sessionContent(s: SessionRecord): string {
  return s.turns.map((t) => t.content).join(' ').slice(0, 4000);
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

  const dataFile = useFull ? 'longmemeval_oracle.json'
                 : useSample ? 'longmemeval_oracle_50.json'
                 : 'longmemeval_oracle_sample.json';
  const dataPath = join(import.meta.dirname, '..', 'data', dataFile);
  const entries: LongMemEvalEntry[] = JSON.parse(readFileSync(dataPath, 'utf8'));
  const { questions, sessions } = parseLongMemEval(entries);

  console.log('═══════════════════════════════════════════════════');
  console.log('🔍 Diagnose-Domain-Street');
  console.log('═══════════════════════════════════════════════════');
  console.log(`  데이터: ${dataFile} · ${questions.length}Q / ${sessions.length}S`);

  // sessionId → 시(domain)  (inferDomain on full session content)
  const sessionDomain = new Map<string, string>();
  for (const s of sessions) {
    sessionDomain.set(s.sessionId, inferDomain(sessionContent(s)));
  }

  // ═══════════════════════════════════════════════════
  // D1. 시 분포 품질
  // ═══════════════════════════════════════════════════
  console.log('\n═══ D1. 시 분포 ═══');
  const domainCount = new Map<string, string[]>(); // domain → sessionIds
  for (const [sid, dom] of sessionDomain) {
    if (!domainCount.has(dom)) domainCount.set(dom, []);
    domainCount.get(dom)!.push(sid);
  }
  const sortedDoms = [...domainCount.entries()].sort((a, b) => b[1].length - a[1].length);
  const total = sessions.length;
  // Shannon entropy
  let H = 0;
  for (const [, sids] of sortedDoms) {
    const p = sids.length / total;
    if (p > 0) H -= p * Math.log2(p);
  }
  const maxH = Math.log2(sortedDoms.length);
  console.log(`| domain | sessions | % | within-domain Jaccard |`);
  console.log(`|---|---|---|---|`);
  const domainTokenSets = new Map<string, Set<string>[]>();
  for (const [dom, sids] of sortedDoms) {
    const tsets = sids.map((sid) => tokens(sessionContent(sessions.find((s) => s.sessionId === sid)!)));
    domainTokenSets.set(dom, tsets);
    let inner = 0, pairs = 0;
    for (let i = 0; i < tsets.length; i++) {
      for (let j = i + 1; j < tsets.length; j++) {
        inner += jaccard(tsets[i], tsets[j]);
        pairs++;
      }
    }
    const meanInner = pairs > 0 ? inner / pairs : NaN;
    console.log(`| ${dom} | ${sids.length} | ${((sids.length / total) * 100).toFixed(1)}% | ${isNaN(meanInner) ? '—' : meanInner.toFixed(3)} |`);
  }
  console.log(`  Shannon entropy H = ${H.toFixed(3)} bit (max = ${maxH.toFixed(3)}) → ${(H / maxH * 100).toFixed(1)}% balanced`);

  // ═══════════════════════════════════════════════════
  // D2. 시 간 구별력
  // ═══════════════════════════════════════════════════
  console.log('\n═══ D2. 시 간 구별력 (낮을수록 구별됨) ═══');
  console.log(`| A | B | mean Jaccard |`);
  console.log(`|---|---|---|`);
  const doms = [...domainTokenSets.keys()];
  for (let i = 0; i < doms.length; i++) {
    for (let j = i + 1; j < doms.length; j++) {
      const a = domainTokenSets.get(doms[i])!;
      const b = domainTokenSets.get(doms[j])!;
      let sum = 0, cnt = 0;
      for (const ta of a) for (const tb of b) { sum += jaccard(ta, tb); cnt++; }
      const mean = cnt > 0 ? sum / cnt : 0;
      console.log(`| ${doms[i]} | ${doms[j]} | ${mean.toFixed(3)} |`);
    }
  }

  // ═══════════════════════════════════════════════════
  // D3. 기대 세션 시 동거율 (카테고리별)
  // ═══════════════════════════════════════════════════
  console.log('\n═══ D3. 기대 세션의 시 분포 (카테고리별) ═══');
  console.log(`단위: sameDomain% = multi-expected 질문의 기대 세션들이 전부 같은 시; spanDomains = 평균 걸쳐있는 시 개수`);
  console.log(`| category | n (multi) | sameDomain% | avg span domains |`);
  console.log(`|---|---|---|---|`);
  const byCat = new Map<string, QAQuestion[]>();
  for (const q of questions) {
    if (!byCat.has(q.type)) byCat.set(q.type, []);
    byCat.get(q.type)!.push(q);
  }
  for (const [cat, qs] of [...byCat.entries()].sort()) {
    const multi = qs.filter((q) => q.expectedSessionIds.length >= 2);
    if (multi.length === 0) {
      console.log(`| ${cat} | 0 | — | — |`);
      continue;
    }
    let same = 0, spanSum = 0;
    for (const q of multi) {
      const ds = new Set<string>();
      for (const sid of q.expectedSessionIds) {
        const d = sessionDomain.get(sid);
        if (d) ds.add(d);
      }
      if (ds.size === 1) same++;
      spanSum += ds.size;
    }
    console.log(`| ${cat} | ${multi.length} | ${((same / multi.length) * 100).toFixed(1)}% | ${(spanSum / multi.length).toFixed(2)} |`);
  }

  // ═══════════════════════════════════════════════════
  // D4. 시 + 거리 조합 도달성
  // ═══════════════════════════════════════════════════
  // 이전 진단에서 street 1 개로 수렴했으므로, 여기선 실제 엔진 ingest 후 streetAdj 상태에서 측정.
  console.log('\n═══ D4. 시+거리 조합 도달성 (기대 세션 쌍 분류) ═══');
  const benchDir = join(tmpdir(), `dosi-domainstreet-${Date.now()}`);
  mkdirSync(benchDir, { recursive: true });
  writeFileSync(join(benchDir, 'graph.json'), JSON.stringify({ nodes: [], edges: [], domains: {} }));
  writeFileSync(join(benchDir, 'shards.json'), '[]');
  writeFileSync(join(benchDir, 'scenes.json'), '[]');
  const store = new JsonStore(benchDir);
  const engine = new SpatialMemoryEngine(store);
  engine.setDistrictMode('off'); // 구 영향 배제
  const retr = await createAlphaRetriever(engine);
  await retr.ingest(sessions);
  const snap = engine.getSpatialFlowSnapshot();

  // sessionId → shardId 매핑 재구성
  const allShards = engine['store'].getShards();
  const sessionToShard = new Map<string, string>();
  for (let i = 0; i < sessions.length; i++) {
    if (allShards[i]) sessionToShard.set(sessions[i].sessionId, allShards[i].id);
  }

  // BFS street hops
  function streetHops(from: string, to: string, maxHops = 3): number {
    if (from === to) return 0;
    const visited = new Set<string>([from]);
    let frontier: string[] = [from];
    for (let h = 1; h <= maxHops; h++) {
      const next: string[] = [];
      for (const st of frontier) {
        const adj = snap.streetAdj.get(st);
        if (!adj) continue;
        for (const a of adj) {
          if (visited.has(a)) continue;
          visited.add(a);
          if (a === to) return h;
          next.push(a);
        }
      }
      frontier = next;
    }
    return Infinity;
  }

  interface Bucket { sameDomSameStreet: number; sameDomOtherStreet: number; crossDomConnected: number; crossDomDisconnected: number; total: number; }
  const byCatBuckets = new Map<string, Bucket>();
  for (const q of questions) {
    if (q.expectedSessionIds.length < 2) continue;
    const bucket = byCatBuckets.get(q.type) ?? { sameDomSameStreet: 0, sameDomOtherStreet: 0, crossDomConnected: 0, crossDomDisconnected: 0, total: 0 };
    byCatBuckets.set(q.type, bucket);
    // 모든 기대 세션 쌍
    for (let i = 0; i < q.expectedSessionIds.length; i++) {
      for (let j = i + 1; j < q.expectedSessionIds.length; j++) {
        const sA = q.expectedSessionIds[i], sB = q.expectedSessionIds[j];
        const dA = sessionDomain.get(sA), dB = sessionDomain.get(sB);
        const shA = sessionToShard.get(sA), shB = sessionToShard.get(sB);
        const stA = shA ? snap.shardToStreet.get(shA) : undefined;
        const stB = shB ? snap.shardToStreet.get(shB) : undefined;
        if (!dA || !dB) continue;
        bucket.total++;
        const sameDom = dA === dB;
        if (sameDom && stA && stB && stA === stB) { bucket.sameDomSameStreet++; continue; }
        if (sameDom) { bucket.sameDomOtherStreet++; continue; }
        if (stA && stB && streetHops(stA, stB) < Infinity) { bucket.crossDomConnected++; continue; }
        bucket.crossDomDisconnected++;
      }
    }
  }
  console.log(`| category | pairs | sameDom+sameStreet | sameDom+otherStreet | crossDom connected | crossDom disconnected |`);
  console.log(`|---|---|---|---|---|---|`);
  for (const [cat, b] of [...byCatBuckets.entries()].sort()) {
    const t = b.total;
    if (t === 0) continue;
    const pct = (n: number) => `${n} (${((n / t) * 100).toFixed(0)}%)`;
    console.log(`| ${cat} | ${t} | ${pct(b.sameDomSameStreet)} | ${pct(b.sameDomOtherStreet)} | ${pct(b.crossDomConnected)} | ${pct(b.crossDomDisconnected)} |`);
  }

  // ═══════════════════════════════════════════════════
  // D5. 시 scope + BM25 simulation
  //   각 질문: query의 domain 추정 → 그 시의 shard 에서만 BM25
  // ═══════════════════════════════════════════════════
  console.log('\n═══ D5. 시 scope retrieval simulation (카테고리별 hit@k) ═══');
  const domainByShard = snap.shardToDomain;
  const shardById = new Map(allShards.map((s) => [s.id, s] as const));
  const perCat: Record<string, { n: number; bm25Hit: number; domainScopeHit: number }> = {};
  for (const q of questions) {
    // BM25 only
    const seed = await engine.searchSeedShards(q.question, topK);
    const seedSessions = new Set<string>();
    for (const h of seed) {
      // shardId → sessionId: reverse lookup via sessionToShard value
      for (const [sid, shid] of sessionToShard) {
        if (shid === h.shardId) { seedSessions.add(sid); break; }
      }
    }
    const exp = new Set(q.expectedSessionIds);
    const bm25Hit = [...seedSessions].some((s) => exp.has(s)) ? 1 : 0;

    // Domain scope: query domain 추정
    const qDom = inferDomain(q.question);
    const scopedSeed = await engine.searchSeedShards(q.question, topK * 5);
    const filtered = scopedSeed.filter((h) => domainByShard.get(h.shardId) === qDom).slice(0, topK);
    const scopedSessions = new Set<string>();
    for (const h of filtered) {
      for (const [sid, shid] of sessionToShard) {
        if (shid === h.shardId) { scopedSessions.add(sid); break; }
      }
    }
    const domainScopeHit = [...scopedSessions].some((s) => exp.has(s)) ? 1 : 0;

    if (!perCat[q.type]) perCat[q.type] = { n: 0, bm25Hit: 0, domainScopeHit: 0 };
    perCat[q.type].n++;
    perCat[q.type].bm25Hit += bm25Hit;
    perCat[q.type].domainScopeHit += domainScopeHit;
  }
  console.log(`| category | N | BM25 only hit@${topK} | domain-scope hit@${topK} | Δ |`);
  console.log(`|---|---|---|---|---|`);
  for (const [cat, v] of [...Object.entries(perCat)].sort()) {
    const bm25 = v.bm25Hit / v.n * 100;
    const ds = v.domainScopeHit / v.n * 100;
    console.log(`| ${cat} | ${v.n} | ${bm25.toFixed(1)}% | ${ds.toFixed(1)}% | ${(ds - bm25).toFixed(1)}pp |`);
  }

  // ── 저장 ──
  const outputDir = join(import.meta.dirname, '..', 'results', 'diagnose');
  mkdirSync(outputDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outJson = join(outputDir, `domain-street-${ts}.json`);
  writeFileSync(outJson, JSON.stringify({
    sessionDomain: [...sessionDomain.entries()],
    entropy: { H, maxH, balanced: H / maxH },
    byCat: Object.fromEntries(byCatBuckets),
    d5: perCat,
  }, null, 2));
  console.log(`\n💾 상세 결과: ${outJson}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
