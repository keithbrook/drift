# Data Appendix — (다) Ablation Pilot Raw Numbers

> 재현 가능성 · 독립 검증용. 본문 (`paper/README.md`) 에서 참조되는 모든 수치의 원천.
> 모든 숫자는 `mcp-server/benchmark/results/ablation/ablation-*.json` 원시 파일에서 집계한 값과 정확히 일치한다.
>
> 생성: 2026-04-18

## 1. Run 메타데이터

| Run tag (UTC) | Generator | Judge | 질문수 | Trials | Trial 합산 (s) | Wall-clock (s) | 총 비용 |
|---|---|---|---|---|---|---|---|
| **04:12** `2026-04-18T04-12-40-828Z` | claude-haiku-4-5-20251001 | claude-sonnet-4-6 | 60 | 240 | 748.7 | 777.6 | $0.8952 |
| **04:41** `2026-04-18T04-41-47-834Z` | claude-haiku-4-5-20251001 | claude-sonnet-4-6 | 60 | 240 | 764.0 | 793.4 | $1.1036 |
| **05:01** `2026-04-18T05-01-07-911Z` | claude-haiku-4-5-20251001 | claude-sonnet-4-6 | 60 | 240 | 792.7 | 823.2 | $1.2586 |

**공통 config**: `topK=5`, `maxContextTokens=4000`, retriever = `alpha_dosi` (DOSI resolveContext + 5-axis rerank). 세 run 모두 같은 LongMemEval oracle sample (60Q · 102 unique sessions) 에서 실행.

**Run 간 차이 (config 진화 타임라인)**:

| 시점 | HIGH_RES_MAX | shard-cap | 비고 |
|---|---|---|---|
| 04:12 | 300 | 적용 중 | P2 token-starved (avg in ≈ 955) |
| 04:41 | 상향 진행 | 부분 해제 | P2 avg in ≈ 2583 |
| 05:01 | 1200 | 제거 | P2 avg in ≈ 3813 — P0 대비 공정 |

## 2. 집계 수치 — 변종별 (세 run 모두)

### 2.1 Run 2026-04-18 04:12 (P2 token-starved)

| Variant | N | Binary Acc | Graded Mean | Hallu | Missing | Avg In | Avg Out | Cost |
|---|---|---|---|---|---|---|---|---|
| alpha_dosi::P0 | 60 | 38.3% | 1.233 | 26.7% | 40.0% | 3073 | 88 | $0.2797 |
| alpha_dosi::P1 | 60 | **43.3%** | **1.367** | 21.7% | 31.7% | 3220 | 90 | $0.2832 |
| alpha_dosi::P2_alpha | 60 | 30.0% | 0.933 | 16.7% | 40.0% | **955** | 104 | $0.1635 |
| alpha_dosi::P2_beta | 60 | 28.3% | 0.950 | 16.7% | 45.0% | **979** | 103 | $0.1689 |

### 2.2 Run 2026-04-18 04:41 (transitional)

| Variant | N | Binary Acc | Graded Mean | Hallu | Missing | Avg In | Avg Out | Cost |
|---|---|---|---|---|---|---|---|---|
| alpha_dosi::P0 | 60 | 38.3% | 1.233 | 30.0% | 41.7% | 3073 | 87 | $0.2813 |
| alpha_dosi::P1 | 60 | **41.7%** | **1.317** | 23.3% | 33.3% | 3220 | 90 | $0.2847 |
| alpha_dosi::P2_alpha | 60 | 41.7% | 1.233 | **16.7%** | 31.7% | 2583 | 115 | $0.2638 |
| alpha_dosi::P2_beta | 60 | 36.7% | 1.117 | 20.0% | 38.3% | 2607 | 119 | $0.2738 |

### 2.3 Run 2026-04-18 05:01 (fair tokens)

