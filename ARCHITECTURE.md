# DOSI 엔진 아키텍처 — 설계 결정 기록

> 공간정보체계 기반 LLM 맥락 기억 엔진 (DOMO 전체 시스템의 SCE 레이어)
> 최종 갱신: 2026-04-18
> Phase 1 cleanup · Semantic Accumulation 설계 단계

---

## 0. 네이밍 · 시스템 계층 (2026-04-18 확정)

```
 ┌──────────────────────────────────────────────────────────────┐
 │ MUNGI (먼지)                                                  │
 │   사용자 대면 서비스. 기억 맵 UX.                                │
 │   ★ 다른 세션에서 구축.                                          │
 └──────────────────────────────────────────────────────────────┘
                          ↓ uses
 ┌──────────────────────────────────────────────────────────────┐
 │ DOMO (도모)                                                   │
 │   전체 메모리 엔진. "사용자와 AI 가 기억을 도모".                 │
 │                                                              │
 │   ┌──────────────────────┬──────────────────────────────┐    │
 │   │ MOIM (모임)            │ DOSI (도시) ★ 이 저장소               │    │
 │   │                       │                               │    │
 │   │ 활성 추론층·인용       │ 공간 구조 장기 기억층            │    │
 │   │ shard citation        │ scene · 거리 · 주소             │    │
 │   │ 블록체인 링크         │ 자기장 · spatial hints         │    │
 │   │ 사용자 명시 참여      │ Semantic accumulation (구축 중)  │    │
 │   │                       │                               │    │
 │   │ ★ 다른 세션에서 구축    │ ★ 이 저장소에서 개발               │    │
 │   └──────────────────────┴──────────────────────────────┘    │
 └──────────────────────────────────────────────────────────────┘
```

**이 저장소 (`mcp-server/`) = DOSI.** SCE (Spatial Context Engine) 역할.
MOIM (ARE 활성 추론 · 인용 레이어) 과 MUNGI (사용자 서비스) 는 다른 저장소·세션에서 구축.

### 핵심 정체성: Citation-based reasoning

DOMO 전체는 **인용 기반 추론 엔진**. 모든 응답은 5 계층 인용의 조립:
1. **User explicit citation** — 사용자 직접 shard 선택 (MOIM 경계)
2. **Retrieval citation** — query 매치 shard (DOSI resolveContext)
3. **Scene citation** — scene summary (DOSI)
4. **Spatial citation** — spatial hints (DOSI)
5. **Ancestry citation** — parentShardIds chain (DOSI · MOIM 공동)

DOSI 의 역할 = 자동 인용 (2·3·4·5 계층) 엔진.

---

## 1. 핵심 구조

```
shard 처리 ──────────────────→ 추론 결과
    │ (동시에)                      ↑
    └─→ 공간 분해/배치              │
         │                          │
         시/거리명 자기장 ──→ 맥락 힌트 (주소, 거리명, 공간 좌표)
                                    │
                           "이 영역이 활성화됨"
                           "이 거리에 관련 맥락 밀집"
                            → 추론이 이걸 참고해서 판단
```

두 갈래가 **병렬**로 진행된다. shard를 직접 처리하는 추론 경로와, 같은 shard들을 공간체계로 분해/배치하는 경로. 공간 경로는 추론에 **힌트만** 제공한다.

### 인지 모델 — 추론 과정의 4계층

사람이 창조적 작업을 할 때의 인지 과정에 대응:

| 사람의 인지 | DOSI 계층 | 특성 |
|---|---|---|
| 데스크 위의 것 처리 | **shard 직접 처리** | 지금 눈앞에 있는 것, 직접 추론 |
| 이게 무슨 맥락인지 아는 것 | **scene 앵커링** | 업무/가족/취미 — 맥락에 따라 임하는 자세가 달라짐 |
| 메모/다이어리 확인 | **scene 조회** | 명시적으로 꺼내서 맥락 확인, 이 scene의 다른 shard 참고 |
| 옆에 노트 두고 메모 | **공간 힌트** | 작업 중 실시간으로 공간체계에서 끌어오는 보조 정보 |
| 과거 기억, 분위기 읽기 | **소문** | 하위 레이어(node/주소)에서 올라오는 간접 신호. 직접 참조 아님. |

```
쿼리 들어옴
  │
  ├─ shard 직접 검색 ────── "데스크 위" (직접 처리)
  │
  ├─ scene 앵커 확인 ────── "이게 무슨 맥락이지?" (다이어리/메모)
  │    → scene의 다른 shard들도 참고 가능
  │
  ├─ 공간 힌트 ──────────── "옆 노트" (실시간 보조)
  │    → "이 거리에 관련 shard 밀집"
  │    → "인접 거리에서도 감지됨"
  │
  └─ 소문 ───────────────── "분위기" (간접 신호)
       → 하위 레이어(node/주소)에서 올라오는 모호한 감각
       → 깊이 들어갈 때만 구체화 (동 아래 단계)
```

### 엔티티 계층과 생명주기

```
shard (완성문, 추론 표면)
  │ 시간/분해
  ▼
scene/먼지 (맥락의 구름, 공간 정체성)
  │ 공간 인프라
  ▼
node (주소 체계 최하단, 추론에 직접 안 쓰임)
```

- **shard**: 최근 — 통으로 보존, 직접 처리 대상.
- **scene/먼지**: 중기 — shard가 분해되어 맥락의 구름이 됨. 주소(거리/구)를 가짐. 앵커 역할 가능.
- **node**: 장기 — scene의 주소를 만들어주는 하부 구조. 추론에 직접 안 올라옴. 소문의 원천.

앵커링: shard → scene. "이 작업은 DOSI 엔진 개발 맥락"이라는 연결.
주소체계: 블록체인의 암호체계처럼 구조 자체가 관계를 인코딩. 별도 명시 불필요.

### resolveContext v2 파이프라인 (구현 완료)

```
쿼리 → ① searchShardsOnly (BM25+Embedding)
          → 후보 shard topK×3
      → ② 공간 분해 (shardToStreet, shardToDistrict 직접 매핑)
          → 거리별/시별 후보 분포 분석
          → streetAdj로 자기장 전파 (인접 거리 포함)
      → ③ coherence re-rank (플러스만, base 안 깎음)
          → 같은 거리 밀집 = bonus
          → 같은 시 밀집 = 약한 bonus
      → ④ spatialHints 구조화
          → activeStreets, activeDistricts, magneticContext
      → ⑤ domainMix (shard 기반 재계산)
      → ⑥ buildScenePromptV2 (shard + 공간 힌트 포함)
```

**v1 (레거시, resolveContextLegacy로 보존)**: 노드 검색 → shard→anchor 역추적 → 노드 점수 병합 → addressSpread → findRelevantShards (노드 겹침 기반). 구조도와 불일치하여 교체됨.

---

## 2. 계층 정의

| 계층 | 이름 | 역할 | 추론 참여 |
|------|------|------|-----------|
| 최상위 | 시 (City/Domain) | 최상위 도메인 분류 | 약한 군집 힌트 |
| 중위 | 구 (District) | 의미 클러스터 | 군집 힌트 |
| 경로 | 거리명 (Street) | LPA 유기적 경로, 엣지 기반 | 자기장 단위, 강한 힌트 |
| 최하위 | 노드 (Node) | 키워드 포인트 | **추론에서 직접 참조 안 함** |
| 추론 표면 | Shard | 완성문/결과 | **직접 처리 대상** |

### 핵심 원칙

- **Shard = 추론의 직접 표면.** 검색, 매칭, 결과 반환 모두 shard 단위.
- **Node = 공간체계 최하단 인프라.** 인제스트 시 공간 배치에 쓰이지만, 추론 경로에서 직접 참조하지 않는다.
- **공간 = 힌트(플러스만).** 필터(마이너스)가 아니다. base 결과를 절대 깎지 않는다.

---

## 3. 자기장 (Magnetic Field) — **검증 실패, scope narrowing 으로 대체 (§14.4)**

원래 설계: 거리(Street) 단위 발생, 인접 거리로 감쇠 전파.

- 자기장이 작용하는 대상: **공간체계** (주소, 거리명, 공간 좌표)
- 자기장이 작용하지 않는 대상: shard 점수를 직접 조작하는 것
- 역할: 인근 맥락을 빠르게 인지. 전체 주소를 검색하지 않고도 "이 거리에 관련 맥락 밀집" 신호를 추론에 전달.
- 인접 거리 탐색: `streetAdj` (노드 엣지 기반으로 한 번 계산, 이후 직접 참조)

**2026-04-18 실험 결과:**
1. LPA street discovery 가 전체를 1 덩이로 수렴 (node-level LPA 가 이 어휘 겹침 수준의 데이터에 부적합)
2. Scene-level 로 자기장 재정의 후 propagation 테스트 — retrieval 정확도에 기여 0, scope 노이즈만 증가
3. 대신 **scope filter (§14.4 γ)** 가 검증됨 — seed scene 내부에서 query rerank 하는 방식이 rank-1 정확성을 개선 (Binary +2.1pp monotonic)

