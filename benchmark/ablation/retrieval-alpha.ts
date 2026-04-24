/**
 * α retriever — DOSI 내부 retrieval 래퍼.
 *
 * 역할:
 *   1. ingest: 각 세션 → storeMemoryChunked 호출, sessionId↔shardId 매핑 유지
 *   2. retrieve: resolveContext 호출 → shard hits → session 단위 dedup top-k
 *                scenePromptInternal, sceneSummaries 함께 반환 (P1/P2 prompt 조립용)
 *
 * §E4 · Option X (α는 항상 scene 구조체 제공).
 */

import { SpatialMemoryEngine } from '../../src/engine.js';
import type {
  Retriever,
  RetrievalHit,
  RetrievalResult,
  SessionRecord,
  QAQuestion,
} from './types.js';
import type { ScenePromptInternal } from '../../src/prompt-renderer.js';

/**
 * 세션을 DOSI가 먹기 좋은 "content + query" 형태로 직렬화.
 *
 * run-benchmark.ts `ingestToGraph` 와 동일 포맷·truncation 적용:
 *   - [role] content 줄 포맷 (resolveContext 후보에 BM25 스코어링 시 동등 조건)
 *   - content 4000자 truncate (긴 세션이 shardBm25 점수를 왜곡하는 걸 방지)
 *   - userMsgs 3개 합쳐 200자 이내를 query로 (scene 생성·BM25 키)
 */
function sessionToStorable(session: SessionRecord): { content: string; query: string } {
  const fullContent = session.turns
    .map((t) => `[${t.role}] ${t.content}`)
    .join('\n');
  const content = fullContent.slice(0, 4000);
  const userMsgs = session.turns
    .filter((t) => t.role === 'user')
    .map((t) => t.content)
    .slice(0, 3);
  const query = userMsgs.join(' ').slice(0, 200) || `session ${session.date}`;
  return { content, query };
}

