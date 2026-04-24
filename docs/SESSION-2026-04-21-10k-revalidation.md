# Session 2026-04-21 · 10k Scale Re-Validation

> 이전 세션 (#41) 에서 V3 layout + cg=street 을 production default 로 승격.
> 1k/60Q 에서 Bin +8.4pp / Halluc −15pp / Missing −22pp. 이 세션은 10k
> 스케일에서 동일 구성이 견디는지 재검증.

## 0. 결론 (TL;DR)

**#41 default (cg=street) 는 10k 에서 회귀.** cg=scene 이 10k 에서 더 나음.

- 1k → 10k: P2β_v3 + cg=street 의 Bin 이 **51.7% → 41.7% (−10pp)** 회귀.
- 10k 내부: P2β_v3 + cg=**scene** (45.0%) > P2β_v3 + cg=**street** (41.7%),
  Missing 차이 특히 큼 (28.3% vs 36.7%, Δ=−8.4pp street 불리).
- SE ≈ 6.4pp (N=60) 고려해도 Missing Δ=−8.4pp 는 신호로 충분.
- 원인: **street halo 폭증 2.1 → 37.0 (17x)** — 답이 bloated halo 에 묻힘.

**권고: 10k+ 스케일에서는 default 를 cg=scene 으로 롤백하거나, street Top-K clip /
semantic gate (P2-S6 option C) 를 도입 후 재측정.**

---

## 1. #13 · 10k 재-ingest + 분포 재측정

`test-retrieval-scale.ts --scale 10k --mode keyword` · persist
`/tmp/dosi-scale-10k-keyword-1776710341`.

### 1.1 Ingest 통계

| 지표 | 10k 값 |
|------|--------|
| Target sessions | 640 |
| 실제 선택 | 641 (answer_seed=640, noise=1) |
| 유효 질문 | 323 (answer_session ⊂ subset) |
| 노드 | 11,407 |
| Shards | 641 (1 shard/session, content 4000 char 잘림) |
| 엣지 | 85,574 (buildCrossShardEdges) |
| ingest 완료 | ~30초 (keyword mode, sandbox) |

### 1.2 Old (Louvain) Scene 분포

| 지표 | 값 |
|------|----|
| Scene 수 | 510 |
| Singleton (shardIds=1) | 411 (80.6%) |
| street 할당 | **0 / 510 (0%)** |
| spatialNodeIds (avg / p50 / max) | 22.4 / 19 / 105 |
| summary 길이 | 200 (전부 동일 cap) |
| 상위 scene shards | 최대 5 |

→ Old Louvain scene 은 street 밖. 주소체계 입력 자체가 scene 에 없음.

### 1.3 New Street Scene 분포 (P2-S4)

| 지표 | 1k-keyword (이전) | 10k-keyword | 배율 |
|------|---|---|---|
| Street scenes | 59 | **164** | 2.78x |
| avg core | 20.9 | 69.5 | 3.33x |
| avg halo | 2.1 | **37.0** | **17.6x** 🚨 |
| avg shards | 2.9 | 23.2 | 8.00x |
| Streets | ? | 46 | — |
| Street 인접 | ? | 170 | — |
| Scene-hit@1 | — | 100.0% | — |
| Scene-hit@K=10 | — | 100.0% | — |

**핵심**: 노드 수 1k→10k 증가는 11x 인데, **halo 는 17.6x 팽창**. 이건 context doc
에서 우려한 "street 수가 scale 에서 폭증 → citation block 이 너무 많아지고 LLM
attention 분산" 이 실제로 발생 중. core/shards 는 data 규모에 비해 sub-linear 로
잘 자람 (3.3x, 8x) — halo 만 super-linear.

Scene-hit@1 = 100% 는 "retrieval 은 맞는 street-scene 을 항상 찾음" 을 뜻함. 문제는
intra-scene shard ranking — top shard 가 gold 가 아닌 경우가 많음 (recall@5 = 66.3%
session-level). **Retrieval layer 의 첫-shard 품질이 bottleneck.**

### 1.4 Retrieval 퍼포먼스

4 variants (baseline / sceneOn / sceneOn+anchor / anchor) 323Q · topK=10.

| 지표 | 값 | Bar | 결과 |
|------|----|-----|------|
| recall@1 | 40.9% | — | — |
| recall@5 | **66.3%** | ≥70% | ❌ |
| recall@10 | 74.0% | — | — |
| MRR | 0.522 | — | — |
| p50 retrieve | 7ms | — | ✅ |
| p95 retrieve | 8ms | <500ms | ✅ |
| p99 retrieve | 8ms | — | ✅ |
| peak RSS | 789MB | <2GB | ✅ |

Retrieval latency 및 메모리는 완전 문제없음. recall@5 만 PASS bar (70%) 살짝 아래.

---

## 2. #14 · Variant Divergence (10k)

`diag-variant-divergence.ts --persist ... --sample 50`

**모든 variant 쌍 Jaccard = 1.00 · 4 variants 완전 동일**:

| Layer | 진단 | 근거 |
|-------|------|------|
| A (membership) | ✅ 작동 | retrievedNodes ⊆ activatedClusterNodes 100% |
| B (edge extension) | ❌ **사망** | avg edge-extended 노드 = 0.0 |
| C (spatial) | ❌ **사망** | district/street 분포 variant 간 완전 동일 |

→ **Propagation/handoff 토글이 실효 없음**. Variant 간 retrieval 결과가 완전히
같다는 건 scene 활성화 자체가 variant 무관하게 같다는 의미. #41 개선은 전적으로
rendering-layer (cg axis) fix 였다는 점 재확인됨.

이전 세션 context doc 에서 추정한 3개 원인 중 확정된 것:
- (i) ❌ (rerank 가 BGE 에 눌림) → 아님. 애초에 activated set 자체가 동일
- (ii) ✅ **propagation/handoff 실효 없음**
- (iii) 부분 가능 (벤치 해상도)

---

## 3. #15 · 60Q QA 재측정 (10k baseline)

**60Q × 2 variants (P0, P2_beta_v3) × 2 cg (scene, street) = 240 trials**
Generator: claude-haiku-4-5-20251001 · Judge: claude-sonnet-4-6 · concurrency=8 ·
$1.32 · checkpoint `/tmp/qa-10k-ckpt.jsonl`.

### 3.1 10k 결과

| Retriever · Variant | N | Bin | Graded | Halluc | Missing |
|---|---|---|---|---|---|
| cg=scene :: P0 | 60 | 38.3% | 1.27 | 26.7% | 41.7% |
| **cg=scene :: P2_beta_v3** | 60 | **45.0%** | **1.40** | **15.0%** | **28.3%** |
| cg=street :: P0 | 60 | 38.3% | 1.28 | 23.3% | 38.3% |
| cg=street :: P2_beta_v3 | 60 | 41.7% | 1.27 | 18.3% | 36.7% |

### 3.2 1k (#41) vs 10k 비교

| | 1k P0 | 10k P0 | Δ | 1k P2β_v3+street | 10k P2β_v3+**street** | 10k P2β_v3+**scene** |
|---|---|---|---|---|---|---|
| Bin | 43.3% | 38.3% | −5.0pp | 51.7% | **41.7%** (−10pp) | **45.0%** |
| Graded | 1.28 | 1.27 | −0.01 | 1.50 | 1.27 | 1.40 |
| Halluc | 31.7% | 26.7% | −5.0pp | 16.7% | 18.3% | 15.0% |
| Missing | 41.7% | 41.7% | 0 | 20.0% | **36.7%** | 28.3% |

### 3.3 해석

**P2_beta_v3 layout 자체는 scale 무관하게 P0 대비 우위 유지**:
- Bin Δ(P2β_v3 − P0) at 10k = +6.7pp (cg=scene) / +3.4pp (cg=street)
- Graded +0.13 / −0.01 (cg=street 는 P0 대비 gain 소멸)
- Halluc −11.7pp / −5.0pp
- Missing −13.4pp / −1.6pp

**cg axis 는 10k 에서 반전**:
- 1k 에서 cg=street 이 best 였으나, 10k 에서는 cg=scene 이 Bin·Graded·Halluc·Missing
  모든 축에서 cg=street 을 압도.
- 특히 Missing 차이 (−8.4pp street 불리) 가 halo 팽창 가설과 정량적으로 일치.

**SE**: N=60 → SE ≈ √(p(1−p)/60) ≈ 6.4pp. Bin Δ 3.3pp 는 SE 안이지만, Missing
Δ 8.4pp 는 SE 를 넘는 신호. Graded Δ 0.13 도 유의.

---

## 4. 의사결정

### 4.1 Production default 복귀

**권장: `DOSI_CITATION_GROUP` default 를 10k+ 스케일에서는 `scene` 으로.**

- 1k 전용 default 를 유지하려면 scale-aware default 가 필요. 지금 엔진은 ingest
  스케일을 런타임 플래그로 넘기지 않으므로 단순 롤백이 편함.
- cg=scene 은 1k 에서 측정된 적 없음 (이전 세션은 street 채택). 1k 에서 cg=scene
  이 street 보다 못하다는 과거 가정이 있다면 재측정 필요.

### 4.2 근본 원인 수정 경로 (권장 순)

1. **Street halo Top-K clip** (신규, 가벼움) — halo absorb 상한을 e.g. k=10 으로.
   10k 에서 halo 37 → 10 로 낮아지면 citation bloat 완화. 구현 1~2시간.
2. **P2-S6 option C: semantic gate** — LPA merge 시 BM25 topic overlap 체크.
   Street 경계가 의미적으로 찢어지지 않도록. 구현 반일+.
3. **Street label quality** (TF-IDF 재가중) — LLM 이 street 을 "어디에 답이 있나"
   단서로 못 쓰는 문제 해결. 별개 축.

### 4.3 Variant divergence=0 대응 (별개 축)

Layer B/C 가 완전히 죽어있음. #41 개선이 전적으로 rendering layer 였다는 의미.
P2-S6 option C (semantic gate) 이 retrieval layer fix 에 해당하므로, 위 (2) 가
이것과 묶임.

---

## 5. 재현 커맨드

```bash
# Sandbox 환경 (HTTPS proxy + MITM CA)
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/mitm-proxy-ca.pem
export NODE_OPTIONS='--import ./_proxy-setup.mjs'
source .env.local  # ANTHROPIC_API_KEY

# [1] 10k ingest + retrieval
export DOSI_DOMAIN_INFERENCE=keyword
npx tsx src/test-retrieval-scale.ts --scale 10k --mode keyword \
  --persist /tmp/dosi-scale-10k-keyword-1776710341 --topk 10 --all-variants

# [2] 분포 진단
PERSIST=/tmp/dosi-scale-10k-keyword-1776710341
npx tsx src/diag-scene-distribution.ts --persist $PERSIST --scale 10k
npx tsx src/diag-street-scene-coverage.ts --persist $PERSIST --scale 10k

# [3] variant divergence
npx tsx src/diag-variant-divergence.ts --persist $PERSIST --sample 50 \
  --out benchmark/results/diagnose/variant-divergence-10k.json

# [4] 60Q QA (chunk-resumable via ABLATION_CHECKPOINT)
export ABLATION_ONLY_VARIANTS=P0,P2_beta_v3
export ABLATION_CHECKPOINT=/tmp/qa-10k-ckpt.jsonl
export ABLATION_CONCURRENCY=8
npx tsx benchmark/ablation/run-qa-ablation.ts --sample \
  --citation-group scene,street \
  --gen-model claude-haiku-4-5-20251001 --judge-model claude-sonnet-4-6
```

---

## 6. 건드린 파일 (이 세션)

- `benchmark/ablation/harness.ts` — env-based variant filter + checkpoint + concurrency
  (ABLATION_ONLY_VARIANTS / ABLATION_CHECKPOINT / ABLATION_CONCURRENCY). 기존 API 불변.
- `_proxy-setup.mjs` (신규) — sandbox undici ProxyAgent + MITM CA 설정 preload.
- `_proxy-probe.mjs` (신규) — 프록시 연결 스모크.
- `docs/SESSION-2026-04-21-10k-revalidation.md` (이 문서).

**결과 아티팩트**:
- `benchmark/results/scale/scale-10k-keyword-*-2026-04-20T18-*.json` (4 variants)
- `benchmark/results/ablation/ablation-2026-04-21T01-53-19-346Z.{json,md}`
- `benchmark/results/diagnose/variant-divergence-10k.json`
- `/tmp/qa-10k-ckpt.jsonl` (240 trial checkpoint)

**미커밋**: #28 P2-S5 snapshot commit 은 여전히 pending (이번 세션 변경 포함).