**현재 상태:** 자기장 개념은 retrieval path 에서 제거. scene 은 scope filter 로 작동. street 기반 자기장은 deprecated.

---

## 4. Spatial Coherence Re-ranking

현재 구현된 공간 힌트 → 추론 보조 메커니즘.

```
1. 넉넉한 후보풀 확보 (topK × 3) — pure shard search
2. 후보들의 거리/시 분포 분석 (shardToStreet, shardToDistrict 직접 매핑)
3. 인접 거리도 자기장으로 포함 (streetAdj)
4. Coherence 기반 re-rank:
   - 같은 거리에 후보 밀집 → coherence bonus (비율 부스트)
   - 같은 시에 후보 밀집 → 약한 bonus
5. 노드 참조 없음
```

**원칙**: base 후보에만 보너스를 부여. 새 shard를 끌어오거나 base 결과를 제거하지 않는다.

---

## 5. 직접 매핑 (노드 경유 없음)

추론 경로에서 사용하는 매핑은 모두 shard ↔ 공간체계 직접 연결:

| 매핑 | 용도 |
|------|------|
| `shardToStreet` | shard → 소속 거리 (최빈 anchor street) |
| `streetToShards` | 거리 → 소속 shard 목록 |
| `shardToDistrict` | shard → 소속 구(district/domain) |
| `streetAdj` | 거리 → 인접 거리 셋 (노드 엣지에서 1회 계산) |

`rebuildSpatial()` 에서 한 번 구축, 이후 추론에서 O(1) 조회.

---

## 6. MUNGI와의 관계

- **DOSI**: 엔진. 공간정보체계를 활용한 맥락 해상.
- **MUNGI**: DOSI 위의 서비스 레이어. 네트워크맵 시각화 + 사용자 참여.
- MUNGI에서 시/구까지 구별에 사용하고, 동 단위까지 가면 오히려 성능 저하됐던 경험 → DOSI에서도 동은 백업, 시/거리명이 핵심 공간 단위.

---

## 7. 벤치마크 이력 (2026-04-17)

LongMemEval 500Q, BM25-only 조건.

| 모드 | R@1 | R@5 | MRR | 비고 |
|------|-----|-----|-----|------|
| Pure shard (baseline) | 32.6% | 59.0% | 0.585 | 노드/공간 없이 shard만 |
| Dong scope (동 기반 필터) | 24.6% | 39.9% | 0.447 | 너무 세밀, 정답 제외됨 |
| Magnetic street (old, 노드 경유) | 22.7% | 41.3% | 0.439 | 노드 공유 버그 포함 |
| Magnetic street (fixed, 노드-free) | 27.3% | 48.1% | 0.496 | 새 shard 유입이 정답 밀어냄 |
| District scope | — | — | — | hard filter = 마이너스 → 하락 |
| **Spatial Coherence Re-rank** | **34.4%** | **64.1%** | **0.615** | **최초로 baseline 초과** |

### 교훈

1. 공간 정보를 **필터**로 쓰면 항상 하락한다.
2. 공간 정보를 **보너스(힌트)**로만 쓰면 개선된다.
3. 노드를 추론 경로에 넣으면 매핑 오류/성능 하락 발생.
4. retrieval recall만으로는 공간 힌트의 진짜 가치(추론 품질)를 측정할 수 없다.

---

## 8. 다음 단계

### Answer Accuracy 벤치마크 (구현 완료)

retrieval recall이 아닌 **답 포함 정확도**로 공간 힌트 가치를 측정.

**Tier 1 — Answer Containment (구현 완료, LLM 불필요)**:
- retrieved shard 내용에 정답 텍스트가 포함되는가
- **Position-aware**: Top-1, Top-3 shard에 정답이 있는 비율 (순서 민감)
- 실행: `npx tsx benchmark/run-answer-bench.ts [--sample|--medium]`

**Tier 2 — LLM Generation (추후)**:
- shard 내용 → LLM → 답 생성 → ground truth 비교 (API 키 필요)

#### Tier 1 결과 (205Q, BM25-only)

| 지표 | Pure Shard | Spatial Rerank | Delta |
|------|-----------|---------------|-------|
| Answer in Top-1 | 31.7% | 32.7% | +1.0%p |
| Answer in Top-3 | 42.9% | 42.9% | 0.0%p |
| Containment (전체) | 46.8% | 46.3% | -0.5%p |

- Spatial이 Top-1으로 올린 케이스: 3개 / 밀어낸 케이스: 1개 = **순 개선 2개**
- multi-session(+2.9%p), knowledge-update(+2.9%p)에서 효과 집중
- shard→street 매핑률 11% (embedding 실패) — 로컬 환경에서 embedding 작동 시 효과 증가 예상

#### 통찰

- Answer Containment(전체)는 re-ranking을 구분할 수 없다 — 같은 후보풀이라 순서만 바뀜
- **Top-1 정확도**가 re-ranking의 진짜 지표 — LLM은 상위 shard에 더 주의를 기울임
- 공간 힌트의 완전한 가치는 Tier 2(LLM 판정)로 측정해야 함

### 파라미터 튜닝 (대기)

Answer accuracy 벤치 결과를 north star로 잡고:
- coherence bonus 비율
- 밀집도 임계값
- 자기장 감쇠율 (인접 거리 가중치)

retrieval recall은 가드레일(깨지지 않는지 확인)으로 병행.

---

## 9. 인제스트 파이프라인

### MCP 경로 (실서비스)

```
store_memory(content, query)
  │
  ├─ anchor_node_ids 있으면 → storeMemory() (레거시 동기 경로)
  └─ 없으면 → storeMemoryChunked() (기본, 먼지 분해 경로)
       ├─ ① chunkWithEmbedding(content) → 의미 청크 분해
       ├─ ② 각 청크 → GraphNode (도메인 자동 추론, 좌표 embedding 배치)
       ├─ ③ 엣지 생성: (a) 같은 shard 내 순차 연결 + (b) 크로스 shard 라벨 유사도
       ├─ ④ 도메인 자동 등록
       ├─ ⑤ Scene 생성/매칭 (findOrCreateScene)
       ├─ ⑥ Shard 저장 (anchorNodeIds = chunkNodeIds)
       ├─ ⑦ BM25 즉시 갱신 (rebuildIndexSync)
       └─ ⑧ Embedding + 공간 구조 비동기 갱신 (scheduleRebuild, debounce)
```

### 벤치마크 인제스트 (LongMemEval)

벤치마크도 동일한 storeMemoryChunked 경로 사용 (2026-04-17 전환 완료).

```
세션 → fullContent + summary 구성 → storeMemoryChunked(fullContent, summary)
  - 노드: 자동 먼지 분해로 생성 (수동 extractConcepts 제거됨)
  - 도메인: chunker의 inferDomain 자동 추론 (하드코딩 'bench' 제거됨)
  - 엣지: intra-shard 순차 + cross-shard 라벨 유사도 자동 생성
  - shardToSession: 직접 매핑 (노드 경유 없음, 평가용)
  - 전체 인제스트 후 rebuildIndex + rebuildSpatial 1회 실행
```

노드는 공간 배치를 위한 인프라. 인제스트 이후 추론에서 직접 참조하지 않는다.

---

## 10. Scene 엔티티 (구현 완료, 2026-04-17)

### 설계

Scene = 맥락의 구름. shard가 모여 만드는 상위 맥락 단위.

```
shard ──→ scene (앵커링: anchorSceneIds)
              │
              ├─ summary: 이 맥락이 무엇인지 (자연어)
              ├─ street/district: 공간 정체성
              ├─ shardIds: 소속 shard 목록
              └─ spatialNodeIds: 하부 인프라 (추론에 안 쓰임)
```

인지 모델 2계층 ("이게 무슨 맥락인지") 에 대응:
- 검색된 shard의 anchorSceneIds → 같은 scene의 다른 shard도 참고 가능
- scene summary → 프롬프트에 맥락 앵커로 표시

### 구현 내역

1. **types.ts**: Scene 인터페이스, Shard에 anchorSceneIds 추가 (anchorNodeIds는 @deprecated)
2. **storage.ts**: scenes.json 영속화, Scene CRUD, linkShardToScene (양방향 연결)
3. **engine.ts**:
   - `findOrCreateScene()`: BM25 토큰 매칭으로 기존 scene 찾기 → 없으면 새로 생성
   - `storeMemory()`: scene 앵커링 자동 수행
   - `storeMemoryChunked()`: scene 생성 + spatialNodeIds 기록
   - `resolveContext()` ③-b: 검색 shard → scene → 같은 scene의 shard 추가 확보 (플러스만)
   - `buildScenePromptV2()`: scene summary를 맥락 앵커로 프롬프트에 포함
4. **index.ts**: store_memory 응답에 앵커 scene 표시

