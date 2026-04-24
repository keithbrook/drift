# Path β — DOMO lite 세션 프롬프트

> 이 문서는 **다른 세션**에서 Path β (DOMO lite 방향) 를 시작할 때 복붙할
> 프롬프트. 본 세션 (2026-04-24 Track 1) 은 Path α 를 먼저 시도 중이고, β 는
> 병렬 트랙으로 분리.
>
> 시작 전 필수 읽기 목록:
> 1. 이 문서 전체
> 2. `docs/SESSION-2026-04-24-track1.md` — α track 1 결과 (recall curve · halo clip)
> 3. `CROSS-SESSION-NOTE.md` — DOSI ↔ MOIM 경계 · 측정 계층 정의
> 4. `ARCHITECTURE.md` §0 · §1 — DOMO 스택에서 DOSI 위치
> 5. `MOIM-TO-DOSI-HANDOFF.md` §12 · §13 — MOIM v0.1.7 의 `sceneMembers[]` 요구

---

## 복붙용 프롬프트 (↓ 여기부터)

```
역할: 우리 회사 AI 기술 연구 고문 겸 개발자. SaaS 제품 출시를 위한 연구.

맥락:
  DOMO = MOIM (활성 추론·인용) + DOSI (공간 기억) 통합 엔진.
  MUNGI (사용자 서비스) 용으로 개발 중이지만, 단기 전략은 INSITE 라는 더 단순한
  서비스에 "DOMO lite" 로 시범 적용.
  DOMO lite = MOIM 중심 + 단순화된 DOSI.

  2026-04-24 Track 1 (Path α · 본 저장소 다른 세션) 에서 확인된 사실:
  - DOSI 의 3-layer 공간 구조 중 Layer B (edge extension) · Layer C (spatial
    propagation) 가 dead. variant divergence = 0 에서 확인.
  - 스케일 1k → 10k 에서 baseline r@5 80% → 66% 로 붕괴. DOSI 변형들이
    baseline (BM25) 보다 recall 열세.
  - halo Top-K clip (A1 · commit 86a9a60) 은 citation bloat 축소에만 기여.
    retrieval 지표에는 영향 거의 없음.
  - 즉 DOSI 의 "spatial structure 가 scale-robust retrieval" 주장이 현재
    실증 실패 상태.

목표 (이 세션):
  DOMO lite 를 위한 "simplified DOSI" 스코프 확정 + 실행 플랜. 구체적으로:
  1. 현재 DOSI 코드에서 (a) 실증 기여 확인된 부분 (b) 기여 없이 비용만 있는
     부분 (c) 미검증 부분 으로 분류.
  2. (b) 는 제거/legacy 플래그, (a) 는 유지, (c) 는 DOMO lite 후에 재평가.
  3. MOIM 통합 계약 (ResolvedContext.sceneMembers[] 필드 추가 등) 반영.
  4. DOMO lite 출시용 bench 타겟 설정. LongMemEval --sample/--medium
     두 scale 에서 충분한 성능 (Bin ≥ 48% · Missing ≤ 30% · latency p95 < 500ms).
  5. 2 주 안에 DOMO lite α 릴리즈 가능한 작업 목록 출력.

제약:
  - 이 저장소 (mcp-server) 는 DOSI 만. MOIM 쪽 수정은 다른 저장소.
  - 2026-04-24 Track 1 commit (86a9a60) 이후가 시작점. main 에 10 unpushed.
  - frozen 설정 (scenePropagation=off, districtMode=off, handoffMode=gamma,
    buildSceneNetwork cutoff 0.10) 은 변수 관리용. β 에선 unfreeze 가능하지만
    unfreeze 시 합리적 근거 + 측정 동반.
  - QA ablation 비용: 60Q × $1.32 / --medium 205Q × ~$4.5. 측정 계획 시 비용 명시.

성공 기준:
  A. Simplified DOSI 스코프 문서 (docs/DOMO-LITE-DOSI-SCOPE.md).
     keep / drop / deprecated 각 모듈 명시 + 이유 + 증거 참조.
  B. 구현 작업 리스트 (우선순위) + 예상 LOC · 예상 시간.
  C. LongMemEval bench 결과: simplified DOSI 가 현재 full DOSI 보다
     나쁘지 않음 (−2pp 안) + latency 50% 이상 개선.
  D. MOIM v0.1.7 `sceneMembers[]` 필드 구현 완료.

순서 제안:
  Step 1 (진단, 반나절) · 각 DOSI 모듈의 기여도 측정.
    - retrieval-alpha.ts 의 rerank 단계별 kill switch → recall Δ 측정.
    - materializeScenes · scene retrieval · spatial hints · district · street
      · anchor handoff 를 각각 off 로 돌려서 bench.
    - 기여 미미한 모듈 후보 목록.
  Step 2 (scope 문서, 2-3시간) · DOMO-LITE-DOSI-SCOPE.md 초안 + 리뷰.
  Step 3 (구현, 1-2일) · deprecated 코드 플래그 처리 (delete 아님, 일단 feature
    flag + 기본 off). sceneMembers[] 필드 추가.
  Step 4 (bench, 반나절) · LongMemEval --sample + --medium 에서 simplified DOSI
    vs full DOSI.
  Step 5 (MOIM 통합 검증) · MOIM 측 테스트 harness 로 DOMO lite 조립 smoke test.

주의:
  - CROSS-SESSION-NOTE §A 경고 존중: QA 지표 (Bin/Halluc/Missing) 는 LLM
    노이즈 섞임. 변경 증거로는 DOSI-pure 지표 (hit@k · MRR · Recall) 먼저.
    QA 는 confirmatory 용도.
  - Layer B/C 죽은 상태의 현재 DOSI 코드를 "spatial 가 net-negative 니까
    다 빼자" 로 성급하게 결론짓지 말 것. Layer B/C 가 살면 다를 가능성 있음
    (Path α 본 세션에서 E 진단이 병행 중). β 세션에선 이걸 "현재 데이터로는
    기여 없다" 정도로 기술하고 코드는 feature flag 로 보존.
  - 성능 향상 여지를 다방면으로 간구. 단일 해결책 하나에 몰빵 금지. 병렬 실험
    제안 장려.
  - 연속 작업 전에 예시 주고 확인. 데이터 수집 전에 실험 설계 공유.

확인용 쿼리:
  시작 전 `git log --oneline -5` 로 head 확인 · "86a9a60 feat(dosi): A1 halo
  Top-K clip" 이 HEAD 바로 아래에 있으면 Track 1 맥락 준비됨.
```

