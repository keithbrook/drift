/**
 * Retrieval 스케일 테스트 (2026-04-20).
 *
 * 목적: "무제한 세션 메모리" 상용화 주장을 검증한다.
 *   - 1k → 10k → 50k → 100k 노드 스케일에서 recall@5 유지되는지
 *   - 50k+ 에서 retrieve latency 가 p95 < 500ms 내인지
 *   - 100k 에서 peak RSS < 4GB 인지
 *
 * 데이터: benchmark/data/longmemeval_s_cleaned.json (500Q · 19k 세션)
 *   - 세션당 평균 ~9000 chars → 4000 char truncate 후 보통 2~3 chunks/session
 *   - 19k 세션 ≈ 40-60k 노드 범위 (s_cleaned 전량)
 *   - 100k 달성하려면 m_cleaned (2.6GB) 필요 — 본 테스트는 50k 까지
 *
 * PASS 기준:
 *   - recall@5 ≥ 0.70 (모든 tier)
 *   - p95 retrieve < 500ms (10k+)
 *   - peak RSS < 4GB (50k)
 *
 * 실행:
 *   export DOSI_DOMAIN_INFERENCE=keyword   # 무료·빠름 (스케일 자체 검증)
 *   npx tsx src/test-retrieval-scale.ts --scale 10k
 *   npx tsx src/test-retrieval-scale.ts --scale 50k --data benchmark/data/longmemeval_s_cleaned.json
 *
 * 재실행:
 *   같은 --persist dir 를 주면 ingest skip (alpha retriever idempotency).
 *   retrieve-only 측정 가능.
 *
 * 비용:
 *   keyword 모드: $0 (LLM 호출 없음)
 *   llm 모드 (--mode llm): 노드 1개당 ~$0.0002 (Haiku) · 50k ≈ $10
 */

import fs from 'node:fs';
import path from 'node:path';

// ── 0. CLI 파싱 ─────────────────────────────────────
interface Args {
  scale: '1k' | '3k' | '5k' | '10k' | '50k' | '100k';
  mode: 'keyword' | 'llm' | 'hybrid';
  data: string;
  persist?: string;
  topK: number;
  dryRun: boolean;
  includeSceneShards: boolean;
  handoffMode: 'all' | 'anchor' | 'beta' | 'gamma';
  allVariants: boolean;
}
function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const get = (k: string, d?: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
  };
  const scaleRaw = get('--scale', '1k')!;
  if (!['1k', '3k', '5k', '10k', '50k', '100k'].includes(scaleRaw)) {
    throw new Error(`--scale 는 1k|3k|5k|10k|50k|100k 중 하나여야 함. 받음: ${scaleRaw}`);
  }
  const modeRaw = get('--mode', process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword')!;
  if (!['keyword', 'llm', 'hybrid'].includes(modeRaw)) {
    throw new Error(`--mode 는 keyword|llm|hybrid 중 하나여야 함. 받음: ${modeRaw}`);
  }
  const handoffRaw = get('--handoff', 'all')!;
  if (!['all', 'anchor', 'beta', 'gamma', 'street'].includes(handoffRaw)) {
    throw new Error(`--handoff 는 all|anchor|beta|gamma|street 중 하나. 받음: ${handoffRaw}`);
  }
  return {
    scale: scaleRaw as Args['scale'],
    mode: modeRaw as Args['mode'],
    data: get('--data', 'benchmark/data/longmemeval_s_cleaned.json')!,
    persist: get('--persist'),
    topK: parseInt(get('--topk', '10')!, 10),
    dryRun: argv.includes('--dry'),
    includeSceneShards: argv.includes('--scene-shards'),
    handoffMode: handoffRaw as Args['handoffMode'],
    allVariants: argv.includes('--all-variants'),
  };
}

// ── Phase 0 variants — 단일 init + 5 configs ─────────
//   2026-04-24 Phase 1 (Fix 4) — 'street' 추가.
//   handoffMode='street' 는 engine.ts line 2194 에 구현된 street scope filter.
//   materializeScenes (halo clip 포함) + scenesByStreet 사용. 이전까지 scale bench
//   variant 에 포함 안 됐던 경로.
const VARIANTS: Array<{ label: string; includeSceneShards: boolean; handoffMode: 'all' | 'anchor' | 'beta' | 'gamma' | 'street' }> = [
  { label: 'baseline',      includeSceneShards: false, handoffMode: 'all' },
  { label: 'sceneOn',       includeSceneShards: true,  handoffMode: 'all' },
  { label: 'sceneOn+anchor',includeSceneShards: true,  handoffMode: 'anchor' },
  { label: 'anchor',        includeSceneShards: false, handoffMode: 'anchor' },
  { label: 'street',        includeSceneShards: true,  handoffMode: 'street' },
];

