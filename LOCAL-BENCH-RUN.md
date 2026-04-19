# 로컬 Mac 벤치마크 실행 번들

> 생성: 2026-04-18  
> 용도: storeMemoryChunked 전환 후 실측 수치 확보 (sandbox에서 embedding/시간 제약으로 불가능한 부분).  
> 대응: HANDOFF.md §6-1·§6-2, 기능명세 CP "벤치마크 전환 후 수치 측정 🔴 미완".

---

## 왜 로컬에서 돌려야 하나

| 제약 | 세부 |
|------|------|
| Embedding 불가 (sandbox) | `@xenova/transformers`가 내부적으로 요구하는 nested `sharp`가 `darwin-arm64v8.node`만 제공 → linux-arm64 sandbox에서 `MODULE_NOT_FOUND`. 엔진은 BM25-only로 graceful fallback하나 shard→street 매핑률 저하 (HANDOFF §6-1). |
| 장시간 실행 불가 (sandbox) | bash RPC 호출당 ~45초 제한, 호출 간 프로세스 비영속. 60Q 인제스트조차 완주 불가. |

로컬 macOS에서 두 제약 모두 해소됨.

---

## 사전 확인

```bash
cd ~/Desktop/agent-os/mcp-server
node -v                                 # v20+ 권장
npm install                             # 이미 완료되어 있으면 스킵
npm run build                           # tsc 통과 확인
node -e "require('@xenova/transformers')"  # 에러 없이 로드되어야 함 (embedding 가용)
```

에러 나면 먼저 수정 (로컬 sharp 재빌드: `npm rebuild sharp`).

---

## 실행할 3개 명령

### 1) Retrieval Recall — Pure Shard (baseline)

```bash
npx tsx benchmark/run-benchmark.ts --pure-shard --topk 5
```

- 데이터: `benchmark/data/longmemeval_oracle.json` (500Q 자동 선택)
- 결과 저장: `benchmark/results/bench-<ts>.json` + `.md`
- 예상 소요: 10~20분 (embedding 포함)
- 비교 기준 (2026-04-17 BM25-only): **R@1 32.6% · R@5 59.0% · MRR 0.585**

### 2) Retrieval Recall — Spatial Coherence Re-rank

```bash
npx tsx benchmark/run-benchmark.ts --spatial-rerank --topk 5
```

- 비교 기준 (2026-04-17 BM25-only): **R@1 34.4% · R@5 64.4% · MRR 0.618**
- Scene 포함 Pure 기준: R@1 34.5% · R@5 63.9% · MRR 0.619

### 3) Answer Accuracy — Sample (50Q)

```bash
npx tsx benchmark/run-answer-bench.ts --sample
```

- 데이터: `benchmark/data/longmemeval_oracle_50.json` (실제 60Q)
- 비교 기준 (205Q 기준 이전 측정): **Spatial이 Top-1으로 3개 올림 / 1개 밀어냄 = 순 개선 2개**
- 빠르면 --sample 없이 `oracle_200.json` 또는 full `oracle.json`도 의미있음

---

## 결과 기록 템플릿

아래를 복사해 이번 세션 기록에 채워 넣을 것. 이후 `ARCHITECTURE.md §7` · `HANDOFF.md §5` · `도시/기능명세.md` E1/E2 엔트리와 CP 현황을 현행화.

```
# 벤치마크 실측 — 2026-04-??

환경: macOS, Node v??, embedding ✅/❌

## Pure Shard (500Q)
| 지표 | 기준 (2026-04-17) | 실측 | Δ |
|------|-------------------|------|---|
| R@1  | 32.6% | ?.?% | +?.? |
| R@5  | 59.0% | ?.?% | +?.? |
| MRR  | 0.585 | 0.??? | +0.??? |

## Spatial Rerank (500Q)
| 지표 | 기준 | 실측 | Δ |
|------|------|------|---|
| R@1  | 34.4% | ?.?% | +?.? |
| R@5  | 64.4% | ?.?% | +?.? |
| MRR  | 0.618 | 0.??? | +0.??? |

## Answer Accuracy (--sample, 60Q)
| 조건 | Top-1 | Top-3 | Containment |
|------|-------|-------|-------------|
| Pure    | ?.?% | ?.?% | ?.?% |
| Spatial | ?.?% | ?.?% | ?.?% |
| Δ (Spatial − Pure) | +?.? | +?.? | +?.? |

## shard → street 매핑률
(run-benchmark 콘솔 "공간 구조 재구축" 라인 마지막 값 확인)
- BM25-only 환경에선 11% 전후. embedding 켜진 상태의 % 를 기록.

## 체크
- [ ] storeMemoryChunked 전환 후 R@K, MRR가 기준 ±1%p 이내 → regression 없음
- [ ] embedding 작동 확인 (`[dosi] embedding 인덱스 구축 실패` 로그 없음)
- [ ] shard→street 매핑률 ≥ 30% (embedding 있을 때 기대치)
- [ ] Answer Bench 순 개선 ≥ 0
```