---

## 참고 자료 (이 세션에서 찾아 읽은 것)

### 현재 코드 구조 (DOSI 핵심)

- `src/engine.ts` · `SpatialMemoryEngine` 메인. resolveContext (retrieval) · storeMemoryChunked (ingest) · materializeScenes (street → scene 변환) · buildCrossShardEdges.
- `src/placement.ts` · rebuildSpatial · placeBySpatialContext.
- `src/storage.ts` · JsonStore persist layer.
- `src/prompt-renderer.ts` · V1 (flat) / V3 (scene-grouped) prompt layout.
- `src/test-retrieval-scale.ts` · scale bench (1k/3k/5k/10k/50k/100k).
- `benchmark/ablation/run-qa-ablation.ts` · QA bench (--sample 60Q / --medium 205Q / --full 500Q).
- `benchmark/ablation/retrieval-alpha.ts` · alpha retriever (BM25 + scene + anchor).

### Simplified DOSI 시작점 제안

**Keep (증거 있음)**:
- BM25 index + shard retrieval (`searchShardsOnly`, `resolveContext` 의 α path).
- Scene 그룹핑 prompt layout V3 (`DOSI_PROMPT_LAYOUT=scene-grouped`) — QA Bin +8.4pp 기여 확인 (#41).
- Scene citation rendering (halo clip 포함, k=10 default · 86a9a60).
- Chunking (shard 분할) · keyword domain inference · BM25Sync.
- Query rewriter heuristic (3 variants).

**Drop / Deprecated flag**:
- Edge extension (Layer B) — 2026-04-21 진단: avg extended=0. 기여 없음.
- Spatial propagation (Layer C) — districtMode 이미 off default. QA ablation 에서 variant divergence=0.
- anchor handoff mode — test-retrieval-scale 전 scale 에서 anchor < all (r@5 −1.5 ~ −5.2pp). handoffMode='all' 유지.
- Street materialization 의 halo (기여도 미검증 → feature flag + default off 추천). core 그룹만 scene 으로 사용.

**Uncertain (진단 필요)**:
- buildCrossShardEdges (cross-shard 의미 연결) — 현재 모든 variant 에서 동일 결과 산출. 실제 기여 측정 안 됨.
- District / street 계층 구조 — off default 이지만 코드는 빌드됨. maintenance cost.
- Rerank 축 (coherence · city · ancestry · recency · scene) — 개별 기여도 미측정.

### MOIM v0.1.8-α 계약 (sceneMembers[]) — 2026-04-24 DOMO lite α 확정

초안의 per-scene aggregate 방향 + v0.1.7 §13 의 per-shard 메타 를 병합한
option a 로 **MOIM review 권고 · DOMO lite 통합 세션에서 확정**. 상세 계약은
`mcp-server/MOIM-TO-DOSI-HANDOFF.md` §14 가 source of truth. §13 (flat) 은
v0.1.7 의 역사 기록으로 유지.

```typescript
// v0.1.8-α · option a · per-scene aggregate with nested per-shard members
interface SceneMember {
  sceneId: string;
  sceneLabel: string;                   // 자연어 · R-I9/10 1차 방어선
  members: Array<{
    id: string;
    label: string;
    spatialLabel?: string;
    score: number;                       // 0~1 · scene-local rerank
    alreadyCited: boolean;
    role?: 'core' | 'halo';              // DOMO lite α 는 halo 기본 off → 실제로는 'core' 또는 생략
  }>;
}

interface ResolvedContext {
  // ... 기존 필드 ...
  sceneMembers?: SceneMember[];         // 선택적
}
```

Path β 에서의 구현 부담: engine 의 `materializeScenes` 가 이미 per-scene
구조를 만들고 있어서 v0.1.7 의 flatten 단계를 **생략**하면 끝 (line count
감소). halo 가 default off 이므로 `members[].role` 은 'core' 만 발행되거나
필드 자체 생략. 길이 상한은 §14.4 (응답당 5 scene · scene 당 20 member).

이 shape 변경은 MOIM-side 코드에도 **breaking change** — `moim/src/types.ts`
의 `SceneMember` 재정의, `gap-detector.ts` 의 2 중 루프 재작성, S25~S27
assertion 재작성이 수반됨. DOMO lite α 통합 세션의 PR#3 (DOSI sceneMembers
구현) 과 동시에 MOIM-side landing. §14.5 migration matrix 참조.