### 벤치마크 검증 (500Q, BM25-only)

| 모드 | R@1 | R@5 | MRR |
|------|-----|-----|-----|
| 이전 Pure Shard baseline | 32.6% | 59.0% | 0.585 |
| 이전 Spatial Rerank | 34.4% | 64.1% | 0.615 |
| **Scene 추가 후 — Pure Shard** | **34.5%** | **63.9%** | **0.619** |
| **Scene 추가 후 — Spatial Rerank** | **33.6%** | **64.2%** | **0.612** |

Regression 없음. Pure shard에서 R@1 +1.9%p 상승 (scene 앵커를 통한 맥락 shard 추가 효과).

---

## 11. resolveContext v3 — 먼지 서비스 통합 (구현 완료, 2026-04-17)

MUNGI 서비스 레이어(src/lib/shard-context.ts, src/lib/scene.ts)의 핵심 메커니즘을 DOSI 엔진에 이식.

### 추가된 기능

#### 1. Shard DAG Ancestry 스코어링

parentShardIds 기반 DAG 분석. descendant count로 앵커 shard(근본 맥락)를 식별하고 re-ranking에 반영.

```
shard A (descendant: 5) ← shard B ← shard C (최신)
                      ↑
앵커 = 많은 후손을 가진 shard → ancestry bonus 부여
```

가중: log2(descendant+1)/4 × 0.15. 1후손→+0.05, 3후손→+0.08, 7후손→+0.10.

#### 2. 다축 Re-ranking (5축)

| 축 | 가중 | 출처 |
|---|---|---|
| Base (BM25+Embedding) | 1.0 (곱셈 base) | 기존 |
| 공간 Coherence | 0.5 × density ratio | 기존 |
| Ancestry | 0.15 × log score | 신규 — MUNGI shard-context.ts |
| Recency | 0.10 × exp decay (24h 반감기) | 신규 — MUNGI shard-context.ts |
| Scene 수렴 | 0.10 × scene hit ratio | 신규 |

모두 보너스(곱셈). base를 깎지 않음.

#### 3. 토큰 예산 관리 + 해상도 분리

- 토큰 예산: 4000 (scene prompt 전체)
- 고해상도: full content (최대 300자) — 추론의 직접 표면
- 저해상도: 첫 문장 80자 요약 — 맥락 보조
- consolidated shard → 자동 low-res 전환

한글 토큰 추정: 한글 1자 ≈ 0.5토큰, 영문 1자 ≈ 0.25토큰.

#### 4. Shard Consolidation (에피소딕 → 시맨틱)

descendant ≥ 2인 앵커 shard에서 핵심 결론을 추출(extractDigest) → Scene.summary에 안착.
안착된 shard는 `consolidated: true` 마킹 → 이후 resolveContext에서 low-res로 자동 전환.

digest 추출: '결론:', '→ ', '방향:' 등 마커 뒤의 첫 문장. 없으면 content 첫 문장 (80자).

#### 5. Inter-distance (분산도)

검색 결과의 고유 street 수 + district 수 × 0.5로 분산도 계산.
- ≤ 2: focused (한 영역 집중)
- 3~4: moderate
- ≥ 5: cross-context (여러 영역 교차)

LLM이 "깊이 파기" vs "cross-context 통합" 판단에 활용.

#### 6. Gap Scene 탐색

활성 거리의 인접 거리에 있지만 검색되지 않은 scene = 잠재 연결.
"지금 이야기하고 있지 않지만 관련될 수 있는 맥락" 신호.

#### 7. Anomaly 감지 (빈출)

24시간 내 shard가 3개 이상 추가된 scene = 최근 활발한 맥락.
프롬프트에 표시하여 LLM이 트렌드를 인지.

### Scene Prompt 구조 (v3)

```
## 공간 기억 맥락

**맥락**: scene summary 1 / scene summary 2
**영역**: 업무(60%) · 건강(30%)
**공간 힌트**: 거리 X에 5개 밀집. 한 영역에 집중된 맥락. 인접 2개 맥락 잠재 연결.

### 관련 기억          ← 고해상도 shard (full content)
### 배경 맥락          ← 저해상도 shard (consolidated, summary만)
### 인접 맥락          ← 자기장으로 끌어온 추가 정보
### 잠재 연결          ← gap scene summary
### 최근 활발한 맥락    ← anomaly scene
```

### 벤치마크 검증 (500Q, BM25-only)

| 모드 | R@1 | R@5 | MRR | 비교 |
|------|-----|-----|-----|------|
| 원본 baseline | 32.6% | 59.0% | 0.585 | — |
| v2 Scene 추가 | 34.5% | 63.9% | 0.619 | 기준 |
| **v3 Pure Shard** | **34.5%** | **63.9%** | **0.619** | **regression 없음** |
| **v3 Spatial Rerank** | **34.4%** | **64.4%** | **0.618** | **R@5 +0.3%p** |

### MUNGI ↔ DOSI 기능 대응표

| MUNGI (서비스) | DOSI (엔진) | 상태 |
|---|---|---|
| scoreShard 5축 (dom+spatial+recency+edge+ancestry) | 5축 re-rank (coherence+ancestry+recency+scene+base) | ✓ 이식 |
| buildShardDAG + consolidateAnchorShards | dagDescendants + extractDigest → Scene.summary | ✓ 이식 |
| high-res/low-res 토큰 예산 관리 | TOKEN_BUDGET 4000 + 해상도 분리 | ✓ 이식 |
| computeGeoContext.gap_nodes | gap scene 탐색 (인접 거리) | ✓ 이식 |
| inter_distance + dispersion | interDistance + dispersion | ✓ 이식 |
| anomaly detection (flow.ts) | scene 빈출 감지 (24h) | ✓ 이식 |
| LLM 2차 선별 (refineWithLLM) | — | 추후 (API 키 필요) |
| spatial prefilter (50+ shard) | — | 추후 (shard 축적 후) |
| zone (상황 선언) | — | MUNGI 전용 (UI 의존) |

---

## 12. (다) QA Prompt Ablation — Pilot Findings (2026-04-18)

### 실험 설계
- 데이터: LongMemEval oracle_50 (60Q, 102 unique sessions)
- Generator: Claude Haiku 4.5 · Judge: Claude Sonnet 4.6 (2-layer)
- 변종: P0 (verbatim) · P1 (P0+scene summary) · P2α (full scene prompt, no spatial name) · P2β (+ spatial naming)

### Aggregate 결과 (Phase 1 Pilot, Run 5 기준)

| Variant | Binary | Graded | Hallu | Missing | Tokens |
|---|---|---|---|---|---|
| P0 | 40.0% | 1.27 | 28.3% | 40.0% | 3073 |
| P1 | 41.7% | 1.33 | 23.3% | 35.0% | 3220 |
| P2α | 41.7% | 1.23 | 18.3% | 31.7% | 3847 |
| P2β | 43.3% | 1.27 | 16.7% | 33.3% | 3867 |

P2β − P0: Binary +3.3%p · Hallucination −11.6%p

### 카테고리별 Δ — 결정적 발견

| 유형 | P0 | P2β | Δ |
|---|---|---|---|
| temporal-reasoning | 20% | 50% | **+30%p** |
| multi-session | 20% | 40% | **+20%p** |
| single-session-preference | 0% | 60% | **+60%p** |
| knowledge-update | 30% | 40% | +10%p |
| single-session-user | 70% | 20% | **−50%p** |
| single-session-assistant | 100% | 50% | **−50%p** |

**DOSI 는 복잡 추론·다중 세션·선호 통합에서 압도적. 단순 recall 은 verbatim 이 최고.**

### Threshold sweep — Negative finding (2026-04-18)

Cross-shard edge threshold (word_len × min_bucket) sweep 으로 street 구조 변화:

| 설정 | edges | streets | P2β Binary |
|---|---|---|---|
| default (3/2) | 75,846 | 1 | 43.3% |
| spatial ON (7/10) | 10,125 | 18 | 38.3% |
| over-frag (8/20) | 4,037 | 37 | 38.3% |

**결론**: threshold 상향이 성능 개선 없음. Expected coverage 1.28 불변.
→ **현재 DOSI 의 spatial 세부 분화는 LLM 에 유의미한 signal 아님.**
→ 가치는 "스캐폴딩(포맷 구조) + scene summary" 에서 나옴.

### ★ 근본 설계 결함 발견 — Semantic Accumulation 누락

현재 spatial hint 는 좌표 index 수준 표현 ("주요 노드 [X · Y · Z]").
원래 주소체계의 가치는 **"강남구 테헤란로" 처럼 주소 자체가 맥락 prior 를 압축**.
→ DOSI 는 좌표만 쌓고 의미는 누적 안 함. 외국인에게 한국 번지번호 주는 상황.

**해결 — §13 Semantic Accumulation 도입 (다음 구현 단계):**
- 각 dong/street/district 에 semantic profile 누적
- Narrative digest · keywords · temporal pattern · usage · neighbors
- PromptRenderer 가 profile 기반 rich hint 생성
- 누적될수록 주소가 선명해지는 → "무제한 세션" 비전 실현 경로