---

## 이번 샌드박스 세션에서 수행한 검증

| 항목 | 결과 |
|------|------|
| 10Q 파이프라인 스모크 (`--data oracle_sample.json --pure-shard`) | ✅ 완주, R@1 56.7% / R@5 73.3% / MRR 0.800 (샘플 10개 한계). |
| `diagnose-spatial.ts` (BM25-only) | ✅ 5/6 통과 (baseline과 동일). spatial rerank 순서 변화 ❌는 소규모 5샤드 한계 — HANDOFF §6-3 예고와 일치. |
| Sharp 의존성 점검 | 최상위 `sharp@0.34.5`는 linux-arm64 OK. `@xenova/transformers/node_modules/sharp@0.32.6`은 darwin-arm64v8 binary만 동봉 → sandbox에서 FAIL (HANDOFF §6-1 예고와 일치). 엔진의 BM25-only fallback 정상 동작 확인. |

즉 **회귀는 없음 (BM25-only 스코프 내)**. 실측 수치 확보만 로컬에서 하면 됨.

---

## 부차 발견 (차기 세션 후보, 기능명세 엔트리 선반영 필요)

### F1 · Scene Prompt 내부 식별자 유출

- **파일**: `src/engine.ts:949`
- **현상**: `buildScenePromptV2` 경로에서 `거리 '${activeStreets[0].street}'에 관련 맥락 ...개 밀집`로 **raw street ID**(예: `dust-1776446579317-vz9a`)가 그대로 보간되어 LLM 입력 프롬프트에 주입됨.
- **위반**: 도시/기능명세.md D1 · "반환에 내부 식별자(node ID, street ID) 비노출 (R-I3, R-I9/10)".
- **권장 처리 순서** (개발수칙 §4 기존 기능 변경 플로우):
  1. 도시/기능명세.md D1 또는 C4 엔트리에 결함 선반영 (Behavioral rule + Q 추가)
  2. 결정: (a) 거리명을 사용자 친화 라벨로 렌더 — 예: "이 거리(동네 이름이 없다면 '무명 거리 N')"  / (b) 프롬프트에선 거리 문구 자체를 생략하고 `spatialHints` 구조화 필드로만 노출  / (c) 주소체계의 시·구·동 이름으로 치환
  3. 코드 패치 → Status: implemented, Last-touched 갱신
- **영향**: R-I 규칙 enforcement가 `response-validator.ts` 없이 **엔진 내부에서** 필요한 경우. MUNGI의 `response-validator.ts` 패턴 이식 여부도 논점.

### F2 · 벤치마크 인제스트 중 `scheduleRebuild` 과빈발 가능성

- **현상**: 500Q 벤치에서 sandbox 로그에 매 세션마다 `embedding 인덱스 구축 중` 반복 → debounce가 세션 간 간격에서 풀리는 듯. 로컬 embedding 환경에선 더 심한 지연 원인 가능.
- **검증 필요**: 로컬 macOS에서 500Q 벤치 시 Phase 1 경과 시간 계측. 너무 길면 debounce 창 확장 또는 벤치 인제스트 끝까지 suppress 후 1회 rebuild 방식 검토.
- **주의**: HANDOFF §6·ARCHITECTURE §9 수정은 개발규칙 §3 cascade 따라 **기능명세 엔트리 → 설계결정 Q → 코드 순서**.

---

## 참고

- 개발수칙 §2 세션 시작 루틴 · §7 검증 체크리스트 준수
- 개발규칙 §3 cascade: 결과 반영 시 **기능명세 → ARCHITECTURE → HANDOFF** 순
- 도시/기능명세.md CP 현황의 "벤치마크 전환 후 수치 측정 🔴 미완" 라인이 갱신 대상