| Variant | N | Binary Acc | Graded Mean | Hallu | Missing | Avg In | Avg Out | Cost |
|---|---|---|---|---|---|---|---|---|
| alpha_dosi::P0 | 60 | 38.3% | 1.233 | 25.0% | 40.0% | 3073 | 88 | $0.2818 |
| alpha_dosi::P1 | 60 | **41.7%** | **1.333** | 25.0% | 35.0% | 3220 | 92 | $0.2884 |
| alpha_dosi::P2_alpha | 60 | 41.7% | 1.283 | **15.0%** | 33.3% | **3813** | 120 | $0.3428 |
| alpha_dosi::P2_beta | 60 | 40.0% | 1.267 | 15.0% | 35.0% | 3837 | 120 | $0.3456 |

## 3. 주 Δ 비교

### 3.1 P1 − P0 (scene summary 한 줄의 기여)

| Run | ΔBinary | ΔGraded | ΔHallu | ΔMissing | 추가 토큰 (avg in) |
|---|---|---|---|---|---|
| 04:12 | **+5.0 %p** | **+0.134** | −5.0 %p | −8.3 %p | +147 |
| 04:41 | +3.3 %p | +0.084 | −6.7 %p | −8.4 %p | +147 |
| 05:01 | +3.3 %p | +0.100 | 0.0 %p | −5.0 %p | +147 |

세 run 모두에서 Binary / Graded / Missing 개선. Hallucination 은 두 run 에서 감소, 한 run 에서 변화 없음.

### 3.2 P2α − P0 (구조화된 context 전체)

| Run | ΔBinary | ΔGraded | ΔHallu | ΔMissing | 토큰 비율 (P2α/P0) |
|---|---|---|---|---|---|
| 04:12 † | −8.3 %p | −0.300 | −10.0 %p | 0.0 %p | 0.31 |
| 04:41 | +3.3 %p | 0.000 | **−13.3 %p** | −10.0 %p | 0.84 |
| 05:01 | +3.3 %p | +0.050 | **−10.0 %p** | −6.7 %p | 1.24 |

† token-starved.

공정 토큰 기준 두 run 에서 accuracy 는 P0 와 비슷하거나 미세 우위, **hallucination 은 10~13 %p 감소**.

### 3.3 P2β − P2α (spatial naming 노출의 영향)

| Run | ΔBinary | ΔGraded | ΔHallu | ΔMissing |
|---|---|---|---|---|
| 04:12 | −1.7 %p | +0.017 | 0.0 %p | +5.0 %p |
| 04:41 | −5.0 %p | −0.116 | +3.3 %p | +6.7 %p |
| 05:01 | −1.7 %p | −0.016 | 0.0 %p | +1.7 %p |

세 run 중 두 run 에서 β 가 α 보다 낮음. 효과 크기 작음 (60Q 표본).

## 4. 질문 유형별 Graded mean (05:01 fair-token run)

| Question type | N | P0 | P1 | P2α | P2β |
|---|---|---|---|---|---|
| knowledge-update | 10 | 0.90 | 0.90 | **1.20** | 1.20 |
| multi-session | 10 | 0.60 | 0.60 | **1.30** | 1.10 |
| single-session-assistant | 10 | **3.00** | 2.90 | 1.20 | 1.50 |
| single-session-preference | 10 | 0.40 | 0.60 | **1.40** | 1.40 |
| single-session-user | 10 | 1.90 | **2.10** | 0.60 | 0.60 |
| temporal-reasoning | 10 | 0.60 | 0.90 | **2.00** | 1.80 |

**해석**. 유형별로 승자가 뚜렷이 갈린다. **multi-session · temporal-reasoning · preference · knowledge-update** 에서는 P2α (구조화된 context) 가 P0/P1 을 크게 앞선다 — 여러 세션을 엮거나 시간 축을 따라가는 질문에서 structured memory 의 기여가 두드러진다. 반대로 **single-session-assistant** (답이 AI 의 과거 응답에 있는 유형) 에서는 verbatim 원문 (P0/P1, score 3.00) 이 결정적으로 유리하다 — P2 가 원문을 요약하면서 원문 그대로의 문구를 잃는다. **single-session-user** 에서도 verbatim 이 약간 우세 (P1: 2.10). 이 분기 패턴은 "모든 질문 유형에 하나의 prompt 조립이 최적" 이라는 가정을 기각하며, adaptive prompt routing 의 설계 공간을 열어준다.