---

## 13. ~~Semantic Accumulation~~ (기각 · 2026-04-18)

**상태:** **실험 실패 후 제거됨.** post-hoc narrative 누적 (AddressProfile · Street/District 단위 raw summary digest) 가 β 프롬프트에 주입됐을 때 LLM noise 로 작용 (−6.6pp). Phase I DistrictUnit 의 "저장 시점 능동 배정 + compressed symbolic character digest" 로 대체됨. `§14` 참고.

아래 설계 기록은 역사적 참고용으로 보존.

---

### 배경

§12 threshold sweep 이 negative finding 을 낸 근본 원인 = 주소체계가 semantic 정보를 담지 않음.
현재 spatial hint 구조:
- `activeStreets[i].memberNodeLabels` = flat 키워드 리스트
- LLM 이 이걸 받으면 "의미 없는 좌표" 로 해석
- "주소" 가 제공해야 할 prior 가 0

인간 주소체계는 사용 역사 속에서 의미가 누적됨. DOSI 도 같은 메커니즘 필요.

### 설계

각 address 단위 (dong · street · district) 에 **AddressProfile** 유지:

```typescript
interface AddressProfile {
  id: string;                    // dong / street / district id
  level: 'dong' | 'street' | 'district';
  narrative: string;             // 자연어 digest ("마라톤 훈련 · 무릎 재활 · 4개월")
  keywords: string[];            // 지배적 키워드 top-N
  memberCount: number;           // 속한 node/shard 수
  firstSeenAt: number;           // 첫 등장 timestamp
  lastActiveAt: number;          // 최근 활성 timestamp
  accessCount: number;           // retrieval hit 누적
  neighbors: Array<{ id: string; weight: number }>; // 함께 접근되는 주소
}
```

### 생성 규칙 (rebuildSpatial 시 갱신)

1. **Narrative digest**: 해당 주소에 속한 scene summaries 중 가장 대표적인 것 (가장 많은 shard 가 참조) 1~2 개 조합
2. **Keywords**: 해당 주소 내 node labels 에서 top-N content words (stopword 제거, 빈도 순)
3. **Temporal**: 해당 주소 내 shard 들의 createdAt 최소/최대 · 최근 활성 판정
4. **Usage**: H1 구현 후 accessCount 집계
5. **Neighbors**: 공동 활성 (같은 resolveContext 에서 함께 등장) 이력 누적

### PromptRenderer 연계

기존 `activeStreets[i].memberNodeLabels` 기반 hint:
```
주요 노드 [marathon · knee · PT] 근처 5개 맥락 밀집
```

새 `activeStreets[i].profile` 기반 hint:
```
'마라톤 훈련 · 무릎 재활' 맥락 (4개월 지속 · 5개 shard · 최근 3일 활발)
```

LLM 이 주소 단위로 풍부한 prior 형성 가능. "공간정보체계" 가 진짜 의미의 signal 로 격상.

### 구현 순서 (이 세션 범위)

1. `types.ts` 에 `AddressProfile` 타입 추가
2. `engine.ts`:
   - `private addressProfiles: Map<string, AddressProfile>` 필드
   - `rebuildSpatial()` 말미에 `buildAddressProfiles()` 호출
   - `computeNarrativeForAddress()` · `extractKeywordsForAddress()` 헬퍼
3. `SpatialHint.activeStreets` 에 `profile: AddressProfile` 추가
4. `prompt-renderer.ts` 에서 profile 우선 사용 (없으면 기존 fallback)
5. `benchmark/ablation/diagnose-retrieval.ts` 로 샌드박스 검증
6. Mac 에서 Pilot 재측정 (이전 Phase 1 Pilot 과 직접 비교)

---

## 14. Phase I · II 결과 + γ 설계 승격 (2026-04-18)

이 절은 2026-04-18 세션의 실험 결과와 확정된 설계를 기록한다. Phase I (DistrictUnit 능동 배정) · Phase II (Scene 네트워크 retrieval) · 그 이후의 정체성 재정리까지.

### 14.1 용어 재정리 (재확인)

```
시 (domain)        — inferDomain() 으로 부여되는 상위 topical 범주
구 (DistrictUnit)  — 시 안의 character-planned 단위 · 저장 시점 능동 배정
거리 (Street)      — LPA node community. 이 세션에서 **실패** 확인 (§14.3)
scene              — 걸러진 맥락층. shard 가 주소화되는 단위. BM25 summary match 로 emergent cluster
shard              — 노드 조합 의미 덩어리 (원본 content + anchorNodeIds)
node               — chunk = 문장 묶음 + keyword label. 공간 인프라 최하단
```

**shard ≠ node.** shard 는 **노드들의 조합으로 의미를 이루는 단위**, node 는 chunk 단위 atomic.

**scene 은 주소 기본 단위 아니라 "걸러진 맥락층"** — shard 가 쪼개져서 (node 로) 맥락화되는 **주소** 에 가까움. 실험 결과 (§14.4) scene 은 **propagation 채널이 아니라 scope filter** 로서 작동.

### 14.2 Phase I 결과 — DistrictUnit (구 능동 배정)

구조: off / similarity / urban_plan 3-way A/B 로 저장 시점 구 배정 테스트.

결과 (60Q · Mac QA ablation):

| Mode | Binary | Halluc | Missing |
|---|---|---|---|
| off | 40.0 | 23.3 | 40.0 |
| similarity | 38.3 | 30.0 | 41.7 |
| urban_plan | 38.3 | 30.0 | 40.0 |

**DistrictUnit 은 retrieval 에 영향 0.** sandbox `diagnose-retrieval-quality.ts` 에서 hit@k 108 셀이 세 모드 전부 identical. 원인: `resolveContext` 가 `searchShardsOnly` (순수 BM25+embedding) 만 사용, district 코드는 dead path.

**현황 (2026-04-18):** DistrictUnit 구조는 코드에 유지되나 retrieval 파이프라인과 분리. citation 메타데이터 (§14.5) 로 재활용 계획. `districtMode` default = `'off'`.

### 14.3 LPA Street 는 실패

LPA 가 102 shard / 1779 node 그래프에서 **전체를 1 개 커뮤니티로 수렴**. cross-shard edge threshold 를 sweep (MIN_BUCKET 2→6, WORD_LEN 3→5) 해도 street 개수 1 유지. 원인: 일상 대화 어휘가 너무 겹쳐서 "want · think · some" 류 semi-common 단어 때문에 거대 connected component 를 분리할 방법 없음.

**결론: node-level LPA 는 이 데이터 유형에 부적합.** street 개념은 deprecated. 추후 필요시 shard-embedding cluster 또는 다른 network 탐지 기법으로 재설계.

### 14.4 Phase II — Scene 네트워크 (γ 설계 채택)

**진단 결과:**

- 102 shard → 22 scene (`findOrCreateScene` BM25 overlap 0.3 cutoff, 이미 잘 clustering)
- cutoff 0.10 content-token Jaccard 로 sceneAdj 구축 → 10 components, 39 edges, mean deg 3.5
- multi-session 기대 쌍의 91% 가 2-hop 이내 도달 가능

**4-way handoff 실험 (propagation off 기준):**

| Mode | Binary (P2β) | 해석 |
|---|---|---|
| **all** (현 default) | 35.0 | score-decay propagation |
| **anchor** (centroid 추출) | ~28 hit@5 | **완전 실패 −62pp** |
| **beta** (seed + propagated anchor) | 35.0 | effect 0, rerank 에서 묻힘 |
| **gamma** (scene scope + query rerank) | **38.3** | **+3.3pp, Missing −3.3pp** |

`gamma` 는 P0/P1/P2α/P2β 모두 Binary ≥ 0 (monotonic) · 평균 +2.1pp.

**Failure analysis (60Q):** γ 가 hit@5 를 바꾼 Q 는 **0 건**. 유일한 retrieval 변화는 **rank-1 개선 1 건**. 즉 γ 의 가치는 "**정답을 top-5 에 넣는 게 아니라, 이미 top-5 에 있는 정답을 top-1 로 올리는 것**". Haiku 가 top-1 에 특별히 민감 → 1 Q rank 개선이 LLM downstream 에서 prompt 전체 +1.7~+3.3pp 로 증폭.

**Both miss 6 Q 분해:**
- 2 Q: expected scene ∈ γ scope (rerank 보강 시 개선 여지)
- 4 Q: expected scene ∉ scope (BM25 fundamental miss. DOSI 공간 구조로 도달 불가)

**DOSI retrieval 상한 (60Q):** 54 + 1 γ 개선 + 2 potential scope-reachable = **57/60 (95%)**. 나머지 4 Q 는 BM25 텍스트 매칭 자체가 엉뚱한 scene 을 seed 로 잡아서 영구 unreachable.

**확정된 설계:**