export async function createAlphaRetriever(
  engine: SpatialMemoryEngine,
  opts: { name?: string; handoffMode?: 'all' | 'anchor' | 'beta' | 'gamma' | 'street' } = {}
): Promise<Retriever> {
  const handoffMode = opts.handoffMode ?? 'all';
  // sessionId → 그 세션이 만들어낸 shard id 리스트
  const sessionToShards = new Map<string, string[]>();
  // shardId → sessionId (역방향)
  const shardToSession = new Map<string, string>();

  return {
    name: opts.name ?? 'alpha_dosi',

    async ingest(sessions: SessionRecord[]): Promise<void> {
      // Idempotency — 엔진에 이미 shard 가 있으면 ingest skip, session↔shard 매핑만 복원.
      //   (같은 엔진을 공유하는 variant retriever 들이 각자 ingest 를 부를 때 중복 인제스트 방지)
      const existingShards = (engine as unknown as { store: { getShards: () => Array<{ id: string; createdAt: number }> } }).store.getShards();
      if (existingShards.length > 0) {
        console.error(`  [alpha] ingest skip (엔진에 이미 ${existingShards.length}개 shard 있음, session 매핑 복원)`);
        // session 순서대로 shard 와 매칭 (첫 ingest 가 같은 순서로 했다고 가정)
        const sortedShards = [...existingShards].sort((a, b) => a.createdAt - b.createdAt);
        for (let i = 0; i < sessions.length && i < sortedShards.length; i++) {
          sessionToShards.set(sessions[i].sessionId, [sortedShards[i].id]);
          shardToSession.set(sortedShards[i].id, sessions[i].sessionId);
        }
        return;
      }
      // Bulk mode — 세션별 scheduleRebuild 억제. 600+ 세션 인제스트 중 수백 번
      // 중복 rebuild 일어나는 걸 완전히 막는다. 인제스트 후 수동으로 한 번만 rebuild.
      engine.setBulkMode(true);
      const total = sessions.length;
      console.error(`  [alpha] bulk ingest 시작 · ${total}개 세션`);
      const t0 = Date.now();
      // 진행률 로그 — 10개마다 or 10% 단위로
      const logEvery = Math.max(10, Math.floor(total / 20));
      try {
        for (let i = 0; i < total; i++) {
          const session = sessions[i];
          const { content, query } = sessionToStorable(session);
          const { shard } = await engine.storeMemoryChunked(content, query);
          const existing = sessionToShards.get(session.sessionId) ?? [];
          existing.push(shard.id);
          sessionToShards.set(session.sessionId, existing);
          shardToSession.set(shard.id, session.sessionId);
          if ((i + 1) % logEvery === 0 || i + 1 === total) {
            const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
            const rate = ((i + 1) / ((Date.now() - t0) / 1000)).toFixed(1);
            console.error(`  [alpha] 인제스트 ${i + 1}/${total} (${elapsed}s · ${rate} sess/s)`);
          }
        }
      } catch (err) {
        engine.setBulkMode(false); // 예외 발생 시 bulk mode 복구
        throw err;
      }
      // 전체 인제스트 후 배치 후처리.
      // bulk mode는 buildCrossShardEdges까지 유지 (addEdge가 O(edges) scan skip하도록).
      // 1) cross-shard 엣지 배치 구축 (인버티드 인덱스, addEdge는 bulk mode에서 O(1) append)
      console.error(`  [alpha] buildCrossShardEdges 시작`);
      const e0 = Date.now();
      const { edgesAdded } = engine.buildCrossShardEdges();
      console.error(`  [alpha] buildCrossShardEdges 완료 (${edgesAdded}개 신규 · ${((Date.now() - e0) / 1000).toFixed(1)}s)`);
      // 2) bulk mode OFF + store flush
      engine.setBulkMode(false);
      console.error(`  [alpha] flushStore 시작`);
      const f0 = Date.now();
      engine.flushStore();
      console.error(`  [alpha] flushStore 완료 (${((Date.now() - f0) / 1000).toFixed(1)}s)`);
      // 3) BM25 sync 재구축
      console.error(`  [alpha] rebuildBM25Sync 시작`);
      const b0 = Date.now();
      engine.rebuildBM25Sync();
      console.error(`  [alpha] rebuildBM25Sync 완료 (${((Date.now() - b0) / 1000).toFixed(1)}s)`);
      // 4) Embedding 인덱스 비동기 재구축
      console.error(`  [alpha] rebuildIndex (embedding) 시작`);
      const r0 = Date.now();
      await engine.rebuildIndex();
      console.error(`  [alpha] rebuildIndex 완료 (${((Date.now() - r0) / 1000).toFixed(1)}s)`);
      // 4.5) Plan D · Post-ingest replacement pass (2026-04-19)
      //      bulkMode 인제스트가 centroid+jitter 로만 배치한 것을
      //      rebuildSpatial 전에 placeBySpatialContext 로 재배치.
      //      DOSI_DOMAIN_INFERENCE!='keyword' 일 때만 실제 작업 수행.
      //      LLM 재호출 없이 인제스트 중 채워진 캐시만 사용 → 비용 0.
      const mode = process.env.DOSI_DOMAIN_INFERENCE ?? 'keyword';
      if (mode !== 'keyword') {
        console.error(`  [alpha] repositionByPlanD 시작 (mode=${mode})`);
        const rp0 = Date.now();
        const rpRes = await engine.repositionByPlanD();
        console.error(
          `  [alpha] repositionByPlanD 완료 · ${rpRes.repositioned}/${rpRes.totalNodes} 재배치 · ` +
          `noCache=${rpRes.noCache} · failed=${rpRes.failed} · ` +
          `${((Date.now() - rp0) / 1000).toFixed(1)}s`
        );
      }
      // 5) 공간 구조 재구축 (주소·street·자기장)
      console.error(`  [alpha] rebuildSpatial 시작`);
      const r1 = Date.now();
      await engine.rebuildSpatial();
      console.error(`  [alpha] rebuildSpatial 완료 (${((Date.now() - r1) / 1000).toFixed(1)}s)`);
      // 5b) 2026-04-24 · flushStore 재호출 (persist fix).
      //      rebuildSpatial 이 updateNodeAddress/updateNodeStreet 을 N 회
      //      scheduleSave('graph') debounce 로만 등록 → process timeout/종료 시
      //      debounce flush 누락 → persist 에 address/street 필드 0 저장 (10k
      //      확정). 명시 flush 로 해결.
      console.error(`  [alpha] flushStore (post-spatial) 시작`);
      const fs1 = Date.now();
      engine.flushStore();
      console.error(`  [alpha] flushStore (post-spatial) 완료 (${((Date.now() - fs1) / 1000).toFixed(1)}s)`);
      // 6) DistrictRegistry 현황 (2026-04-18 Phase I)
      const snap = engine.getDistrictRegistrySnapshot();
      console.error(
        `  [alpha] DistrictRegistry · mode=${snap.mode} · units=${snap.units} · admitted=${snap.admitted} · rejected=${snap.rejected}`
      );
    },

    async retrieve(question: QAQuestion, topK: number): Promise<RetrievalResult> {
      // 넉넉한 후보 확보 — shard → session dedup 후 topK 확정
      const resolveK = Math.max(topK * 3, 15);
      // sceneShards 는 벤치에서 off — 각 세션이 독립 scene 이라 sibling 당기기가
      // distractor 역할. 실 사용(한 대화 세션의 다중 shard) 에선 다시 on 해야 유용.
      const result = await engine.resolveContext(
        question.question,
        resolveK,
        { includeSceneShards: false, handoffMode }
      );

      // 고해상도 + 저해상도 shard 모두 session 후보로 사용.
      // resolveContext는 consolidated shard 를 lowResShards 로 내보내는데, α retriever 입장에선
      // "retrieval이 찾은 세션"이라는 관점에서 high/low 구분 없이 모두 hit 로 쳐야 함.
      const retrievedShardsOrdered = [
        ...result.relevantShards.map((s) => s.id),
        ...(result.lowResShards ?? []).map((l) => l.shard.id),
      ];

      const seenSessions = new Set<string>();
      const sessionScores = new Map<string, { score: number; shardIds: string[] }>();
      let rankCursor = 0;
      for (const shardId of retrievedShardsOrdered) {
        const sid = shardToSession.get(shardId);
        if (!sid) continue;
        rankCursor++;
        if (!sessionScores.has(sid)) {
          sessionScores.set(sid, {
            score: 1.0 / rankCursor, // MRR 스타일 — 높은 rank가 큰 score
            shardIds: [shardId],
          });
          seenSessions.add(sid);
        } else {
          const entry = sessionScores.get(sid)!;
          entry.score += 1.0 / rankCursor * 0.5;
          entry.shardIds.push(shardId);
        }
      }

      const hits: RetrievalHit[] = Array.from(sessionScores.entries())
        .sort((a, b) => b[1].score - a[1].score)
        .slice(0, topK)
        .map(([sessionId, { score, shardIds }], idx) => ({
          sessionId,
          score,
          rank: idx,
          dosiShardIds: shardIds,
        }));

      // ScenePromptInternal 추출 (G1 이후 ResolvedContext.scenePromptInternal 에 노출됨)
      const scenePromptInternal = result.scenePromptInternal as ScenePromptInternal | undefined;

      // scene summary 추출 (P1 전용)
      const sceneSummaries = scenePromptInternal?.sceneSummaries ?? [];

      return { hits, scenePromptInternal, sceneSummaries };
    },
  };
}