### DOMO lite 통합 · MOIM 저장소 포팅 대상 (2026-04-24 확정 · IDENTITY 기반 재정렬)

(A) 해석 확정 — DOMO lite α 는 MOIM 저장소 단일 패키지로 배포. 이 저장소
(mcp-server) 는 Path α (Layer B/C 진단 · bench · 실험) playground 로 유지.
프로덕션 배포 대상 아님. architectural identity 는
`agent-os/DOMO-LITE-IDENTITY.md` 가 source of truth. 아래 Keep 목록을
`moim/src/dosi/` 하위로 포팅한다.

| 기능 | 원본 (이 저장소) | MOIM 포팅 대상 | 비고 |
|---|---|---|---|
| DOSI 내부 타입 | `src/types.ts` (부분) | `moim/src/dosi/types.ts` | SpatialAddress = `{domain}` 만 · district 제거 |
| JsonStore persist | `src/storage.ts` | `moim/src/dosi/storage.ts` | district field 제거 |
| Chunker (inferDomain only) | `src/chunker.ts` | `moim/src/dosi/chunker.ts` | **`chunkSync` 제거** (1 turn = 1 shard) · inferDomain 만 |
| Keyword domain inference | `src/domain-inferer.ts` | `moim/src/dosi/domain-inferer.ts` | keyword 경로만 · LLM 호출 제거 |
| Address system | `src/address.ts` | `moim/src/dosi/address.ts` | domain 기준 decay 만 · district 로직 제거 |
| Street community | `src/street.ts` | `moim/src/dosi/street.ts` | **LPA → connected-components + Jaccard 단순화** · API (`discoverStreets` / `streetDecay` / `buildAdjSet`) 유지 |
| Query rewriter heuristic | `src/query-rewriter.ts` | `moim/src/dosi/query-rewriter.ts` | heuristic 만 · LLM 모드 제거 |
| Prompt layout V3 | `src/prompt-renderer.ts` | `moim/src/dosi/prompt-layout.ts` | scene-grouped layout · street addressDigest 유지 |
| Engine (축소판) | `src/engine.ts` | `moim/src/dosi/engine.ts` | BM25 index 내장 · Scene = `domain ∩ street` · Dual retrieval path · rerank (scene · recency) |