```
resolveContext default handoffMode = 'gamma'
  1. searchShardsOnly → seedCandidates (BM25 + embedding)
  2. seedScenes = seed top-10 의 anchor scene
  3. scopeShardIds = seedScenes 의 member shards (propagation 없이)
  4. BM25 랭킹된 shard 중 scope 안의 것만 취해 candidateShards
  5. rerank (5-axis bonus) → top-k
```

**propagation (자기장 확장) 은 default `'off'`.** `DOSI_SCENE_PROPAGATION` env 기본 `'off'`. 1hop/2hop 은 γ 와 함께 쓸 때 scope 확장이 노이즈 증가로 작용 (γ·off ≥ γ·1hop 확인).

### 14.4.1 D3' 후속 — Pseudo-bridge 원인 분석 (2026-04-18)

Propagation 실패 원인이 개념이 아닌 **adjacency metric 오염**임을 확인:

1. D1 (study-scene-network): Component 1 이 93/102 shards 포함 (91%). 원인 token 을 뜯어보면 `happy(73%) · these(82%) · specific(64%) · recommend(68%) · suggestions(64%)` 등 어시스턴트 filler 공유. 주제가 다른 scene 들이 대화 상투어로 pseudo-bridge 형성.

2. D2' (IDF 분석): DF ≥ 50% (= scene 의 절반 이상에 등장) token 이 48 개. 확실한 상투어.

3. D3' (clean adjacency 실험): `DOSI_SCENE_ADJ_DF_RATIO=0.5` env 로 extended stopword 활성. components 10 → 15, largest 13 → 8. γ·1hop·clean 이 γ·1hop·raw 의 독성을 완전 제거 (temporal MRR 0.95→1.00 복구). 하지만 γ·1hop·clean 이 γ·off·clean 을 **넘지는 못함** (둘 다 71.7%).

**해석:**
- Propagation 의 해로움은 pseudo-bridge 에서 왔음. Clean adjacency 에선 무해.
- 하지만 이 데이터에선 propagation 이 positive signal 도 생성 못 함 (failure analysis §14.4 와 consistent).
- 다른 데이터 유형 (BEIR 류) 에선 clean propagation 이 positive 낼 가능성 열림.
- `DOSI_SCENE_ADJ_DF_RATIO` env 는 default 0 (비활성). 1 회 ingest 후 정적이므로 저비용. 데이터별 적정값 탐색은 future work.

**논문 narrative 보강:**
H2 실패는 "propagation 개념 실패" 가 아니라 "specific metric 조건에서 실패". Clean adjacency 위에서는 무해 확인 → 자기장 개념 자체는 살아남음.

### 14.5 DOSI 정체성 재정리

이 세션을 거치며 확정된 DOSI 의 성격:

- **scene = 걸러진 맥락층, scope filter.** shard 가 여기로 주소화되어 query 시 그 주소를 따라 빠르게 "관련 원문" 을 조회. propagation 채널이 아님.
- **shard = 원문 보존 필수.** centroid 추출 (V4 anchor) 은 원문을 잃어 치명적. "scene 을 통해 관련 shard 들을 조회" 는 추출이 아니라 indexing.
- **DOSI 의 retrieval 기여축 = ranking precision (top-1 정확성).** hit@k 회복이 아닌 순위 개선. 이게 LLM downstream 효과의 증폭 경로.
- **Citation 구조 (Phase III 대상):** scene id + shard id 조합으로 "이 답이 어느 scene 에서 왔는가" 추적 가능. DOSI 의 차별화축.
- **자기장 은유는 검증 실패.** propagation 이 retrieval 에 보탬 안 됨. scope narrowing 이 대신 그 자리를 차지.
- **구 (DistrictUnit) 는 citation 메타데이터로 재위치.** retrieval 에는 영향 0 이므로 scope 결정자 역할은 scene 에 일임.

### 14.6 다음 단계 후보 (Phase III 이후)

| # | 주제 | 우선 |
|---|---|---|
| A | Citation 시스템 (scene + shard ids 기반 · `cite_memory` MCP tool) | ★★★ |
| B | Structural miss 4 Q 탐구 — embedding backbone · query rewriting | ★★ |
| C | DistrictUnit → citation 메타데이터 전용으로 격하 · code cleanup | ★★ |
| D | H1 Usage tracking (유동인구 로 scene boost/decay) | ★★ |
| E | Full 500Q 검증 — γ +2.1pp 가 large-N 에서도 유지되는지 | ★ |
| F | Street/LPA 관련 dead code 정리 | ★ |

---

## 15. 자기장 (Field) — 정확한 개념 재정립 (2026-04-18 세션 말미)

### 15.1 핵심 교정

이전 §3 의 "자기장 = 거리 단위로 발생, 인접 거리로 감쇠 전파" 는 **개념 오해**. 진짜 자기장은 **scene-to-scene propagation 이 아니라 edge-level field effect**.

**물리학 비유로 정확히:**

```
자석 → 주변 영역에 자기장(FIELD) 형성 → 강도가 거리 따라 decay
        → 영향권 안의 물체들이 서로 영향 받음
```

**DOSI 로 번역:**

```
강한 edge → 주변 node graph 영역에 field 형성 → graph hop 에 따라 decay
           → field 강도가 높은 영역의 node 들이 같은 scene 으로 묶이는 경향
```

### 15.2 "점 attraction" vs "장(field) effect" 구분

| 오해 (내가 이전에 구현한 것) | 네 concept (진짜 자기장) |
|---|---|
| 강한 edge → 한 점으로 수렴 (centroid) | 강한 edge → **영역** 에 field 발휘 |
| gravity 모델 | field intensity map |
| scene = centroid 주변 discrete cluster | scene = field 강도 높은 **zone** |
| 경계 sharp | 경계 soft, overlap 가능 |
| 한 node = 한 scene 만 | 한 node 가 여러 field 경계에 걸칠 수 있음 |

### 15.3 자기장 concept 의 특징

**1. Decay 가 핵심.** Field 는 거리 (graph hop) 따라 약해짐. 가까우면 강하게, 멀면 약하게 영향.

**2. Field overlap 이 정보.** 여러 강한 edge 의 field 가 겹치면 영향 **증폭**. 그 중첩 지점이 핵심 scene 후보.

**3. Soft boundary.** Scene 경계가 edge 하나로 끊어지지 않고 field 강도가 약해지는 지점에서 자연스럽게 형성. Watershed-like.

**4. Multi-scene membership.** 한 node 가 두 field 경계에 있으면 두 scene 양쪽에 속할 수 있음 — 맥락 겹침의 자연 표현.

**5. 자기장은 scene formation force, not retrieval propagation.** Scene 이 이미 형성된 뒤 인접 scene 에서 shard 를 끌어오는 게 아니라, **scene 이 만들어질 때 어느 경계로 형성되는지** 에 영향을 주는 힘.

### 15.4 현재 구현과의 gap

현재 코드에서 자기장이 **실현된 적 없음**:

- `findOrCreateScene` (engine.ts): BM25 summary overlap > 0.3 으로 scene 결정. edge · field · decay 무관.
- `sceneAdj`: 이미 만들어진 scene 사이의 사후 Jaccard. field 가 아닌 post-hoc 측정.
- 기존 `streetAdj` (deprecated): LPA discrete community. Soft field 아님.
- 이번 세션의 `scenePropagation` (off default): scene-to-scene 이지 node-edge field 가 아님.

즉 "자기장" 이란 이름이 코드 여기저기 있었지만, 진짜 field mechanism 은 **아직 구현된 적 없다**.

### 15.5 구현 아이디어 (미구현 · 다음 세션 이후)

```
Step 1: Edge weight 재정의 — 의미 있는 강도
  · 현재 edge weight 대부분 1.0 or 0.5 (binary-ish)
  · 공유 단어 수 / Jaccard / 공동 retrieval 빈도 등으로 continuous
  · Field 형성의 원자재

Step 2: Field intensity map
  · 각 node V 의 field intensity = Σ (edge_weight × decay^hop)
     across all edges within N hops
  · 강한 edge 여럿 인접 → field 강도 높음
  · 외진 node (약한 edge 만) → field 낮음

Step 3: Scene = field 의 local high-intensity zone
  · Field intensity 가 threshold 이상인 연결된 node 집합
  · 또는 watershed-like algorithm 으로 경계 탐지
  · Peak 주변 = scene 중심

Step 4: Shard ingest 시 scene 편입 로직 변경
  · 현재: BM25 summary match > 0.3
  · 새: shard 의 node 들이 기존 field map 의 어느 zone 에 속하는지 계산
  · 가장 강한 field zone = 소속 scene. 여러 zone 걸치면 multi-membership.
```

### 15.6 자기장과 scene · street 의 위계 (재정리)

```
node graph (edge 강도 있음) 존재
  ↓
  (자기장 = edge 강도로부터 발생하는 field effect)
  ↓
  node 들이 field 강도 따라 cluster 형성
  ↓
scene = field intensity 높은 영역
  ↓
  (scene 간 관계 = adjacency, post-hoc 측정)
```