// ── 1. 스케일 → 세션 수 매핑 ─────────────────────────
//   실측 (2026-04-19, longmemeval s_cleaned): 350 세션 → 5463 노드
//   → chunks/session ≈ 15.6. 이 비율 기준으로 노드 수 역산.
const SCALE_TO_SESSIONS: Record<Args['scale'], number> = {
  '1k': 65,       // ~1000 nodes
  '3k': 195,      // ~3k nodes  (3x 1k)
  '5k': 325,      // ~5k nodes  (5x 1k)
  '10k': 640,     // ~10k nodes
  '50k': 3200,    // ~50k nodes
  '100k': 6400,   // ~100k nodes (s_cleaned 19k 세션 중 1/3)
};

// ── 2. LongMemEval 로더 ──────────────────────────────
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
  questionDate?: string;
  expectedSessionIds: string[];
}
interface LMELoad {
  sessions: LMESession[];
  questions: LMEQuestion[];
}

function loadLongMemEval(dataPath: string, targetSessionCount: number): LMELoad {
  const abs = path.isAbsolute(dataPath) ? dataPath : path.resolve(process.cwd(), dataPath);
  if (!fs.existsSync(abs)) throw new Error(`데이터 파일 없음: ${abs}`);
  const t0 = Date.now();
  console.error(`  [data] 로드: ${abs} (${(fs.statSync(abs).size / 1e6).toFixed(0)}MB)`);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8')) as Array<{
    question_id: string;
    question_type: string;
    question: string;
    answer: string;
    question_date?: string;
    haystack_dates: string[];
    haystack_session_ids: string[];
    haystack_sessions: Array<Array<{ role: string; content: string }>>;
    answer_session_ids: string[];
  }>;
  console.error(`  [data] parse ${((Date.now() - t0) / 1000).toFixed(1)}s · entries=${raw.length}`);

  // 세션 수집 전략 — recall@k 평가에선 "답 세션은 항상 corpus 안에 있다"가 전제.
  //   1단계 (priority): 각 entry 의 answer_session_ids 를 먼저 시드. 해당 세션의
  //                     turns 는 같은 entry 의 haystack_sessions 에서 찾는다.
  //   2단계 (noise):   남은 자리를 haystack 세션들로 채워 스케일 확보.
  //   이렇게 하면 작은 스케일에서도 Q 커버리지가 유지되고, 큰 스케일에선
  //   노이즈 비율이 늘어나 "얼마나 큰 haystack 에서 답을 찾나"가 측정된다.
  const sessionMap = new Map<string, LMESession>();
  // 1단계 — answer 세션 시드
  outer1:
  for (const entry of raw) {
    // entry 안에서 sid → turns 인덱스 빠른 조회용
    const idToIdx = new Map<string, number>();
    for (let i = 0; i < entry.haystack_session_ids.length; i++) {
      idToIdx.set(entry.haystack_session_ids[i], i);
    }
    for (const ansId of entry.answer_session_ids ?? []) {
      if (sessionMap.has(ansId)) continue;
      const idx = idToIdx.get(ansId);
      if (idx === undefined) continue; // haystack 에 없으면 skip (데이터 이상)
      sessionMap.set(ansId, {
        sessionId: ansId,
        date: entry.haystack_dates[idx] ?? '',
        turns: entry.haystack_sessions[idx] ?? [],
      });
      if (sessionMap.size >= targetSessionCount) break outer1;
    }
  }
  const answerSeedCount = sessionMap.size;
  // 2단계 — 남은 자리 haystack 노이즈로 채우기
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
  console.error(
    `  [data] 세션 시드: answer=${answerSeedCount}, noise=${sessions.length - answerSeedCount}`
  );
  const sessionIdSet = new Set(sessions.map((s) => s.sessionId));
  console.error(`  [data] 세션 ${sessions.length}개 선택 (target=${targetSessionCount})`);

  // question filter — answer_session_id 중 최소 1개가 subset 에 있으면 유지
  //   "최소 하나 검색되면 PASS" 방식으로 recall@k 측정하는 게 일반적.
  //   ALL-in 조건은 너무 빡빡해서 1k/10k 에서 Q 수가 극소가 됨.
  const questions: LMEQuestion[] = [];
  for (const entry of raw) {
    const expected = (entry.answer_session_ids ?? []).filter((sid) => sessionIdSet.has(sid));
    if (expected.length === 0) continue;
    questions.push({
      id: entry.question_id,
      type: entry.question_type,
      question: entry.question,
      answer: entry.answer,
      questionDate: entry.question_date,
      expectedSessionIds: expected,
    });
  }
  console.error(
    `  [data] 질문 ${questions.length}개 유지 (answer session 중 최소 1개가 subset 에 있는 Q)`
  );
  return { sessions, questions };
}