포팅 **제외** (IDENTITY §8):

- **District mode** (`DOSI_DISTRICT_MODE` · similarity · urban_plan) · **시·구 계층**
- Layer B edge extension (`buildCrossShardEdges` · `DOSI_CROSS_EDGE_*`)
- Layer C spatial propagation (`DOSI_SCENE_PROPAGATION`)
- handoffMode anchor / beta / gamma / street (**'all' 만**)
- Rerank 축: coherence · city · ancestry · scene · recency 중 **scene · recency 만**
- LLM 기반 domain inference · LLM 기반 rewriter
- `@xenova/transformers` embedding · `placement.ts`
- `domain-registry.ts` (LLM admission threshold)

**핵심 재설계 (PR#2c)**:

- **Scene 추출**: `domain filter ∩ street community` 교집합 (IDENTITY §4)
- **Dual retrieval path**: Path A 기본 (BM25 × recencyDecay) · Path B 자체 (BM25 × addressDecay × streetDecay × recencyDecay × anchorBoost) · Merge (union · dedup · address-aware rerank) (IDENTITY §5)
- **Anchor boost**: `role === 'anchor'` 또는 ancestry anchor 포함 → × 1.2 (IDENTITY §6)

PR 순서 (MOIM 저장소):

- **PR#2a** — types + storage + chunker (inferDomain) + domain-inferer (keyword) + address + street (단순화) **= 6 파일**
- **PR#2b** — query-rewriter (heuristic) + prompt-layout (V3) **= 2 파일**
- **PR#2c** — engine 축소판 (BM25 내장 · Scene = domain ∩ street · Dual retrieval path · rerank scene/recency)
- **PR#3** — `InProcessDosiClient` 구현 · `MockDosiClient` test-only 이관
- **PR#4** — SceneMember aggregate migration (HANDOFF §14.5 matrix)
- **PR#5** — S22~S34 를 InProcessDosiClient 로 재실행
- **PR#6** — LongMemEval --sample smoke (MOIM 단독)
- **PR#7** — Production guardrails

각 PR 마지막에 MOIM 저장소 `npm run test:all` full green + TypeScript 0 error 확인.

---

## 본 세션 (Path α) 과의 동기화 포인트

- Path α 세션이 E 진단 (Layer B/C 왜 dead) 결론 내면 → β scope 에 반영.
  "B/C fix 는 X 시간 · 기대 gain Y" 가 나오면 β 의 drop 목록에서 제외 여부 재평가.
- Path α 세션이 QA ablation 재측정 (halo clip 효과 LLM 확증) 돌리면 → β 의 scene
  citation rendering keep 근거 보강.
- 두 세션이 같은 main 브랜치에 커밋하므로 충돌 방지: β 는 `feat/path-beta-domo-lite`
  브랜치로 분기 권장. α 에서 온 변경은 rebase 로 따라가기.