**street 개념은 이 frame 에서 재배치 필요.** 자기장 = field force, street = flow line (field intensity 의 ridge? geodesic?) — 아직 설계 미정.

### 15.7 이 세션의 결론

이 세션은 자기장의 **정확한 개념을 잡는 데 도달**. 지금까지의 H2 (propagation) 실패 분석은 "자기장 = propagation" 오해 하에 검증한 것이라 **자기장 자체의 기각이 아님**.

### 15.8 F1 Pilot 결과 (`study-field-pilot.ts` · 2026-04-18 세션 끝)

IDF 가중 edge + weighted LPA 로 field community 형성 시도:

```
결과: communities 4 개 (sizes: 1775, 2, 1, 1)
largest: 3558 nodes 중 1775 (50%) — 여전히 한 덩이
```

**F1 실패 원인:**
- Hub community 의 top tokens 가 여전히 일상 단어 (tips · trip · bike · consider, DF 47-114)
- IDF 가중이 있지만 conversational vocab universe 가 작아서 bridge 못 끊음
- BM25 scene 22 개가 field community 1 개 안에 전부 포함 — **field 가 BM25 보다 더 coarse**
- Singleton 들만 의미 있음 (domain-specific vocab: medications, 특수 용어)

**진단:** 자기장 개념은 맞지만 **현재 DOSI infrastructure 로는 원자재 부족**.
- Node label (60자 키워드) 이 discrimination 약함
- Cross-shard edge (word overlap) 가 conversational filler 에 오염
- Weighted LPA / IDF 조합으로도 극복 못 함

**Phase IV 재설계 필요 경로:**

| 방향 | 난이도 | 예상 효과 |
|---|---|---|
| A. Shard-pair embedding similarity edges (Mac · sharp 필요) | 중 | 가장 유망 |
| B. Strict token filtering (MAX_DF 20%) | 낮 | 중간 |
| C. Louvain with resolution parameter | 중 | 중간 |
| D. Co-retrieval edge (H1 usage tracking 선작업) | 높 | 최고 |

**결론:** 자기장 구현은 "불가능" 은 아니지만, **현재 방식으로는 실현 안 됨**. Phase III citation 완료 후 Phase IV 에서 embedding-based edge (방향 A) 로 재시도 가치 있음. BM25 scene 이 conversational data 에서는 실용적 baseline 으로 유지.

**F1 결과의 역설:**
BM25 scene 이 **이 데이터 유형에서는 가장 field-like 한 분해** 를 제공함. query + content token overlap 이 node-level edge overlap 보다 topically 더 정확한 proximity signal 이었음. 자기장이 성공하려면 **의미 공간 직접 접근 (embedding)** 이 필수.

---

## 16. Phase III v1.0 — Citation System + Query Rewriting stub (2026-04-18)

이 절은 2026-04-18 Phase III 세션의 결과를 기록한다. v1.0 은 **citation 중심 차별화** + query rewriting opt-in stub 의 두 트랙.

### 16.1 Citation 시스템 (default ON)

**왜 지금:** scene = scope filter 정체성이 §14.5 에서 확정된 위에서, "어느 scene 의 어느 shard 에서 답이 왔는가" 를 명시적으로 주소화. MOIM 차별화 축. 성능 변화 0 (retrieval 파이프라인 동일), 가치는 답변 투명성 + deep-dive 인터페이스.

**타입 (types.ts):**
```ts
interface SceneCitation {
  sceneMarker: number;         // scene#N, N=1..K
  sceneId: string;             // 내부 UUID — MCP JSON payload 용, prompt 노출 금지
  sceneSummary: string;        // 자연어, 노출 OK
  domain?: string;             // 시, 노출 OK
  districtId?: string;         // 구 (B1 격하 — citation label 전용, retrieval 영향 0)
  reason: 'seed' | 'query_match' | 'adjacent';
  shards: Array<{
    shardMarker: number;       // scene#N:shard#M, M=1..L
    shardId: string;
    preview: string;           // 100자
    createdAt: number;
    score: number;
  }>;
}
```

`ResolvedContext.citations?: SceneCitation[]` 로 노출. `ScenePromptInternal` 에도 citations + `shardMarkerByShardId: Map<string, string>` 전달.

**marker 배정 규칙:**
- scene#N: `highResShards` 에서 shard 의 anchor scene 이 처음 등장한 순서. 1 부터.
- scene#N:shard#M: 같은 scene 내부에서 highResShards 등장 순서. 1 부터.
- Shard 가 multi-scene anchored 인 경우는 가장 처음 등장한 scene 에만 귀속 (marker 충돌 방지). multi-membership UI 는 v1.1.
- Reason: scene id ∈ `seedSceneSet` (seedCandidates top-10 anchor) → 'seed'. 그 외 γ scope 에 들어오면 'query_match'. propagation 은 default off 이므로 'adjacent' 는 미사용.

**R-I3 경계:**
- Prompt 에는 **marker (N:M) 만** 노출. UUID 는 `assertNoInternalIds` 가 이미 차단.
- MCP JSON payload 에는 `sceneId`/`shardId` 포함 — caller (agent / 테스트) 가 `cite_memory` 후속 호출에 사용.
- LLM 답변에서 "[scene#2:shard#1] 에 따르면…" 형태 재인용 권장. "인용 색인" 블록 이 사용 가능성을 명시.

**prompt 포맷 변화:**
```
### 관련 기억
- [scene#1:shard#1 · 방금] 치앙마이 자전거 사고 시 Lanna Hospital 이…
- [scene#1:shard#2 · 방금] 치앙마이 자전거 투어 — 도이수텝까지…

### 인용 색인
답변 시 근거 shard 를 [scene#N:shard#M] 형식으로 표시 가능.
- **scene#1** · health — 치앙마이 자전거 대여 (shards: 3)
```

배경 맥락 (low-res) 은 citation 에서 제외 — summary 만 보유해 원문 인용 불가. v1.1 에서 scene-level only citation 을 low-res 에도 확장 검토.

### 16.2 `cite_memory` MCP tool

새 도구 추가. input/output:

| Input | Output |
|---|---|
| `shard_id` | `shard.content` (full) + anchorSceneIds + query + createdAt + consolidated |
| `scene_id` | `scene.summary` + `sceneShards[]` (200자 preview · max_shards) |
| 둘 다 | shard + scene 모두 (교차 확인) |

호출 흐름: LLM 이 `resolve_context` 응답의 `citations[].shards[].shardId` 를 보고 `cite_memory` 로 full content 조회 → hallucination 방지. 답변에 **인용 표시된 원문 그대로** 인용 가능.

B1 DistrictUnit 격하 반영: `cite_memory` 도 districtId 를 노출하되 retrieval 에는 영향 없음. `citations[].districtId` 는 scene 의 member shard 들이 속한 DistrictUnit 중 최빈 1 개 (현재는 B1 기본값 'off' 라 대부분 undefined).

### 16.3 Query Rewriting stub (default OFF)

**왜 함께:** BM25 fundamental miss 4 Q (§14.4) 해결 후보 1 순위. Citation 과 독립 직교 개선축. v1.0 에서는 interface + heuristic stub 만, LLM 구현은 Phase III.5.

**파일:** `src/query-rewriter.ts`.

**`QueryRewriter` interface:**
```ts
interface QueryRewriter {
  readonly name: string;
  rewrite(query: string): Promise<string[]>;   // index 0 = 원본 보장
}
```

**3 가지 rewriter:**
- `identityRewriter` (default): 원본만 반환.
- `heuristicRewriter`: 한국어 조사 제거 + 최소 synonym 테이블 (치앙마이→chiang mai, 자전거→cycling 등). variant cap 3.
- `llmRewriter`: 현재는 heuristic 으로 fallback. Phase III.5 에서 Haiku 1-shot expand 구현 예정.

**env:** `DOSI_QUERY_REWRITE=off|heuristic|llm` (default `off`).

**통합 지점:** `engine.resolveContext` 의 ① Shard 직접 검색 단계.
```
queries = await queryRewriter.rewrite(query)
seedCandidates = queries.length <= 1
  ? searchShardsOnly(query, topK*3)
  : searchShardsOnlyMulti(queries, topK*3)   // shardId 기준 점수 max, 비원본은 0.7 decay
```

γ scope rerank 는 변경 없음 — scope 확장이 자연스럽게 citation 결과에도 반영. 원본 query 는 full weight 유지, variant 만 0.7 감쇠 — noise 상한 관리.

**상태:** 검증 미완. Mac 에서 60Q QA ablation 으로 heuristic variant 효과 측정 필요 (Phase III.5).

### 16.4 Smoke test (sandbox)

`src/test-citation-smoke.ts` 로 다음 검증:

