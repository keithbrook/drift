# DOSI — 논문/블로그 작성 세션 프롬프트

> 작성: 2026-04-18 (Phase I · II · γ 검증 완료 후)
> 경로: `~/Desktop/agent-os/mcp-server/PAPER-SESSION-PROMPT.md`
> 새 세션 시작 시 아래를 붙여넣기.

---

```
나는 DOSI(도시) 라는 공간정보체계 기반 LLM 맥락 해상 엔진을 개발하고 있고,
2026-04-18 세션에서 얻은 일련의 실험 결과를 GitHub 공개용 글로 정리하려고 해.
논문 수준 rigor 유지하되 GitHub README · 블로그 하이브리드 포맷.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[0] 사전 학습 (순서대로 반드시)

① docs/INDEX.md                                — 전체 문서 맵
② mcp-server/HANDOFF.md §8 Part B                — Phase I · II 작업 요약
③ mcp-server/ARCHITECTURE.md §14 (§14.1~14.6)    — Phase I · II 설계 · 검증 · 결론
④ mcp-server/ARCHITECTURE.md §3 · §13            — deprecated 된 설계 (자기장 · Semantic Accumulation)
⑤ mcp-server/benchmark/ablation/                 — 실험 harness
⑥ mcp-server/benchmark/results/                  — 원시 수치
   · ablation/ablation-2026-04-18T14-28-01-667Z.md  (γ 검증 핵심)
   · ablation/ablation-2026-04-18T09-50-36-585Z.md  (Phase I 3-way)
   · diagnose/scene-network-*.json                  (sceneAdj 원자재)
   · diagnose/gamma-failures-*.json                 (failure 분해)
   · diagnose/retrieval-quality-*.json              (hit@k per mode)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[1] 핵심 발견 (이 세션의 논문/글 주제)

메인 서사:
  "Spatial memory layer 가 LLM retrieval 에 기여하는 방식은 propagation(자기장) 이
   아니라 scope filter + ranking precision 에 있다."

이를 검증하기 위해 **4 가설 중 3 개가 실패**하고 1 개가 성공했다 — 실패 과정 투명 공개:

  H1. "저장 시점 intentional district 배정이 retrieval 품질을 바꾼다"
      → 검증: off/similarity/urban_plan 3-way A/B (60Q × 4 prompt = 720 trial)
      → 결과: hit@k 108 cell 전부 identical. district 코드가 resolveContext 에서
              dead path 임이 드러남. 저장 layer 를 retrieval 과 연결하지 않으면
              그 layer 가 존재해도 효과 0.

  H2. "자기장 (adjacent scene propagation) 이 multi-session 질문의 scope 를 넓혀
       missing fact 를 회수한다"
      → 검증: scenePropagation off/1hop/2hop, handoff mode 4-way
      → 결과: propagation 은 노이즈. γ·1hop 이 γ·off 보다 나쁨. 자기장 은유 기각.

  H3. "scene 의 centroid anchor shard 를 extraction 하면 token 효율적이고 응축된
       context 로 MOIM 에 전달 가능"
      → 검증: handoff='anchor' 모드 (scene centroid 1 shard 로 축소)
      → 결과: **−62pp hit@5 (90→28).** 원문 소실이 치명적. "shard = 노드 조합 의미
              덩어리, scene 은 shard 가 주소화되는 맥락" — 추출이 아닌 조회로서만 사용.

  H4. "scene 을 scope filter 로 쓰고 그 안에서 query-aware rerank 하면 ranking
       precision 이 개선되어 LLM downstream 품질이 올라간다"
      → 검증: handoff='gamma' 모드 (scene scope + BM25 rerank)
      → 결과: **Binary accuracy 4 prompt 모두 ≥ 0, 평균 +2.1pp. Missing fact
              P2α/P2β −3.3pp. 일관 monotonic.** 유일한 생존 가설.

핵심 mechanism (H4 승리 이유 분해):
  · γ 는 hit@5 를 전혀 개선하지 않음 (failure analysis 에서 확인, 60Q 중 0 건)
  · γ 의 유일한 retrieval 변화는 rank-1 개선 1 건
  · 하지만 Haiku 는 top-1 에 특별히 민감 → 1 Q rank 개선이 LLM downstream 에서
    prompt 전반 +1.7~3.3pp 로 증폭
  · 즉 "spatial 층의 가치 = ranking precision, not recall recovery"

부차 발견:
  · LPA node-level community detection 이 conversational data 에서 실패 —
    edge threshold sweep (MIN_BUCKET 2→6, WORD_LEN 3→5) 전부 1 덩이로 수렴.
    어휘 겹침이 너무 커서 street 개념 기반 자기장 불가.
  · DOSI retrieval 상한 (60Q): 54 + 1 = 55/60. 영구 unreachable 4 Q 는 seed BM25
    가 엉뚱한 scene 을 집는 fundamental miss — embedding backbone 없이는 해결 불가.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[2] 이번 세션 목표

GitHub 공개용 문서 작성:

  (a) paper/README.md (논문식 요약, ~4000 단어)
     Abstract / Background / Method / Hypotheses & Results / Discussion
     / Failure Modes / Limitations / Future Work

  (b) (선택) paper/blog-post.md (narrative 버전, ~2000 단어)
     "내가 자기장 가설을 실패시킨 과정" 톤

주제:
  A. 메인: "Four hypotheses, one survivor — spatial layer 가 LLM retrieval 에
            어떻게 실제로 기여하는가"
  B. 부제: "Scope filter > propagation · ranking precision > recall recovery
            · shard 원문 보존의 정체성"

대상 독자: LLM memory · retrieval · context engineering 연구자·엔지니어.
          새 conceptual framework 를 받아들일 마음이 있는 독자.
톤:       **실패 투명 공개 주의.** 4 가설 중 3 실패 → 1 승리 구조 유지.
          과대 마케팅 금지. γ 의 효과도 "1 Q rank 개선 → LLM downstream 증폭" 로
          정직하게 작은 증거에서 큰 함의 도출.

출력 위치: `~/Desktop/agent-os/mcp-server/paper/`
  paper/README.md       — main paper
  paper/blog-post.md    — narrative version (선택)
  paper/data-appendix.md — 원시 수치 (복제용)
  paper/figures/        — Δ 표, 실험 timeline, sceneAdj 구조도

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[3] 내용 구성 가이드 — paper/README.md

### Abstract (~250 단어)
  We tested four hypotheses about how a spatial memory layer should integrate
  with BM25+embedding retrieval for LLM-powered QA. Three of four failed:
  (1) intentional district allocation at storage time had zero retrieval impact
  when not wired into the retrieval path; (2) magnetic-field style propagation
  between scene communities added noise rather than signal; (3) extracting
  scene-centroid anchor shards destroyed retrieval quality (-62pp hit@5) by
  discarding original text. The surviving hypothesis—using scenes as a scope
  filter followed by query-aware re-ranking—produced monotonic +2.1pp binary
  accuracy across all prompt variants and -3.3pp missing-fact rate on
  structured-memory prompts, on LongMemEval oracle_50 (60Q × 480 trials).
  Crucially, the improvement came not from recovering hit@k misses (0 gained)
  but from promoting 1 question's top-1 rank, which amplified through Haiku's
  top-1 sensitivity into downstream +1.7~3.3pp binary accuracy across all four
  prompt variants. Our contribution: (a) falsifying the "magnetic-field
  propagation" intuition that has been central to spatial memory designs;
  (b) identifying ranking precision, not recall recovery, as the channel
  through which spatial structure helps LLM QA; (c) showing that original
  shard text preservation is a hard requirement, not a preference.

### 1. Background — DOSI 개념 frame (~500 단어)
 - DOSI 는 기존 memory system (MemGPT/Mem0/Zep/LongMem 류) 와 다른 범주.
   기존은 모두 "database + retrieval" frame. DOSI 는 **civic information system**
   (주소·지구·거리·맥락층) 을 LLM context memory 에 mapping.
 - 핵심 metaphor: shard = 노드 조합 의미 덩어리 (원문 보존) · scene = shard 가
   addressed 되는 맥락층 · 시/구/거리 = hierarchical address space.
 - retrieval 이 "document search" 가 아니라 **address lookup + navigation** 으로
   재정의.
 - 직접 비교 가능한 기존 연구 없음 — 이 논문은 **framework introduction +
   core design decisions 의 4-hypothesis self-validation**.
 - Open question (DOSI 내부): "spatial address layer 의 어떤 구조가 실제
   LLM retrieval 에 기여하는가?" 직관적 설계 (자기장 propagation, centroid
   anchor) 가 과연 효과 있는가? → 4 가설 검증.

### 2. DOSI Architecture (~300 단어)
 - shard (meaning-chunk composed of nodes, 원본 content 유지) /
   scene (filtered context layer, scope filter 로 작동) /
   node (chunk = sentence cluster + keyword label, 공간 인프라) /
   domain = 시 (topical prior) / district = 구 (intentional cluster, 이 실험에서 retrieval 영향 0 확인)
 - 이 논문에선 retrieval 기여 구조에만 집중. 전체 DOSI spec 은 후속 논문.

### 3. Experimental Setup (~400 단어)
 - LongMemEval oracle_50 (60Q, 102 unique sessions)
 - Generator: Claude Haiku 4.5 / Judge: Claude Sonnet 4.6 (2-layer)
 - 4 prompt variants: P0/P1/P2α/P2β (이전 P1 paper 와 같음)
 - 6 retrieval modes (hypothesis 검증 용):
     · baseline (districtMode=off, scenePropagation=off, handoff=all)
     · H1: district 3-way (off/similarity/urban_plan)
     · H2: propagation (off/1hop/2hop)
     · H3: handoff=anchor (centroid 추출)
     · H4: handoff=gamma (scope filter + rerank)
 - Token budget 4000. 전 mode 동일 LLM 설정. 엔진 코드는 MIT GitHub 공개.

### 4. Hypotheses and Results (~1500 단어) — 본문의 중심

각 가설을 분리된 절로:

  4.1 H1: Does intentional district allocation help retrieval?
    · Motivation: DistrictUnit 능동 배정 ("지구단위계획") 의 가설 — storage
      시점에 character-planned 구에 shard 를 admit 하면 scope 가 semantic 하게
      정리되어 retrieval 품질 ↑
    · Result: off/similarity/urban_plan hit@k 108 cell identical. QA binary
      도 모두 38-42% 박스 내 (noise level).
    · Diagnosis: resolveContext 가 순수 searchShardsOnly (BM25+embedding)
      만 사용. district 코드는 dead path.
    · Takeaway: **저장 layer 를 retrieval path 와 연결하지 않으면, 그 layer 의
      존재는 retrieval 관찰 지표에 0 effect.** 설계-구현 gap.

  4.2 H2: Does magnetic-field propagation improve recall?
    · Motivation: scene 간 1-hop/2-hop propagation 으로 "adjacent 맥락" 까지
      끌어오면 multi-session 질문의 missing fact 회수.
    · Result: γ·1hop 이 γ·off 보다 나쁨 (hit@5 90→88.3). propagation
      에 의한 candidate pool 확장이 rerank 단계에서 seed 를 밀어내는
      역효과.
    · Diagnosis: LongMemEval 의 실패 패턴은 "adjacent scope 부족" 이 아니라
      "seed 가 엉뚱한 scene 을 택함" (structural miss).
    · Takeaway: 직관적 은유(자기장·유동인구) 가 항상 유효하진 않다. propagation
      은 이 데이터 유형 · 이 실패 분포에선 기각.

  4.3 H3: Can scene-centroid anchor extraction preserve context efficiently?
    · Motivation: 토큰 효율 · MOIM citation 단위화를 위해 scene 의 대표 shard
      1 개를 "anchor" 로 extraction 하여 전달.
    · Result: **hit@5 90→28 (−62pp).** 모든 카테고리에서 붕괴 (single-session-
      preference 는 0%).
    · Diagnosis: 정답 shard 가 centroid 가 아닌 경우 (대부분) scene 내부에서
      버려짐. shard 원문이 substance, scene 은 context address — 추출은
      의미 단위를 깨뜨림.
    · Takeaway: "scene 이 shard 를 대표" 가 아니라 "shard 가 scene 을 통해
      주소를 부여받음" — 원문 보존이 identity.

  4.4 H4: Does scene-scope + query re-ranking improve ranking precision?
    · Motivation: scene 을 filter (scope 좁힘) 로 쓰고 그 안에서 BM25 재랭킹 →
      top-1 정답 확률 ↑ → LLM downstream 품질 ↑.
    · Result: **Binary accuracy 4 prompt 모두 ≥ 0, 평균 +2.1pp. Missing fact
      P2α/P2β −3.3pp. P2β 에서 +3.3pp 로 최대.**
    · Mechanism analysis (중요): γ hit@5 변화는 60Q 중 **0 건**. 유일한
      retrieval 변화는 rank-1 개선 1 건. 이것이 4 prompt 전체 binary +1.7~3.3pp
      로 증폭된다.
    · Takeaway: **DOSI 공간 구조의 기여축 = ranking precision (top-1 정확성)**.
      recall recovery (hit@k) 아닌 ranking 이 LLM downstream 증폭 경로.

### 5. Discussion (~500 단어)
 - 4 가설 중 3 실패의 의미: spatial memory 설계에 있어 "직관적 은유" 가 반드시
   실험으로 검증되어야 함. 자기장·centroid 추출 같은 매력적 개념이 실패.
 - 생존 가설의 정체: scene 이 **propagation 채널이 아니라 scope filter** 였음.
   이는 memory system 설계자들에게 "adjacent 로 확장 vs 그 자리에서 narrow"
   의 trade-off 재고를 요구.
 - Ranking precision vs recall recovery: 기존 benchmark 는 hit@k 위주인데,
   LLM downstream QA 는 top-1 에 훨씬 민감. 미래 evaluation 는 MRR 과
   top-1 conditional accuracy 를 모두 추적해야.
 - Shard 원문 보존의 identity 측면: "scene 이 추출 단위" 가 아니라 "shard 가
   scene 을 통해 주소화" — memory system 의 layer 관계 재정립.

### 6. Limitations
 - 60Q 표본 (500Q Full 후속 필요)
 - Haiku 4.5 단일 generator (robustness 필요)
 - LongMemEval 편향 — oracle sample 은 retrieval 이 상대적으로 쉬움.
   어려운 retrieval benchmark (BEIR 등) 에선 다른 양상 가능.
 - DOSI 의 conceptual frame 이 기존 memory system 과 다름 — direct comparison
   불가. 본 논문은 self-ablation (framework 내부 hypothesis 검증) 에 제한.
   future work 에서 ingest-output 단위 비교 시도 가능하나 conceptual level 에선 독립.

### 7. Future Work
 - Full 500Q 검증 — γ +2.1pp 가 large-N 에서 유지되는지
 - Citation 시스템 (scene id + shard ids 조합) — Phase III 주제
 - Embedding backbone 기반 shard retrieval (structural miss 4 Q 극복 시도)
 - MOIM V3 handoff (scene-grouped shards) 와의 비교
 - Cross-data robustness (BEIR · natural conversation 등)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[4] 스타일·형식 규칙

- 한국어 메인, 영문 기술 용어 병기
- **4 가설 중 3 실패 narrative 유지.** 실패 과정이 신뢰도 증거.
- 숫자는 %p · % · 절대값 명확히 구분
- 코드 스니펫은 최소 (핵심 interface 3~5 줄)
- 실패한 variant 투명 공개 — β (effect 0), anchor (-62pp), propagation (부작용)
- MUNGI / MOIM 이름은 언급만, 범위 밖임을 명시 (DOSI 가 MOIM 의 memory layer)
- Anthropic 제품명 공식: Claude Haiku 4.5 / Claude Sonnet 4.6
- 이전 P1 paper 와 중복 내용 (P1 scene summary 추가 효과) 은 간략히만

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[5] 주요 실험 데이터 파일

  benchmark/results/ablation/ablation-2026-04-18T14-28-01-667Z.md
    — **γ 검증 메인 데이터** (480 trial · 4 prompt × 2 handoff)
  benchmark/results/ablation/ablation-2026-04-18T09-50-36-585Z.md
    — Phase I 3-way A/B (720 trial)
  benchmark/results/diagnose/retrieval-quality-*.json
    — H2/H3/H4 hit@k per mode
  benchmark/results/diagnose/gamma-failures-*.json
    — failure 분해 (improved 0, regressed 0, both miss 6)
  benchmark/results/diagnose/scene-network-*.json
    — sceneAdj 구조 (22 scene · 39 edge · 10 components)
  benchmark/results/diagnose/lpa-sweep-*.json
    — LPA 실패 증거 (edge threshold sweep 전부 1 덩이)

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[6] 작업 순서 제안

1. [0] 문서 읽기 (30 분) — 특히 ARCHITECTURE §14
2. 최신 실험 결과 수치 추출 (γ 검증 · Phase I · failure analysis)
3. paper/ 디렉토리 생성
4. Abstract + 목차만 초안 → 검토
5. §4 Hypotheses & Results 가 본문 중심 — 여기 가장 공들임
6. §5 Discussion 에서 "3 실패 1 승리" narrative 확립
7. data-appendix.md 수치 부록
8. 최종 검토

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

[7] 이전 세션 P1 paper 와의 관계

2026-04-18 오전 세션의 P1 finding (scene summary 한 줄 추가 → +3~5pp) 은 기존
paper 방향. 이번 오후 세션의 Phase I/II 결과가 **P1 을 포함하는 더 큰 그림**.

선택지:
  (A) 이전 P1 paper 를 이번 결과로 확장 — 하나의 큰 paper
  (B) P1 paper 는 독립으로 두고 이번 결과를 별도 paper 로
  (C) P1 은 이번 paper 의 §2 Background 또는 §3 preliminary 로 흡수

추천: **(C)**. P1 finding 을 이번 paper 의 "scene layer 가 LLM 에 도움되는
첫 증거" preliminary 로 위치시키고, 본문은 "그 도움이 어떤 mechanism 을 통해
오는가 = Phase I/II 가설 검증" 으로. narrative 통일성 최대.
```

---

참고: 이 프롬프트는 **공개용 문서 작성** 에만 집중한다.
추가 실험 (Full 500Q · citation system · Phase III 등) 은 이 세션 범위 밖이며,
"Future Work" 에만 언급.

**논문 vs 블로그 판단 가이드:**

- **블로그/GitHub + arXiv 즉시 가능** — 새 conceptual framework 를 소개하는
  positioning 이라 preprint 형태가 자연스러움. "실패 3 + 성공 1" narrative 가
  독자 신뢰도 높음.
- **워크샵 논문 가능** — framework introduction + self-ablation 구조. 500Q
  확장 추천이지만 60Q 로도 의미 있음. conceptual/cognitive-inspired 워크샵이 잘 맞음.
- **Conference / 저널 은 아직 부족** — 새 frame 은 reader 설득 부담 + 실험
  rigor (500Q, 복수 generator, cross-data) 필요. 1 년 스코프.

이번 세션에선 paper/README.md 초안 + blog-post.md 를 produce 하고, Full 논문은 Phase III 후로 미뤄도 충분.