04:41 · 04:12 run 에서도 유형별 분기 패턴은 동일한 방향을 보였다 (04:12 run 의 P2 수치는 token-starved 로 일괄 낮음).

### 4.1 04:41 run (transitional)

| Question type | N | P0 | P1 | P2α | P2β |
|---|---|---|---|---|---|
| knowledge-update | 10 | 0.90 | 0.90 | 1.20 | 1.20 |
| multi-session | 10 | 0.70 | 0.60 | 1.00 | 1.00 |
| single-session-assistant | 10 | 3.00 | 2.70 | 1.50 | 1.20 |
| single-session-preference | 10 | 0.30 | 0.50 | 1.30 | 1.20 |
| single-session-user | 10 | 1.90 | 2.00 | 0.60 | 0.60 |
| temporal-reasoning | 10 | 0.60 | 1.20 | 1.80 | 1.50 |

### 4.2 04:12 run (P2 token-starved — 참고용)

| Question type | N | P0 | P1 | P2α | P2β |
|---|---|---|---|---|---|
| knowledge-update | 10 | 0.90 | 0.90 | 0.90 | 0.90 |
| multi-session | 10 | 0.70 | 0.60 | 1.00 | 1.20 |
| single-session-assistant | 10 | 3.00 | 2.90 | 0.30 | 0.30 |
| single-session-preference | 10 | 0.30 | 0.50 | 1.30 | 1.20 |
| single-session-user | 10 | 1.90 | 2.10 | 0.60 | 0.60 |
| temporal-reasoning | 10 | 0.60 | 1.20 | 1.50 | 1.50 |

## 5. Layer 1 / Layer 2 판정 비중

Judge 는 2-layer 구조 (§3.3 README 참조). Layer 1 이 무료로 처리한 비율과 Layer 2 LLM grader 로 넘어간 비율.

| Run | Layer 1 (무료) | Layer 2 (LLM) | Layer 2 / trial 평균 비용 |
|---|---|---|---|
| 04:12 | ≈ 51% | ≈ 49% | ≈ $0.0011 |
| 04:41 | ≈ 51% | ≈ 49% | ≈ $0.0012 |
| 05:01 | ≈ 50% | ≈ 50% | ≈ $0.0014 |

(정확한 비율은 trial JSON 의 `verdict.layer` 필드 집계로 재확인. Layer 1 비중은 retrieval 품질·질문 난이도에 따라 ±5%p 범위 변동 가능.)

## 6. 원시 JSON 파일 경로

| Run | JSON |
|---|---|
| 04:12 | `benchmark/results/ablation/ablation-2026-04-18T04-12-40-828Z.json` |
| 04:41 | `benchmark/results/ablation/ablation-2026-04-18T04-41-47-834Z.json` |
| 05:01 | `benchmark/results/ablation/ablation-2026-04-18T05-01-07-911Z.json` |

각 JSON 은 240 개 trial-level record 를 포함한다. Trial 의 필드 스키마는 `benchmark/ablation/types.ts` 의 `TrialResult` 참조.

## 7. Mock / dry-run 제외

`Generator: mock` 으로 기록된 세 run (2026-04-17T20:15, 2026-04-18T01:15, 01:46, 02:16, 03:11, 03:46, 05:26) 은 파이프라인 검증용 dry-run 으로, 수치 해석에서 모두 제외된다. 이들은 judge call 만 실행하고 generator 에 empty string 을 내보내 "abstention 자동 감지" 케이스만 Layer 1 `confident_correct` 처리하는 형태라, 변종 간 비교 의미가 없다.

## 8. 검증 재실행

```bash
cd mcp-server
npm install
export ANTHROPIC_API_KEY=sk-ant-...
npx tsx benchmark/ablation/run-qa-ablation.ts --sample
# 결과: benchmark/results/ablation/ablation-<ISO>.{json,md}
```

같은 LongMemEval oracle sample (60Q) · 같은 config 에서 재실행 시 seed 가 고정되어 있지 않으므로 정확히 같은 숫자는 나오지 않지만, Δ 방향 (P1 > P0 · P2α hallucination < P0) 은 재현된다.