| # | 검증 | 결과 |
|---|---|---|
| 1 | scenes 형성 | ✅ 6 scenes (치앙마이 3-shard cluster + singletons) |
| 2 | citations 채워짐 | ✅ "치앙마이 자전거" → scene#1 [seed] 3 shards |
| 3 | [scene#N:shard#M] 마커 삽입 | ✅ |
| 4 | "인용 색인" 블록 포함 | ✅ |
| 5 | 다중 scene 시 marker 증가 | ✅ "무릎 통증" → scene#1,#2,#3 |
| 6 | marker 일관성 (sceneId → N unique) | ✅ |
| 7 | cite_memory 호환 (shardId lookup) | ✅ |
| 8 | R-I 경계 (UUID 누설 없음) | ✅ |
| 9 | Query rewriter heuristic | ✅ "치앙마이의 자전거" → 3 variants |

전제 조건: bulk mode 필수. 개별 `storeMemoryChunked` 는 parentShardIds=recent 3 체인으로 dagDescendants 인플레 → consolidated=true 폭증 → highResShards=0 (HANDOFF §8 Part A #3).

### 16.5 V3 prompt layout — scene-grouped shards (2026-04-18)

NEXT-SESSION-PROMPT §2.A 의 MOIM handoff format 재논의 항목 구현. default opt-in.

**동기:** scene = scope filter 정체성 (§14.5) 이 확정된 뒤, prompt 구조도 scene 중심으로 정렬하면 LLM 이 scene 경계를 더 명확히 인지할 가능성. §2.A 에 기록된 변형 비교표:

| 변형 | 형식 | 상태 |
|---|---|---|
| V1 (current default) | 전체 shards bullet 평평 + `[scene#N:shard#M]` inline | ✅ Phase III v1.0 기본 |
| V2 (scene digest only) | scene summary 만 — 원문 제거 | ❌ 기각 (V4 anchor 실패 2026-04-18, −62pp) |
| **V3** (default 2026-04-20) | scene 헤더 `#### [scene#N] summary · domain` + 그 아래 `[shard#M · age]`. street citation 이면 내부 cluster 별 `##### A./B.` 서브그룹 | ✅ 60Q QA 에서 P0 대비 Bin +8.4pp / Halluc −15pp / Missing −22pp (#41 2026-04-20) |

**구현:**
- `RenderOptions.layout: 'flat' | 'scene-grouped'` (prompt-renderer.ts).
- `DOSI_PROMPT_LAYOUT` env 로 override 가능. **default `scene-grouped`** (2026-04-20 #41 채택).
- `DOSI_CITATION_GROUP` env 로 citation 축 override 가능. **default `scene`** (2026-04-24 · S5 halo regression 으로 `street` 에서 롤백).
- P2-S6-F (#40): street citation 내 v1 cluster 서브그룹 렌더링 — 같은 street 안에 여러 토픽 (예: "선물 정리" + "카라멜 베이킹") 이 섞일 때 `##### A./B.` 서브헤더로 분리. 이 rendering fix 로 cg=street 의 Halluc 회귀가 −3.3pp 로 역전됨.
- V3 에서는 citation 순서 (sceneMarker 오름) 를 scene 섹션 순서로 사용. Shard marker 가 scene 헤더 하위에서 `[shard#M]` 로 축약 (scene 은 헤더가 표시).
- Multi-scene anchor 로 citation 에서 누락된 high-res shard 는 "#### 부가 맥락 (non-primary scene)" 블록에 fallback 렌더 — 원문 소실 방지.
- 인용 색인 블록은 두 layout 공유 — `[scene#N:shard#M]` 재인용 지침 유지.

**출력 차이 (같은 shards):**
```
V1 (flat):
  ### 관련 기억
  - [scene#1:shard#1 · 방금] 마라톤 훈련 중 무릎 통증 재발 — …
  - [scene#2:shard#1 · 방금] 무릎 통증은 PT 에서 IT band tightness …

V3 (scene-grouped):
  ### 관련 기억 (scene 그룹)
  #### [scene#1] 마라톤 무릎 통증 · general
  - [shard#1 · 방금] 마라톤 훈련 중 무릎 통증 재발 — …
  #### [scene#2] 무릎 통증 PT · general
  - [shard#1 · 방금] 무릎 통증은 PT 에서 IT band tightness …
```

**검증 (smoke):** 7/7 통과 — V1/V3 각 layout 의 marker pattern 감지, citation payload layout 독립, R-I UUID 누설 없음, env 전환 확인 (`engine.promptLayout=scene-grouped`).

**Mac 60Q QA ablation 실측 (2026-04-18T18:20, 300 trial, $1.68, 17분):**

| 지표 | V1 (P2_beta) | **V3 (P2_beta_v3)** | Δ |
|---|---:|---:|---:|
| Binary Acc | 36.7% | **38.3%** | **+1.7pp** ⬆ |
| Graded Mean | 1.13 | **1.22** | **+0.09** ⬆ |
| Hallucination | 16.7% | **15.0%** | **−1.7pp** ⬆ |
| Missing Fact | 36.7% | **33.3%** | **−3.3pp** ⬆ |
| Avg In tokens | 4278 | 4319 | +41 (+0.96%) |

**4/4 지표 모두 V3 우위. Token overhead 1% 미만 (내부 cap 자연 clip).**

추정 원리: scene 헤더가 LLM 에게 "scene 경계 + 맥락 단위" 를 명시 → 다른 scene shard 혼재 감소 (halluc −), scene 응집 근거 누락 방지 (missing −), 위 두 효과 합산 (binary +).

**Phase II Gamma 와 독립 성과:** 이 실험은 `hf=all` (default) 에서 수행. V3 만으로 `hf=gamma::P2_beta` 의 Binary 38.3% 수준 달성 + Halluc 더 낮음 (15.0 vs 16.7). γ (retrieval rank-1) 와 V3 (prompt layout) 효과는 직교 — 합치면 중첩 기대.

**후속 (Phase III.5):**
- `hf=gamma::P2_beta_v3` 조합 실험 — γ + V3 중첩 효과 측정
- 500Q 로 스케일 확장 — non-determinism 제거 후 재현성 확인
- Multi-seed 3회 평균으로 ±2pp 범위 밖 유의성 검정

### 16.6 최적화 pass (2026-04-18 Phase III 말미)

코드 리뷰에서 확인된 낭비 제거. 단위실험 분기는 보존, default 동작 수치 불변.

**P1 · rerank 축 4 pre-aggregate (engine.ts 1490-1540)**
- 변경 전: `candidateShards.map` 안에서 `candidateShards` 재순회 + `anchorSceneIds.includes()` → O(N²·M).
- 변경 후: 순회 진입 전 `sceneCandidateCount: Map<sceneId, count>` 사전 집계. lookup 시 self 제외 (count - 1) 로 보정 → O(N + M).
- 출력 수치 동일 (smoke 점수 1.180/1.138/1.100 그대로).

**P2 · anomaly TTL cache (engine.ts 이어지는 field + computeAnomalies)**
- 변경 전: 매 쿼리 모든 scene × shard 스캔 (24h 내 shard 카운트). O(Σ scene.shardIds).
- 변경 후: `_anomalyCache` + TTL 30s. `invalidateAnomalyCache()` 를 `storeMemory` / `storeMemoryChunked` 끝에서 호출 → 새 shard 도착 시 즉시 재계산, burst 내에선 캐시 hit.
- TTL 30s: 시간 window (24h) 이동은 1 hour 단위로 의미 있는 변화 → 30s 는 안전 상한.
- R-I 영향 없음 (anomaly 는 UX hint 만 영향).

**P3 · env 노출 (engine.ts field)**
- `DOSI_TOKEN_BUDGET` (default 4000): scene prompt 토큰 예산 — (다) Pilot 튜닝.
- `DOSI_HIGH_RES_MAX` (default 1200): 고해상도 shard 자 수 — Pilot 에서 300→1200 상향됨.
- `DOSI_LOW_RES_MAX` (default 200): 저해상도 summary — Phase 1 cleanup 에서 80→200.
- `DOSI_QUERY_REWRITE_DECAY` (default 0.7): non-original variant 감쇠. Phase III.5 QA ablation sweep 예정 (0.5 · 0.7 · 1.0).

**검증:** citation smoke test 9/9 통과, default 점수 이전 세션과 동일, env 조작 시 파라미터 전환 확인.

**건들지 않은 부분:**
- 단위실험 분기 (handoffMode='all'/'anchor'/'beta', propagation '1hop'/'2hop', districtMode 'similarity'/'urban_plan') — 모두 보존.
- γ default / Jaccard 0.10 / propagation off / districtMode off — 전부 유지.
- dagDescendants 매 쿼리 전수 sort (E2/E6) — incremental 캐시는 addShard 계약 수정 필요, Phase IV+ 과제로 연기.
- `sceneById` 이중 생성 (D1) — propagation=on + γ 조합에서만 발생, default 경로 무관.
- `candidateShards` 3-pass 순회 (D2) — 가독성 유지 선택.

### 16.7 v1.0 버전업 체크리스트

```
★ 완료
  - ResolvedContext.citations 타입
  - resolveContext 에서 citation 채움
  - prompt-renderer [scene#N:shard#M] 마커 + 인용 색인
  - cite_memory MCP tool
  - QueryRewriter interface + identity/heuristic stub
  - engine 통합 (searchShardsOnlyMulti)
  - V3 prompt layout (scene-grouped · 2026-04-20 #41 default 채택 · DOSI_PROMPT_LAYOUT=flat 으로 V1 복귀 가능)
  - 최적화 pass: P1 rerank 축 4, P2 anomaly cache, P3 env 노출
  - sandbox smoke test × 2 (citation + V3 layout)

▲ 후속 세션 (Phase III.5)
  - Mac 60Q QA ablation: heuristic rewriter ON vs OFF (4 Q structural miss 해결 여부)
  - Mac 60Q QA ablation: V1 vs V3 prompt layout × P2β harness
  - LLM rewriter 실구현 (Haiku 1-shot)
  - DistrictUnit citation 값 실증 (districtMode='similarity' 에서 citation payload 노출 확인)
  - dagDescendants incremental cache (E2/E6)

▼ v1.1 이후
  - Multi-scene anchored shard 를 복수 marker (scene#2:shard#1, scene#5:shard#3) 노출
  - Low-res shard 의 scene-level citation 포함
  - Scene 에 domain 정식 필드 (현재는 shardToDomain 매핑 간접 조회)
```

---

## 17. Stage 1 (C) · Embedding backbone 상향 (2026-04-19)

DOSI 공간체계의 **seed 품질 = retrieval ceiling** 이라는 진단 (CROSS-SESSION-NOTE §A:
"BM25 이미 hit@5 90%, DOSI 구조 기여 +0~1.7pp") 을 해소하기 위한 1차 개입.

### 17.1 배경 — 왜 embedding 상향인가

Phase II γ 검증 이후 남은 제약:
- hit@5 천장 ~90% (BM25 + MiniLM 하이브리드의 상한)
- DOSI 공간체계 (scene scope + γ rerank) 가 기여할 수 있는 여지 제한적
- CROSS-SESSION-NOTE §B "4 Q structural miss — seed 가 엉뚱한 scene 감지" 영구 unreachable

Stage 1 의 가설: **embedding backbone 을 현대 모델 (BGE 계열, 2023+) 로 올리면 seed 정확도가 대폭 상승**하여 상한 자체가 올라감. 동시에 Phase IV (§15.8) 의 "F1 pilot 실패 = embedding 원재료 부족" 도 해소.

### 17.2 구현

`src/embedding.ts`:
- `DEFAULT_MODEL` = `Xenova/bge-large-en-v1.5` (2023 · 1024 dim)
- `FALLBACK_MODEL` = `Xenova/all-MiniLM-L6-v2` (2021 · 384 dim)
- env `DOSI_EMBEDDING_MODEL` 로 선택 가능
- 모델 로드 실패 시 자동 fallback
- `getActiveEmbeddingModel()` 디버그 helper

### 17.3 실측 결과 (Mac 60Q LongMemEval oracle_50, 2026-04-19)

| 모델 | dim | hit@1 | hit@3 | hit@5 | MRR | Recall |
|---|---:|---:|---:|---:|---:|---:|
| MiniLM-L6-v2 (baseline) | 384 | 70.0% | 86.7% | 88.3% | 0.774 | 77.8% |
| BGE-base-en-v1.5 | 768 | **80.0%** | 85.0% | 88.3% | **0.830** | **82.4%** |
| **BGE-large-en-v1.5** (new default) | 1024 | **81.7%** | **88.3%** | **91.7%** | **0.848** | **86.1%** |

**BGE-large vs MiniLM Δ:** hit@1 **+11.7pp**, hit@5 **+3.4pp**, MRR **+0.074**, Recall **+8.3pp**.

**hit@5 천장 90% 돌파 (→ 91.7%)** — CROSS-SESSION-NOTE §A 의 constraint 해소.

### 17.4 예상외 발견 — γ handoff 역전

Phase II 에서 `hf=gamma default` 는 MiniLM 환경 기준 rank-1 개선 (+1.7pp hit@1). 그러나 BGE 환경에서는 역전:

| 모델 | all hit@1 | gamma hit@1 | γ 효과 |
|---|---:|---:|---:|
| MiniLM (Phase II) | 70.0% | 71.7% | **+1.7pp** |
| BGE-base | 80.0% | 76.7% | **−3.3pp** |
| BGE-large | 81.7% | 80.0% | **−1.7pp** |

**해석 (가설):**
- BGE seed 가 이미 정확하여 `scene scope filter` 가 오히려 유용 shard 를 배제
- 또는 `5-axis rerank` bonus 가 새로운 score 분포에서 과도 개입
- 또는 scene 형성 (BM25 overlap 0.3) 이 BGE 기반 semantic 과 mismatch

**결론:** Phase II 의 `γ default` 결정은 **MiniLM 전제**. BGE 환경에서는 재검증 필요. 현재 code default 는 `γ` 유지 (Phase III.5 에서 QA ablation 으로 LLM downstream 효과 확인 후 최종 결정).

### 17.5 Phase IV 재시도 조건 충족

§15.8 F1 pilot 실패 원인 = "BGE 가중 + weighted LPA 로 부족, embedding similarity edge 필요". BGE-large 로 seed 품질 확보 → embedding-based shard similarity 로 scene formation (Louvain · weighted community detection) 재시도 가능. 다음 세션 우선순위.

### 17.6 SaaS 목표 도달도

| 단계 | hit@5 | 현재 | 상태 |
|---|---:|---:|---|
| Tier 1 목표 | 90%+ | 91.7% (BGE-large) | ✅ 달성 |
| Tier 2 목표 (SaaS 경쟁력) | 92-94% | 91.7% | 🟢 근접 |
| Tier 3 목표 | 94%+ | — | 🟡 reranker / Phase IV / HyDE |

---

## 개발규칙 (Development Rules)

이 절은 DOSI 개발 중 수차례 실수를 거쳐 확립된 불변 규칙이다. 새 세션에서 코드 수정 전에 반드시 확인할 것.

### 절대 원칙

1. **Shard = 추론의 직접 표면.** 검색, 매칭, 결과 반환 모두 shard 단위. shard는 "하나의 질문/명령 + 그에 대한 한번의 결과"이다. 세션 전체가 아님.
2. **Node = 공간체계 최하단 인프라.** 추론 경로에 node를 직접 넣으면 매핑 오류와 성능 하락이 발생한다. node는 주소 산출/거리 발견/자기장 전파 등 공간 인프라에만 사용.
3. **공간 = 보너스(힌트)만.** 공간 정보를 필터(마이너스)로 쓰면 항상 성능 하락. base 점수를 절대 깎지 않는다. coherence re-rank은 보너스만 부여.
4. **구조를 바꾸지 마.** 기존 파이프라인 구조 안에서 처리. 부족한 부분은 기존 루트에 배선을 추가하는 방식으로 해결.

### MUNGI에서 계승한 R-I 규칙

MUNGI `src/lib/response-validator.ts`에 정의된 핵심정체성 규칙(R-I) 중 DOSI 엔진에도 적용되는 것:

| 규칙 | 내용 | DOSI 적용 |
|------|------|-----------|
| R-I2 (비개입) | AI가 사용자 결정에 개입하지 않음 | MCP 응답은 맥락 제공만, 판단 삽입 금지 |
| R-I3 (내부용어 비노출) | 내부 시스템 용어를 사용자에게 노출하지 않음 | resolve_context 반환에 node ID, street ID 등 내부 식별자 비노출 |
| R-I9/R-I10 (주소 비노출) | 공간 주소체계를 사용자에게 직접 노출하지 않음 | 시·구·동·거리 주소는 내부 힌트로만 사용 |
| R-I11 (baseline) | baseline 기반 행동: 일상적 맥락에서 과잉 반응하지 않음 | anomaly 감지는 충분한 편차가 있을 때만 발동 |

### 코딩 규칙

- **storeMemoryChunked가 기본 경로.** storeMemory(레거시)는 anchor_node_ids를 명시적으로 지정할 때만 사용.
- **scheduleRebuild는 debounce.** 노드/엣지 추가 후 즉시 rebuild하지 않고 scheduleRebuild()로 합산.
- **Cross-shard 엣지**: 라벨 단어 겹침(3자 이상 공통 단어 ≥ 1) 기준. 추후 개선 가능.
- **벤치마크 인제스트도 storeMemoryChunked 경로 사용.** 수동 extractConcepts/addNode 금지.
- **Q번호/R-I 번호 체계**: MUNGI 코드 주석에 산재하는 설계 결정 참조. Q41(응답 검증), Q47(gap 노드), Q52(narrative), Q56(field/flow) 등. 자세한 정의는 `docs/concept/GLOSSARY.md` 참조.
