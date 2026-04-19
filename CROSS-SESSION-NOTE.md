# 다른 세션에 전달할 DOSI ↔ MOIM 경계 안내

> 2026-04-18 작성. DOSI 개선 작업하는 다른 세션 (또는 다른 agent) 이 혼동하지 않도록.

---

## 짧은 안내 (복사해서 전달 가능)

```
DOSI 개선 작업 중이면 먼저 이것만 확인해:

1. 이 저장소 (~/Desktop/agent-os/mcp-server/) = DOSI 만 담당.
   MOIM (답변 생성) 은 다른 세션. DOMO = DOSI + MOIM 통합.

2. 측정 주의:
   · QA Binary accuracy · Hallucination · Missing fact
     → DOMO 통합 성능. Haiku/Sonnet LLM 변동성 섞임. DOSI 개선 증거 아님.
   · hit@k · MRR · Recall (retrieval 지표)
     → DOSI 단독 성능. LLM 우회. 이게 DOSI 개선 직접 증거.
   · Scene coherence · Citation traceability · Rank-1 정확성
     → DOSI 구조 지표.

3. DOSI 만 바꿨는데 hit@k 변화 없고 QA 만 변하면
   → MOIM (LLM) 영향일 가능성 크다. DOSI 덕이라 단정 금지.

4. 변경 후 검증 순서:
   a. diagnose-retrieval-quality.ts 실행 (LLM 없이 순수 retrieval)
   b. hit@k / MRR 변화 확인
   c. 그 다음 QA ablation (LLM 포함)
   d. QA delta 가 hit@k delta 로 설명되는지 확인

5. 상세 경계 정의: HANDOFF.md §0.5

전 세션 검증 완료 (건들지 말 것):
   · handoffMode='gamma' default
   · scenePropagation='off' default
   · districtMode='off' default
   · buildSceneNetwork cutoff 0.10
```

---

## 최근 세션 (2026-04-18) 의 핵심 발견 — 다른 세션이 알아야 할 것

**A. Retrieval 성능의 실체**
- BM25 자체가 이미 hit@5 90% 달성 (LongMemEval 60Q)
- DOSI 의 공간 구조가 hit@k 에 추가 기여 거의 없음 (+0~1.7pp)
- 그런데 **QA Binary +2.1pp** 가 나왔음 — 이건 순위(rank-1) 개선이 LLM 에서 증폭된 것이지 retrieval 본질 개선 아님

**B. 죽은 경로 (실패 확정, 다시 쓰지 말 것)**
- `searchShardsWithStreetWalk` · `WithDongScope` · `WithDistrictScope` · `WithAddressHint`
- `propagation=1hop/2hop` (scene 간 자기장 전파) — 노이즈
- V4 centroid anchor 추출 — −62pp 치명
- LPA street discovery — conversational data 에서 1 덩이로 수렴
- "Semantic Accumulation" (AddressProfile) — raw narrative 가 LLM noise 로 성능 하락
- DistrictUnit 의 retrieval 기여 — 0 (dead path)

**C. 살아있는 설계 (default · 검증됨)**
- γ handoff: scene scope + query rerank
- sceneAdj: content Jaccard ≥ 0.10 (adjacency · propagation 은 off)
- BM25 scene formation: cutoff 0.3 (현재 data 에서 field-based 보다 나음)

**D. 미해결 문제**
- 4 Q structural miss (seed 가 엉뚱한 scene 감지) — DOSI 공간 구조로 도달 불가
- Field-based scene — IDF 가중으로는 부족, embedding 필요 (Phase IV)

---

## 현재 엔진의 상용화 평가

- 성능만: marginal (+2-3pp over BM25). 차별화 약함
- Architecture: citation · address 체계 · MCP 통합 → 경쟁 없음
- Commercial 경로 = citation 중심 차별화 + 성능 돌파구 병행 R&D

**돌파구 후보 (우선순위):**
1. ★★★ Query rewriting (LLM 1-shot 확장)
2. ★★ Field-based scene (embedding edges, Mac 필요)
3. ★★ Embedding backbone 전환
4. ★ H1 Usage tracking
5. ★ inferDomain 개선

---

## 다른 세션에서 하면 안 되는 것

1. **QA accuracy 만 보고 "DOSI 개선됐다" 주장**. 통합 지표라 MOIM 섞임.
2. **BM25 기반 scene 을 field-based 로 바꾸는 실험을 sandbox 에서** — sharp 필요, Mac 만 가능. Sandbox 에선 baseline 유지.
3. **Propagation 을 다시 켜서 실험** — 이미 검증 실패. 무해화는 clean adjacency 로 해결됨. 새로 할 실험 아님.
4. **DOSI 에서 답변 생성 로직 추가** — MOIM 영역. DOSI 는 retrieval + 구조 제공에만 집중.
5. **Field/자기장 개념을 propagation 으로 다시 해석** — 개념 정정됨 (ARCHITECTURE §15). Scene formation force 이지 retrieval propagation 아님.

---

## 공동 작업 체크리스트

다른 세션과 병행 작업 시:
- [ ] 변경 전에 현재 `diagnose-retrieval-quality.ts` 결과 기록 (baseline)
- [ ] 변경 후 같은 diagnose 재실행 (hit@k 변화 확인)
- [ ] hit@k 변화가 있으면: DOSI 성능 변화. QA ablation 으로 downstream 확인
- [ ] hit@k 변화가 없으면: DOSI 무관. QA 차이는 LLM variance 가능성.
- [ ] Citation · Scene 구조 변경은 MOIM 과 합의 필요 (인터페이스)
- [ ] types.ts 변경은 storage 스키마 migration 고려