// ── 3. 메모리 추적 유틸 ─────────────────────────────
function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(0)}MB`;
}
function rss(): number {
  return process.memoryUsage().rss;
}

// ── 4. 통계 유틸 ────────────────────────────────────
function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(Math.floor(sorted.length * q), sorted.length - 1);
  return sorted[i];
}

// ── 5. 메인 ─────────────────────────────────────────
async function main() {
  const args = parseArgs();
  const targetSessions = SCALE_TO_SESSIONS[args.scale];

  console.log('═══ Retrieval Scale Test ═══');
  console.log(`  scale       = ${args.scale} (target ${targetSessions} sessions)`);
  console.log(`  mode        = ${args.mode}`);
  console.log(`  data        = ${args.data}`);
  console.log(`  topK        = ${args.topK}`);
  console.log(`  sceneShards = ${args.includeSceneShards}`);
  console.log(`  handoffMode = ${args.handoffMode}`);
  console.log(`  dry         = ${args.dryRun}`);

  // mode 주입 — createAlphaRetriever 는 process.env.DOSI_DOMAIN_INFERENCE 읽음
  process.env.DOSI_DOMAIN_INFERENCE = args.mode;

  // API key 검증 (llm 모드만)
  if (args.mode !== 'keyword') {
    const keyLen = process.env.ANTHROPIC_API_KEY?.length ?? 0;
    if (keyLen < 50) {
      console.error(`\n❌ FAIL: --mode ${args.mode} 는 ANTHROPIC_API_KEY 필요. 현재 length=${keyLen}`);
      process.exit(1);
    }
    console.log(`  API key     = ${process.env.ANTHROPIC_API_KEY!.slice(0, 12)}... (${keyLen})`);
  }

  // Data dir — persist 있으면 재사용, 없으면 tmp
  const dataDir = args.persist
    ? path.resolve(args.persist)
    : `/tmp/dosi-scale-${args.scale}-${args.mode}-${Date.now()}-${process.pid}`;
  process.env.DOSI_DATA_DIR = dataDir;
  console.log(`  DOSI_DATA_DIR = ${dataDir}`);

  // ── 데이터 로드 ──
  console.log(`\n═══ PHASE 1 · Load ═══`);
  const { sessions, questions } = loadLongMemEval(args.data, targetSessions);
  if (sessions.length === 0 || questions.length === 0) {
    console.error(`❌ FAIL: sessions=${sessions.length}, questions=${questions.length}`);
    process.exit(1);
  }
  const rssAfterLoad = rss();
  console.log(`  sessions=${sessions.length} · questions=${questions.length} · RSS=${mb(rssAfterLoad)}`);

  if (args.dryRun) {
    console.log('\n  [dry] 데이터 로드까지만. 종료.');
    return;
  }

  // ── 엔진 초기화 ──
  console.log(`\n═══ PHASE 2 · Engine init ═══`);
  const { JsonStore } = await import('./storage.js');
  const { SpatialMemoryEngine } = await import('./engine.js');

  const store = new JsonStore(dataDir);
  const engine = new SpatialMemoryEngine(store);
  await engine.rebuildIndex();

  // Session → (content, query) 변환 (benchmark/run-benchmark.ts 포맷과 동일)
  function sessionToStorable(s: LMESession): { content: string; query: string } {
    const full = s.turns.map((t) => `[${t.role}] ${t.content}`).join('\n');
    const content = full.slice(0, 4000);
    const userMsgs = s.turns.filter((t) => t.role === 'user').map((t) => t.content).slice(0, 3);
    const query = userMsgs.join(' ').slice(0, 200) || `session ${s.date}`;
    return { content, query };
  }

  // session → shard 역매핑 (retrieve 후 hit 를 session id 로 환산)
  const sessionToShards = new Map<string, string[]>();
  const shardToSession = new Map<string, string>();

  // ── Ingest — createAlphaRetriever 의 bulk path 인라인 ──
  console.log(`\n═══ PHASE 3 · Ingest (${sessions.length} sessions) ═══`);
  const ingT0 = Date.now();
  const rssBeforeIng = rss();

  const existingShards = store.getShards();
  if (existingShards.length > 0 && args.persist) {
    console.log(`  [ingest] skip · 기존 ${existingShards.length} shards 재사용 (persist)`);
    // session ↔ shard 매핑 복원 — 첫 ingest 와 같은 순서로 매칭
    const sorted = [...existingShards].sort((a, b) => a.createdAt - b.createdAt);
    for (let i = 0; i < sessions.length && i < sorted.length; i++) {
      sessionToShards.set(sessions[i].sessionId, [sorted[i].id]);
      shardToSession.set(sorted[i].id, sessions[i].sessionId);
    }
  } else {
    engine.setBulkMode(true);
    const logEvery = Math.max(10, Math.floor(sessions.length / 20));
    try {
      for (let i = 0; i < sessions.length; i++) {
        const s = sessions[i];
        const { content, query } = sessionToStorable(s);
        const { shard } = await engine.storeMemoryChunked(content, query);
        const arr = sessionToShards.get(s.sessionId) ?? [];
        arr.push(shard.id);
        sessionToShards.set(s.sessionId, arr);
        shardToSession.set(shard.id, s.sessionId);
        if ((i + 1) % logEvery === 0 || i + 1 === sessions.length) {
          const el = ((Date.now() - ingT0) / 1000).toFixed(1);
          const rate = ((i + 1) / ((Date.now() - ingT0) / 1000)).toFixed(1);
          console.error(`    [ingest] ${i + 1}/${sessions.length} (${el}s · ${rate} sess/s)`);
        }
      }
    } catch (err) {
      engine.setBulkMode(false);
      throw err;
    }
    // Post-ingest pipeline (retrieval-alpha.ts 순서와 동일)
    console.error(`  [ingest] buildCrossShardEdges…`);
    const { edgesAdded } = engine.buildCrossShardEdges();
    console.error(`  [ingest] edgesAdded=${edgesAdded}`);
    engine.setBulkMode(false);
    console.error(`  [ingest] flushStore…`);
    engine.flushStore();
    console.error(`  [ingest] rebuildBM25Sync…`);
    engine.rebuildBM25Sync();
    console.error(`  [ingest] rebuildIndex (embedding)…`);
    await engine.rebuildIndex();
    if (args.mode !== 'keyword') {
      console.error(`  [ingest] repositionByPlanD (mode=${args.mode})…`);
      const rp = await engine.repositionByPlanD();
      console.error(`  [ingest] reposition ${rp.repositioned}/${rp.totalNodes} · noCache=${rp.noCache} · failed=${rp.failed}`);
    }
    console.error(`  [ingest] rebuildSpatial…`);
    await engine.rebuildSpatial();
    // 2026-04-24 · rebuildSpatial 이후 flushStore 재호출 — updateNodeAddress/
    //   updateNodeStreet 이 scheduleSave('graph') debounce 로만 등록되어 process
    //   종료 시 debounce flush 누락 → persist 에 address/street 0 저장 버그 수정.
    console.error(`  [ingest] flushStore (post-spatial)…`);
    engine.flushStore();
  }

  const ingMs = Date.now() - ingT0;
  const rssAfterIng = rss();
  const nodesIngested = store.getNodes().length;
  const shardsIngested = store.getShards().length;
  const ingRate = (sessions.length / (ingMs / 1000)).toFixed(1);
  console.log(
    `  ✅ ingest · ${nodesIngested} nodes · ${shardsIngested} shards · ${(ingMs / 1000).toFixed(0)}s · ${ingRate} sess/s`
  );
  console.log(`     RSS: ${mb(rssBeforeIng)} → ${mb(rssAfterIng)}`);

  // 2026-04-25 · embedding 모드 검증 — DomainRegistry 분포 출력 (다른 모드는 빈 snapshot).
  const domSnap = engine.getDomainRegistrySnapshot();
  if (domSnap.length > 0) {
    domSnap.sort((a, b) => b.memberCount - a.memberCount);
    const totalMembers = domSnap.reduce((s, d) => s + d.memberCount, 0);
    const top1 = domSnap[0];
    const top1Share = (100 * top1.memberCount / totalMembers).toFixed(1);
    const tiny = domSnap.filter((d) => d.memberCount <= 2).length;
    console.log(`     Domain Registry: ${domSnap.length} domains · ${totalMembers} members`);
    console.log(`       largest: ${top1.id}/${top1.name.slice(0, 30)} → ${top1.memberCount} (${top1Share}%)`);
    console.log(`       tiny (≤2 members): ${tiny}`);
  }

  // 2026-04-25 · §4.0c structural — entity/slot district 검증.
  const distSnap = engine.getDistrictRegistrySnapshot();
  if (distSnap.units > 0 && (distSnap.mode === 'entity' || distSnap.mode === 'slot')) {
    console.log(`     District Registry: mode=${distSnap.mode} · ${distSnap.units} units · ${distSnap.admitted} shards admitted`);
    if (distSnap.avgMembershipsPerShard !== undefined) {
      console.log(`       avg memberships/shard: ${distSnap.avgMembershipsPerShard.toFixed(2)}`);
    }
    if (distSnap.crossDomainEntityRatio !== undefined) {
      console.log(`       cross-domain entity ratio: ${(distSnap.crossDomainEntityRatio * 100).toFixed(1)}%  (entity 가 ≥2 domain 에 등장)`);
    }
    if (distSnap.slotDistribution) {
      const dist = distSnap.slotDistribution;
      const total = Object.values(dist).reduce((s, v) => s + v, 0);
      const pct = (k: string) => (total ? (100 * (dist[k] ?? 0) / total).toFixed(1) : '0.0');
      console.log(`       slot dist: place=${pct('place')}% · time=${pct('time')}% · activity=${pct('activity')}% · object=${pct('object')}% · person=${pct('person')}%`);
    }
  }

  // ── Retrieve (variant 루프) ──
  const variants = args.allVariants
    ? VARIANTS
    : [{ label: 'single', includeSceneShards: args.includeSceneShards, handoffMode: args.handoffMode }];
  const variantSummaries: Array<Record<string, unknown>> = [];

  for (const variant of variants) {
    console.log(`\n═══ PHASE 4 · Retrieve (${questions.length} queries · topK=${args.topK} · variant=${variant.label} scene=${variant.includeSceneShards} handoff=${variant.handoffMode}) ═══`);
    let hit1 = 0, hit5 = 0, hit10 = 0, hitTopK = 0;
    let mrrSum = 0;
    const latencies: number[] = [];
    const misses: Array<{ qid: string; q: string; expected: string[]; got: string[] }> = [];
    const retT0 = Date.now();
    const resolveK = Math.max(args.topK * 3, 15);

    // 2026-04-24 실험 4 · per-query dump (type 별 분석용).
    //   env DOSI_PER_QUERY_DUMP=<path> 이면 JSONL 로 append.
    //   line: {qid, type, variant, hit1, hit5, hit10, expected[], got[]}
    const perQueryDumpPath = process.env.DOSI_PER_QUERY_DUMP;
    const perQueryDumpLines: string[] = [];

  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi];
    const rt0 = performance.now();
    // P0 (2026-04-20) · searchShards 로 교체.
    //   기존: resolveContext → token budget (default 4000) 이 ~13 shard 로 자름
    //   변경: searchShards → budget 우회, 순수 ranking 반환
    const result = await engine.searchShards(q.question, resolveK, {
      includeSceneShards: variant.includeSceneShards,
      handoffMode: variant.handoffMode,
    });
    const rtMs = performance.now() - rt0;
    latencies.push(rtMs);

    // shard → session dedup
    const orderedShards = result.shards.map((s) => s.id);
    const seen = new Set<string>();
    const retrievedSessionIds: string[] = [];
    for (const sid of orderedShards) {
      const ses = shardToSession.get(sid);
      if (!ses || seen.has(ses)) continue;
      seen.add(ses);
      retrievedSessionIds.push(ses);
      if (retrievedSessionIds.length >= args.topK) break;
    }

    const expectedSet = new Set(q.expectedSessionIds);
    // 첫 매칭 hit 의 rank (1-indexed)
    let firstHitRank = -1;
    for (let k = 0; k < retrievedSessionIds.length; k++) {
      if (expectedSet.has(retrievedSessionIds[k])) { firstHitRank = k + 1; break; }
    }
    if (firstHitRank > 0) {
      mrrSum += 1 / firstHitRank;
      if (firstHitRank <= 1) hit1++;
      if (firstHitRank <= 5) hit5++;
      if (firstHitRank <= 10) hit10++;
      if (firstHitRank <= args.topK) hitTopK++;
    } else {
      if (misses.length < 8) {
        misses.push({
          qid: q.id,
          q: q.question.slice(0, 60),
          expected: q.expectedSessionIds,
          got: retrievedSessionIds.slice(0, 5),
        });
      }
    }
    if (perQueryDumpPath) {
      perQueryDumpLines.push(JSON.stringify({
        qid: q.id,
        type: q.type,
        variant: variant.label,
        rank: firstHitRank,
        hit1: firstHitRank === 1,
        hit5: firstHitRank > 0 && firstHitRank <= 5,
        hit10: firstHitRank > 0 && firstHitRank <= 10,
      }));
    }
    // 원본 if-else 종결용 blank block — if 블록이 닫혀있으므로 추가 블록 불필요.
    if (false) {
      /* placeholder */
    }
    if ((qi + 1) % Math.max(1, Math.floor(questions.length / 20)) === 0) {
      process.stdout.write(
        `    [${qi + 1}/${questions.length}] recall@5=${(hit5 / (qi + 1) * 100).toFixed(0)}% · p50=${quantile([...latencies].sort((a, b) => a - b), 0.5).toFixed(0)}ms\r`
      );
    }
  }
  const retMs = Date.now() - retT0;
  // 2026-04-24 실험 4 · per-query dump append (JSONL).
  if (perQueryDumpPath && perQueryDumpLines.length > 0) {
    fs.appendFileSync(perQueryDumpPath, perQueryDumpLines.join('\n') + '\n');
  }
  console.log(''); // 줄바꿈
  const rssAfterRet = rss();
  const lsorted = [...latencies].sort((a, b) => a - b);
  const recall1 = hit1 / questions.length;
  const recall5 = hit5 / questions.length;
  const recall10 = hit10 / questions.length;
  const recallTopK = hitTopK / questions.length;
  const mrr = mrrSum / questions.length;
  const p50 = quantile(lsorted, 0.5);
  const p95 = quantile(lsorted, 0.95);
  const p99 = quantile(lsorted, 0.99);

  console.log(`  ✅ retrieve · ${questions.length} queries · ${(retMs / 1000).toFixed(0)}s`);
  console.log(`     recall@1=${(recall1 * 100).toFixed(1)}% · recall@5=${(recall5 * 100).toFixed(1)}% · recall@10=${(recall10 * 100).toFixed(1)}% · recall@${args.topK}=${(recallTopK * 100).toFixed(1)}% · MRR=${mrr.toFixed(3)}`);
  console.log(`     latency: p50=${p50.toFixed(0)}ms · p95=${p95.toFixed(0)}ms · p99=${p99.toFixed(0)}ms`);
  console.log(`     RSS: ${mb(rssAfterIng)} → ${mb(rssAfterRet)} (peak during retrieve)`);

  // ── Misses 샘플 ──
  if (misses.length > 0) {
    console.log(`\n  [miss 샘플] recall@${args.topK} 실패 Q ${misses.length}개 (첫 8):`);
    for (const m of misses) {
      console.log(`    · ${m.qid} "${m.q}"`);
      console.log(`       expected: ${m.expected.join(',')}`);
      console.log(`       got top5: ${m.got.join(',')}`);
    }
  }

  // ── PASS/FAIL ──
  const RECALL_MIN = 0.70;
  const P95_MAX_MS = args.scale === '1k' ? 1000 : 500;
  const RSS_MAX = args.scale === '100k' ? 4096 : args.scale === '50k' ? 3072 : 2048;
  const rssMB = rssAfterRet / 1024 / 1024;

  const checks = [
    { name: `recall@5 ≥ ${(RECALL_MIN * 100).toFixed(0)}%`, pass: recall5 >= RECALL_MIN, note: `${(recall5 * 100).toFixed(1)}%` },
    { name: `p95 retrieve < ${P95_MAX_MS}ms`,                pass: p95 < P95_MAX_MS,       note: `${p95.toFixed(0)}ms` },
    { name: `peak RSS < ${RSS_MAX}MB`,                        pass: rssMB < RSS_MAX,        note: `${rssMB.toFixed(0)}MB` },
    { name: 'ingest 완료',                                    pass: nodesIngested > 0,      note: `${nodesIngested} nodes` },
  ];

  console.log(`\n╔════════════════════════════════════════════════════════════╗`);
  console.log(`║  Scale=${args.scale.padEnd(4)} · Mode=${args.mode.padEnd(7)} · Nodes=${String(nodesIngested).padEnd(6)}      ║`);
  console.log(`╠════════════════════════════════════════════════════════════╣`);
  for (const c of checks) {
    const sym = c.pass ? '✅' : '❌';
    console.log(`║  ${sym}  ${c.name.padEnd(28)} ${c.note}`);
  }
  console.log(`╚════════════════════════════════════════════════════════════╝`);

  // ── 결과 JSON 저장 ──
  const resultsDir = path.resolve('benchmark/results/scale');
  fs.mkdirSync(resultsDir, { recursive: true });
  const outPath = path.join(
    resultsDir,
    `scale-${args.scale}-${args.mode}-${variant.label}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  );
  const summary = {
    scale: args.scale,
    mode: args.mode,
    variantLabel: variant.label,
    dataPath: args.data,
    targetSessions,
    actualSessions: sessions.length,
    actualQuestions: questions.length,
    nodesIngested,
    shardsIngested,
    ingestMs: ingMs,
    ingestRateSessPerSec: Number(ingRate),
    retrieveMs: retMs,
    recall1, recall5, recall10, recallTopK, topK: args.topK, mrr,
    includeSceneShards: variant.includeSceneShards,
    handoffMode: variant.handoffMode,
    p50, p95, p99,
    rssAfterLoadMB: rssAfterLoad / 1024 / 1024,
    rssAfterIngMB: rssAfterIng / 1024 / 1024,
    rssAfterRetMB: rssMB,
    checks,
    missesSample: misses,
  };
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(`\n  결과: ${outPath}`);
  variantSummaries.push(summary);
  } // end of variant loop

  // ── variant 비교 표 (여러 개 돌렸을 때) ──
  if (variantSummaries.length > 1) {
    console.log(`\n╔════════════════════════════════════════════════════════════╗`);
    console.log(`║  Phase 0 · Variant 비교                                    ║`);
    console.log(`╠════════════════════════════════════════════════════════════╣`);
    console.log(`║ variant         | r@5   r@10  r@${String(args.topK).padEnd(2)} p50   p95      ║`);
    for (const s of variantSummaries) {
      const label = String(s.variantLabel).padEnd(15);
      const r5 = `${((s.recall5 as number) * 100).toFixed(1)}%`.padEnd(5);
      const r10 = `${((s.recall10 as number) * 100).toFixed(1)}%`.padEnd(5);
      const rTk = `${((s.recallTopK as number) * 100).toFixed(1)}%`.padEnd(5);
      const p50 = `${(s.p50 as number).toFixed(0)}ms`.padEnd(5);
      const p95 = `${(s.p95 as number).toFixed(0)}ms`.padEnd(5);
      console.log(`║ ${label} | ${r5} ${r10} ${rTk} ${p50} ${p95}  ║`);
    }
    console.log(`╚════════════════════════════════════════════════════════════╝`);
  }

  const lastChecks = (variantSummaries[variantSummaries.length - 1]?.checks ?? []) as Array<{ pass: boolean }>;
  const allPass = lastChecks.every((c) => c.pass);
  if (!allPass) {
    console.error(`\n❌ 일부 check 실패.`);
    process.exit(1);
  }
  console.log(`\n✅ ALL PASS — ${args.scale} scale 에서 retrieval 정상.`);
}

main().catch((e) => {
  console.error('\n❌ ERROR:', e);
  process.exit(1);
});
