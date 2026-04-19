# DOSI — Spatial Memory for LLM Context Resolution

### (다) Ablation · One line of scene summary, controlled

> 같은 retrieval 위에서 prompt 조립 방식만 바꿨을 때 LLM QA 품질이 어떻게 움직이는가.
> 본 문서는 DOSI 엔진의 (다) ablation — 방법론 중심의 pilot 보고이며,
> 그 과정에서 드러난 **P1 finding** (verbatim + scene summary 한 줄) 을 구체 사례로 싣는다.
>
> 작성: 2026-04-18 · 버전: v0.1 (60Q pilot)
> Repo: `agent-os/mcp-server/paper/`

---

## Abstract

LLM 메모리 시스템 연구에서 벤치마크는 대부분 **retrieval recall** 을 측정한다 — 주어진 질문에 대해 상위 k 개의 문서/세션 안에 정답이 포함되는가. 그러나 실제로 LLM 이 사용자에게 내놓는 품질은 그 다음 단계, 즉 **prompt 조립** (어떤 순서로, 어떤 메타데이터와 함께 context 를 LLM 에 건네는가) 에서 결정된다. 같은 retrieval 후보 위에서도 prompt 조립 방식에 따라 정확도·hallucination 이 크게 달라진다는 사실은 엔지니어에게는 익숙하지만 공개된 벤치마크 데이터로는 잘 측정되지 않는다.

본 보고는 이 빈칸을 채우는 **방법론 — "prompt-assembly ablation"** 을 제안하고, 그 첫 pilot 결과를 공개한다. 핵심은 네 가지다. (i) **retrieval 과 prompt 조립을 분리** — 같은 α retriever (DOSI `resolveContext` + 5-axis rerank) 위에서 네 가지 prompt 변종 P0 / P1 / P2α / P2β 를 통제 비교. (ii) **2-layer judge** — containment substring prefilter (무료) 로 명확한 정답/오답을 처리하고 회색지대만 Claude Sonnet 4.6 grader 에게 0~3 graded verdict 를 묻는다. (iii) **token 공정성 프로토콜** — Pilot 진행 중 드러난 P2 의 token starvation 을 config 타임라인(HIGH_RES_MAX 300→1200, sceneShards on/off, shard-cap 제거)과 함께 투명 공개. (iv) **pilot → full gating** — 60Q 에서 신호 방향·안정성·비용을 검증한 뒤에만 500Q full 을 돌린다.

첫 pilot (LongMemEval oracle 60Q × 102 sessions, Claude Haiku 4.5 generator, 3 반복 실행) 에서 방법론이 잡아낸 신호는 둘이다. 첫째, **P1 finding** — verbatim top-k 에 **scene summary 한 줄만** 덧붙이는 것으로 Binary accuracy 가 +3.3 ~ +5.0 %p, Graded mean 이 +0.08 ~ +0.13, Missing-fact 가 -5.0 ~ -8.4 %p, 세 반복 모두 일관 개선. 둘째, **P2α finding** — 전체 DOSI scene prompt (spatial naming 은 숨김) 는 accuracy 를 P1 근사치로 유지하면서 hallucination 을 P0 대비 -10 ~ -13 %p 수준으로 떨어뜨렸다. 역발견 **P2β** — spatial naming (노드 라벨) 을 노출하면 P2α 대비 미세하게 하락했는데, 이는 R-I9/R-I10 (내부 주소 비노출) 설계 원칙의 실증이 되었다.

60Q pilot 이므로 통계적 유의성은 약 신호 수준으로 제한하여 보고한다. 본 보고의 핵심 기여는 개별 수치가 아니라 **재현 가능한 ablation harness** 와 **token 공정성 protocol** 이다 — 이후 유사한 비교를 하려는 엔지니어가 같은 자로 측정할 수 있도록. harness 코드 · 원시 trial JSON · prompt 전문을 모두 MIT 로 공개한다.

---

## 1. Background

### 1.1 사고실험에서 시작한 전제 — 경험의 공간 체계

DOSI 의 출발점은 기존 LLM 메모리 시스템에 대한 응답이 아니라, "AI 가 맥락을 어떻게 가져야 하는가" 에 대한 한 가지 사고실험이다. 사람은 정보를 단순히 비축하지 않는다. 한 도시에서 살아가는 사람은 거리를 걷고 사람을 만나고 일상을 반복하며, 그 경험들이 누적되어 도시·삶에 대한 **공간적 감각** 을 형성한다 — 어느 동네는 분위기가 어떻고, 어느 거리에는 누구와 만났던 기억이 묶여 있고, 어떤 일은 어느 시간대·장소와 함께 떠오르는지. 인지과학은 이 감각이 은유가 아니라 신경학적 실재임을 보여왔다. Tolman 의 **인지지도 (cognitive map)**, 해마의 **장소세포 (place cell)** · 격자세포 (grid cell), Edelman·Buzsáki 가 정리한 spatial-temporal coding 전통, 그리고 Yates 의 *Art of Memory* 에 기록된 고대 method of loci 까지 — 사람의 기억은 본질적으로 공간적으로 조직되며, "경험" 은 공간에 거주하는 행위 안에서 누적된다는 것이다.

이 통찰을 LLM 메모리에 옮기면 한 가지 가설이 도출된다. **AI 의 맥락 또한 "경험" 이라는 개념의 공간 체계를 통해 기억·관리되는 편이, 텍스트의 평면 벡터 저장보다 인지적으로 더 정합적일 수 있다.** 한 turn 의 대화는 고립된 데이터 단위가 아니라 "경험" 의 한 단위 (DOSI 의 shard) 이고, 여러 shard 는 모여 "맥락의 구름" (scene) 을 이루며, 그 구름들은 도시처럼 거리·구역으로 조직되어 새로운 경험이 들어왔을 때 어디에 놓일지가 자동으로 결정된다. DOSI 의 3계층 (shard / scene / node) 과 Palace × Paths 이중 색인은 이 사고실험에서 직접 도출된 구조이며, 사후적 시스템 비교나 검색 효율 최적화의 산물이 아니다.

### 1.2 사고실험에서 공학 질문으로

위 전제를 받아들이면 자연스럽게 따라오는 공학 질문이 있다. **"공간 체계로 조직된 '경험 layer' 가 LLM 의 맥락 사용 단계 — 즉 retrieval 이후 prompt 조립 — 에 실제로 무엇을 더하는가?"** 이는 retrieval 단계의 recall 만으로는 측정할 수 없는 축이다. 같은 후보 세션 위에서도 그것을 어떻게 LLM 에게 건네느냐 — 원문 그대로만, scene summary 한 줄을 곁들여, 구조화된 prompt 로 재조립해서 — 에 따라 LLM 의 정확도와 hallucination 이 움직인다. 이 차이가 본 보고가 측정하는 신호다. 사고실험의 정합성과는 별개로, 그 정합성이 LLM 의 출력 품질에 잡히는 효과로 이어지는지는 별도의 실증 문제다.

### 1.3 기존 LLM 메모리 시스템 — 정황 짓기 (사후 비교)

이 사고실험의 위치를 가늠하기 위해, 같은 영역에서 활발한 다른 시스템들을 짚어둔다. **MemGPT** (Packer et al., 2023) 는 main/archival memory 와 OS-style paging 추상으로 "한 번에 다 못 보는 메모리를 어떻게 swap-in/out 할 것인가" 라는 데이터 구조 문제에 답했다. **Mem0** 은 embedding-based 추출·업데이트·삭제를 자동화한 end-to-end SDK 로 운영 측면을 강하게 추상화했다. **Zep** 은 temporal knowledge graph 를 추가해 시간 축 추론을 보강했다. **MemPalace** (2024) 는 "palace/room" 공간 메타포를 도입해 LongMemEval 에서 R@5 96.6% 를 보고했다.

이 풍경에서 DOSI 의 위치는 — 어디까지나 사후 비교의 관점에서 — **"공간 메타포를 retrieval 가속용 색인으로 보지 않고, 경험 누적의 1차 조직 원리 (organization principle) 로 본다"** 정도로 요약할 수 있다. MemPalace 의 palace 는 검색 효율을 위한 도구이고, MemGPT 의 paging 은 context window 한계를 우회하는 시스템 레이어이며, Mem0/Zep 의 graph 는 retrieval recall 향상을 위한 데이터 구조다. DOSI 의 Palace × Paths 는 그것들과 경쟁하는 또 하나의 색인이 아니라, "AI 가 경험을 갖는 방식 자체" 의 모형으로 의도된 것이다. 차이는 메타포의 강도가 아니라 메타포가 출발점인지 도구인지에 있다.

이 차이가 측정 가능한 효과로 이어지는지를, 본 ablation 이 한 부분 — prompt 조립 단계 — 에서 확인하려는 것이 본 보고의 위치다.

### 1.4 벤치마크가 보는 것 · 보지 못하는 것

**LongMemEval** (Wu et al., 2024) 은 수십 세션 분량의 대화 히스토리에서 다섯 가지 질문 유형(single-session user/assistant, multi-session, temporal-reasoning, knowledge-update) 을 테스트하는 표준 벤치마크다. 공개된 주 지표는 retrieval recall (R@k) 과 end-to-end QA accuracy 인데, 후속 논문 다수가 전자에 초점을 맞춘다. 이 선택에는 실용적 이유가 있다 — retrieval 은 LLM 호출 없이 측정 가능해 값싸고 재현성이 높다.

다만 그 결과, 지난 1~2년 사이의 memory system 수치 경쟁은 사실상 embedding 모델과 chunking 전략의 경쟁으로 수렴한 면이 있다. 예컨대 MemPalace 가 LongMemEval 에서 보고한 R@5 96.6% 가 palace/room 공간 구조의 기여인지, ChromaDB default embedding (all-MiniLM-L6-v2) + 적절한 top-k 선택의 기여인지, 공개 코드와 수치만으로는 분리되지 않는다. 우리가 DOSI 내부에서 같은 LongMemEval oracle 에 ChromaDB verbatim + MemPalace 식 top-k concat 을 붙여 관측한 수치는 palace 구조를 뺀 baseline 과 크게 다르지 않았다 — 이는 비판이 아니라, "retrieval recall" 이라는 자가 어디까지 측정할 수 있는지의 한계를 가리키는 관찰이다.

본 보고가 답하려는 질문은 그래서 다음과 같이 좁혀진다. **"공간 체계로 조직된 경험 layer 가 retrieval 이후의 prompt 조립 단계에서 LLM QA 품질에 기여하는가? 기여한다면 얼마나, 어떤 축에서?"** — 이 질문은 retrieval 과 prompt 조립을 분리해야 정직하게 답할 수 있고, 그 분리를 가능하게 하는 도구가 본 보고의 방법론적 기여다. DOSI 의 P1/P2 결과는 이 방법론이 어떤 신호를 잡아내는지 보여주는 첫 사례다.

---

## 2. DOSI (brief)

본 보고의 주제가 DOSI 그 자체가 아니므로 엔진의 상세는 `mcp-server/ARCHITECTURE.md` 로 링크하고, 여기서는 결과 해석에 필요한 최소 구조만 한 절로 요약한다.

### 2.1 3계층 엔티티

| 계층 | 이름 | 역할 | 추론 경로 |
|---|---|---|---|
| 추론 표면 | **Shard** | Q&A 한 쌍 — 검색·반환의 직접 단위 | ★ 직접 |
| 맥락 층 | **Scene** | 여러 shard 가 모여 만드는 맥락의 구름. 거리/구 주소 보유 | 앵커·요약 |
| 공간 인프라 | **Node** | 청크 단위 키워드 포인트. LPA street 발견·자기장 전파 | **직접 비참조** |

절대 원칙은 세 가지다. ① Shard = 추론의 직접 표면, ② Node = 인프라 (추론 경로에 직접 넣으면 매핑 오류 · 성능 하락), ③ 공간 = 보너스 (힌트) 만, 필터로는 쓰지 않는다 (base 를 깎지 않는다).

### 2.2 resolveContext (5-axis rerank)

Retrieval 파이프라인은 BM25 + embedding 후보 → 5축 re-rank → 공간 힌트 구조화 → scene prompt 조립 순이다. 5축은 base (BM25+Emb 곱셈 base) · coherence (같은 거리 밀집 보너스) · ancestry (shard DAG 후손 수) · recency (24h 반감기) · scene 수렴 (scene hit ratio) 이며, 모두 보너스만 부여한다.

### 2.3 Palace × Paths 이중 색인

DOSI 는 같은 shard 를 두 가지 색인으로 동시에 유지한다. **Palace** 는 시/구/동 주소로 위치를 주고, **Paths** 는 LPA (Label Propagation Algorithm) 기반 거리(street) 로 경로를 만든다. 두 색인은 인제스트 시 동시 계산되고 retrieval 에서 함께 쓰인다.

### 2.4 본 실험의 위치

이 논문이 측정하는 것은 위 구조가 **retrieval** 에 기여하는 recall 이 아니라, retrieval 이 끝난 후 **scene prompt 조립** 이 최종 QA 품질에 기여하는 정도다. α retriever 는 `resolveContext` 를 그대로 쓰고, ablation 은 그 산출물을 어떻게 LLM 에 전달하느냐에서만 분기한다.

---

## 3. Methodology (핵심 섹션)

### 3.1 Ablation 축 — α/β retriever × P0/P1/P2α/P2β prompt

본 보고 pilot 은 α (DOSI) 하나만 돌린다. 그러나 harness 자체는 retriever 와 prompt 를 직교 축으로 받도록 설계되어 있어, β (Chroma verbatim · MemPalace 등가) 는 동일 코드로 차후 추가된다.

```ts
export type PromptVariant =
  | 'P0'         // verbatim top-k session concat (MemPalace식 baseline)
  | 'P1'         // P0 + scene summary 한 줄
  | 'P2_alpha'   // 전체 DOSI scene prompt · structure dissolved (spatial name 숨김)
  | 'P2_beta';   // P2α + spatial naming (노드 라벨 리스트)

export interface Retriever {
  name: 'alpha_dosi' | 'beta_chroma';
  ingest(sessions: SessionRecord[]): Promise<void>;
  retrieve(q: QAQuestion, topK: number): Promise<RetrievalResult>;
}
```

네 변종의 정확한 정의를 Memory Context 블록 기준으로 적는다.

**P0 — verbatim top-k.** top-k 세션을 score 순으로 내림차순, cap 을 넘지 않는 선에서 `--- Session YYYY-MM-DD ---` 헤더 + `User/Assistant:` 턴 레이블 형태로 그대로 concatenate. 한 세션도 담지 못할 정도로 모두 큰 극단적 경우에만 최상위 세션을 끝에서 자른다 (partial 세션이 다른 변종과의 비교를 오염시키지 않도록 회피가 기본).

**P1 — P0 + scene summary 한 줄.** P0 블록 위에 `**이 기억의 맥락**: scene summary 1 / scene summary 2` 한 줄을 붙인다. Scene summary 는 DOSI 의 shard consolidation 이 만든 요약으로, 해당 쿼리에 활성인 scene 에서 상위 3개를 slash 로 이어 붙인다. 추가 길이는 약 40~70 토큰.

**P2α — DOSI scene prompt · structure dissolved.** `renderScenePrompt(internal, { mode: 'alpha' })` 의 출력. 내부 구조체는 shard (고해상도 · 저해상도) · scene summary · street membership · dispersion · gap · anomaly 를 포함하지만, 렌더링 시 spatial naming (거리 이름, 구/동 번호, 노드 ID) 은 완전히 용해되어 `"N 개 관련 맥락"`, `"인접 2개 잠재 연결"` 같은 집계치 수준만 남는다.

**P2β — P2α + spatial naming.** 같은 내부 구조체를 `{ mode: 'beta' }` 로 렌더링. street 멤버 노드 중 centrality 높은 상위 2~3개 라벨을 `"주요 노드 [marathon · knee · PT] 근처에 5개 맥락"` 식으로 노출한다.

시스템 메시지 · 질문 위치 · 토큰 cap (기본 4000) 은 네 변종 모두 동일. Memory Context 블록만 달라진다. 이는 "prompt 조립 이외의 변수" 를 최대한 통제하기 위한 설계다.

### 3.2 α retriever — Option X (scene 구조체 동반 반환)

α 는 `resolveContext(question, 15)` 를 호출한 뒤, 반환된 고해상도+저해상도 shard 를 쿼리한 session 으로 역매핑해 세션 단위 top-k 로 집계한다. 이 때 중요한 점은 DOSI 가 prompt 조립에 필요한 내부 scene 구조체 (shard 목록, summary, 공간 힌트, dispersion 등) 를 **항상 함께 반환** 한다는 것이다 (Option X). β Chroma 를 차후 추가할 때도 같은 scene 구조체를 역매핑으로 조립해 동반 반환하기로 해두었다 — 그래야 "retrieval 은 Chroma, prompt 조립만 DOSI" 라는 조건까지 같은 harness 로 측정할 수 있다.

벤치마크 인제스트에서는 sceneShards (검색된 shard 의 형제 shard 동반) 를 **off** 로 뒀다. 각 LongMemEval 세션이 독립 scene 이라 형제 끌어오기가 distractor 로 작용했기 때문이다. 실제 서비스에서는 (한 세션에 다중 shard 가 배치되는 정상 사용 패턴) on 으로 두는 것이 맞다. 이 차이는 pilot 초기 차이점 탐색의 일부였고 본 문서의 숫자들은 모두 off 상태에서 측정되었다.

### 3.3 Generator · Judge · 예산

**Generator**: `claude-haiku-4-5-20251001`, temperature 0, max_tokens 512. Haiku 를 고른 이유는 DOSI 상위 서비스 MUNGI 의 다중 에이전트 비전에서 "가벼운 현역" 티어를 정해두었기 때문이며, 비용 절감 (500Q full 을 반복 돌리기 위함) 도 부수적이다. 품질 robustness 는 §6 Limitations · §7 Future Work 에서 다른 모델로 확장 예정.

**Judge**: `claude-sonnet-4-6`. Generator 보다 한 체급 위 모델로 self-preference bias 를 완화한다. 판정은 **2-layer**:

- **Layer 1 — containment substring prefilter (무료).** 정답 텍스트를 대소문자·구두점·공백 정규화 후 candidate 에 substring 포함되면 `confident_correct`, ground truth 있고 candidate 비어있거나 abstention 이면 `confident_wrong`. 그 외는 `gray` 로 Layer 2 로 보낸다.
- **Layer 2 — LLM grader.** Sonnet 4.6 에게 질문·정답·candidate 를 주고 JSON 으로 `{score: 0-3, missing_key_fact: bool, hallucination: bool, reason: str}` 반환을 요구. score 3 = 정확 · 2 = 실질적으로 맞음 · 1 = 부분적 접근 · 0 = 틀림.

Binary accuracy 는 `score ≥ 2` 비율, Graded mean 은 0~3 평균, Hallucination / Missing-fact 는 각 플래그 비율이다. Layer 1 이 커버하는 비중이 커질수록 비용이 줄어드는 구조이며, pilot 에서는 240 trial (60Q × 4 variants) 중 회색지대 비율이 판정 난이도에 따라 30~60% 범위를 오갔다.

Token budget 은 Memory Context 블록 기준 4000. 그 위에 system + question 이 붙는다.

### 3.4 Token 공정성 — 실험 중 드러난 문제와 대응 (투명 공개)

Pilot 을 돌리며 가장 신경 쓴 것은 "네 변종이 정말 공정한 비교인가" 였다. P2 는 구조화된 scene prompt 를 만들므로 동일 cap 안에서도 원본 session 텍스트 밀도가 P0 와 다를 수밖에 없다. 초기 pilot 에서 이 차이가 한쪽에 불리하게 쏠리는 일이 세 차례 발생했고, 그 때마다 harness 를 조정하며 다시 돌렸다. 세 run 의 token 프로파일을 배치하면 다음과 같다.

| Run (UTC) | P0 avg in | P1 avg in | P2α avg in | P2β avg in | 비고 |
|---|---|---|---|---|---|
| 2026-04-18 04:12 | 3073 | 3220 | **955** | **979** | P2 토큰 부족 — HIGH_RES_MAX 300, content cut 300자 |
| 2026-04-18 04:41 | 3073 | 3220 | 2583 | 2607 | HIGH_RES_MAX 상향 중, shard-cap 부분 해제 |
| 2026-04-18 05:01 | 3073 | 3220 | **3813** | 3837 | HIGH_RES_MAX 1200, shard-cap 제거 — 공정 |

04:12 run 의 P2 변종은 P0 의 약 32% token 으로만 평가되었다. 이는 scene prompt 의 full content 길이를 300자로 컷하는 기본값 때문이었다. 04:41 에서 HIGH_RES_MAX 를 올렸으나 shard 수 cap 이 여전히 영향을 주었고, 05:01 에서 shard-cap 을 제거해 P2 가 P0 와 동급 또는 약간 상회하는 토큰량에서 평가되도록 조정했다. Results 에서 세 run 을 모두 공개하는 이유는 독자가 각 변종의 방향성이 token 양에 따라 어떻게 움직이는지 스스로 읽을 수 있도록 하기 위함이다.

추가로, 초기에는 LLM 대신 "mock generator" 로 harness 자체의 파이프라인을 먼저 검증했다. 공개 결과에 포함된 `Generator: mock` 로그는 이런 dry-run 이며, 수치 해석에서는 제외한다.

### 3.5 Pilot → Full gating

60Q pilot 은 (a) 각 변종의 Δ **방향 신호** · (b) 판정 **안정성** · (c) **비용 추정 정확도** 세 조건을 통과해야 500Q full 로 확장한다. 현재 pilot 결과는 (a) 와 (b) 를 정성적으로 통과한 것으로 판단하며, (c) 는 500Q 에서 약 $10.5 (fair-token run 기준 $1.26 × 500/60) 로 추정, 크레딧 확보 후 돌린다. 이 gating 은 LLM 비용이 실험 설계 오류로 낭비되는 것을 막는 현실적 게이트이자, 방법론이 프로토타입에서 품질로 이행하는 조건이다.

---

## 4. Results

### 4.1 세 반복 실행 (60Q, alpha_dosi, Haiku 4.5)

같은 세션 corpus · 같은 질문 · 같은 α retrieval · 같은 LLM (temperature 0) 에서 네 변종의 수치가 어떻게 나오는지. Run 은 config 진화 순서대로 배치했다.

| Run (UTC) · Variant | Binary | Graded | Hallu | Missing | Avg In | Avg Out |
|---|---|---|---|---|---|---|
| **04:12** · P0 | 38.3% | 1.23 | 26.7% | 40.0% | 3073 | 88 |
| **04:12** · P1 | **43.3%** | **1.37** | 21.7% | 31.7% | 3220 | 90 |
| **04:12** · P2α | 30.0% | 0.93 | **16.7%** | 40.0% | 955† | 104 |
| **04:12** · P2β | 28.3% | 0.95 | 16.7% | 45.0% | 979† | 103 |
| **04:41** · P0 | 38.3% | 1.23 | 30.0% | 41.7% | 3073 | 87 |
| **04:41** · P1 | 41.7% | 1.32 | 23.3% | 33.3% | 3220 | 90 |
| **04:41** · P2α | 41.7% | 1.23 | 16.7% | 31.7% | 2583 | 115 |
| **04:41** · P2β | 36.7% | 1.12 | 20.0% | 38.3% | 2607 | 119 |
| **05:01** · P0 | 38.3% | 1.23 | 25.0% | 40.0% | 3073 | 88 |
| **05:01** · P1 | 41.7% | 1.33 | 25.0% | 35.0% | 3220 | 92 |
| **05:01** · P2α | 41.7% | 1.28 | **15.0%** | 33.3% | 3813 | 120 |
| **05:01** · P2β | 40.0% | 1.27 | 15.0% | 35.0% | 3837 | 120 |

† P2 token-starved run. 해석 시 주의 — §3.4 참조.

### 4.2 핵심 Δ — P1 finding (P1 − P0)

| Run | ΔBinary | ΔGraded | ΔHallu | ΔMissing |
|---|---|---|---|---|
| 04:12 | **+5.0 %p** | **+0.13** | −5.0 %p | −8.3 %p |
| 04:41 | +3.3 %p | +0.08 | −6.7 %p | −8.4 %p |
| 05:01 | +3.3 %p | +0.10 | 0.0 %p | −5.0 %p |

세 run 모두에서 Binary 와 Graded 는 양의 방향으로 일관되었다. Missing-fact 도 세 run 모두에서 감소했다. Hallucination 은 두 run 에서 뚜렷이 감소, 한 run (05:01) 에서는 변화 없음. Graded 신호가 세 run 에 걸쳐 +0.08 ~ +0.13 구간에 안정적으로 놓인 것이 — 60Q 표본치고는 — 인상적이다. 추가되는 토큰량은 Avg In 차이가 147 토큰 (3220 − 3073) 으로, 대략 scene summary 한 줄 + 헤더 분량이다.

### 4.3 P2α finding (P2α − P0) — hallucination 축

| Run | ΔBinary | ΔGraded | ΔHallu | ΔMissing |
|---|---|---|---|---|
| 04:12 † | −8.3 %p | −0.30 | −10.0 %p | 0.0 %p |
| 04:41 | +3.3 %p | 0.00 | **−13.3 %p** | −10.0 %p |
| 05:01 | +3.3 %p | +0.05 | **−10.0 %p** | −6.7 %p |

† P2 token-starved.

공정한 토큰량이 확보된 두 run (04:41, 05:01) 에서, P2α 는 accuracy 는 P1 과 비슷한 수준을 유지하면서 **hallucination 을 10~13 %p 감소** 시켰다. 이는 "구조화된 context 가 LLM 을 grounded 로 유지한다" 는 해석과 일치한다. 정확도만 보는 벤치마크에서는 P2α 의 가치가 보이지 않고 P1 과 무승부로 보인다 — 이것이 이 방법론이 잡아내는 "숨은 기여" 의 한 예다.

### 4.4 P2β (spatial naming 노출) — 한 표 · 한 문단

| Run | ΔBinary (P2β − P2α) | ΔGraded | ΔHallu | ΔMissing |
|---|---|---|---|---|
| 04:12 | −1.7 %p | +0.02 | 0.0 %p | +5.0 %p |
| 04:41 | −5.0 %p | −0.11 | +3.3 %p | +6.7 %p |
| 05:01 | −1.7 %p | −0.01 | 0.0 %p | +1.7 %p |

세 run 중 두 run 에서 β (spatial naming 노출) 가 α (익명 집계치) 보다 미세하게 낮았다. 효과 크기는 작고 60Q 표본이므로 단언은 하지 않는다. 다만 방향이 세 번 모두 "β ≤ α" 였다는 점은, DOSI 가 처음부터 지켜온 R-I9/R-I10 (내부 공간 주소를 LLM 출력에도 사용자 출력에도 내보내지 않는다) 설계 원칙과 정합적이다. 이 축은 Full 500Q 에서 다시 측정한다.

### 4.5 비용 · 시간

Pilot 한 회 (240 trial) 약 13 분, $0.90 ~ $1.26 (Haiku 4.5 gen + Sonnet 4.6 layer 2; 04:12 token-starved run 이 비용 하단을 차지하고, 공정 토큰 run 은 $1.10 ~ $1.26 구간). Layer 1 containment prefilter 가 무료 판정을 절반 전후 처리하기에 judge 비용이 절감된다. 공정한 토큰 기준 (05:01) 으로는 P2α 가 P0 대비 약 +24% token input 을 쓰되 hallucination 을 10%p 낮춘다 — 축에 따라 가치 판단이 달라지는 trade-off 다.

---

## 5. Discussion

### 5.1 "Add-on" vs "replacement" — 그리고 질문 유형별 분기

세 run 에 걸쳐 P1 이 P2 변종들보다 Graded mean **전체 평균** 에서 미세하게 우위를 보였다는 관찰을 단순히 "원본 + 경량 meta 가 항상 더 낫다" 로 읽으면 사실의 절반만 보는 것이다. 질문 유형별로 풀어보면 승자가 뚜렷하게 갈린다 (data-appendix §4 참조).

| 질문 유형 (05:01 fair-token run) | P0/P1 우위 | P2α 우위 |
|---|---|---|
| single-session-assistant (답이 AI 의 과거 응답에 있음) | **3.00** vs 1.20 | — |
| single-session-user | **2.10** vs 0.60 | — |
| knowledge-update | 0.90 | **1.20** |
| multi-session | 0.60 | **1.30** |
| single-session-preference | 0.60 | **1.40** |
| temporal-reasoning | 0.90 | **2.00** |

해석은 다음과 같다. **single-session-assistant** 처럼 답이 AI 의 과거 발화 안에 *원문 그대로* 들어있는 유형에서는 verbatim (P0/P1) 이 결정적이다 — P2 가 원문을 요약·재구성하면 그 원문 표현 자체가 사라진다. 반면 **multi-session · temporal-reasoning · preference · knowledge-update** 처럼 여러 세션을 엮거나 시간 축을 따라가야 하는 유형에서는 P2α 의 구조화된 context (관련 기억 / 배경 맥락 / 인접 맥락 / 잠재 연결 / 영역 분포) 가 verbatim 으로는 흩어져 보이는 신호를 묶어준다. 두 효과가 평균을 내면 미세하게 P1 이 우위처럼 보이지만, 실제로는 **두 변종이 각자 다른 일을 잘하는 것** 이다.

엔지니어링적 함의는 두 가지다. 첫째, LongMemEval 의 유형 mix 가 verbatim 친화적 질문에 약간 편중되어 있어 평균 지표가 P1 을 우대하는 면이 있다 — 다른 task mix (예: 멀티홉·시간추적 비중이 높은 평가) 에서는 P2α 평균 우위가 나올 가능성이 높다. 둘째, 더 흥미로운 방향은 **adaptive prompt routing** — 질문이 들어왔을 때 그 유형(또는 retrieval 결과의 분산도) 을 보고 P1 ↔ P2α 사이에서 전환하는 것이다. DOSI 의 dispersion 신호 (focused / moderate / cross-context, §2.2 ARCHITECTURE 참조) 가 이미 이 routing 의 한 입력이 될 수 있다. 본 보고는 routing 자체를 설계하지 않지만, 결과는 그 방향이 합리적임을 시사한다.

### 5.2 Hallucination 축 — 구조의 독점적 기여

Hallucination 만 떼어보면 P2α 가 모든 run 에서 일관된 우위를 보인다 (P0 대비 -10 ~ -13 %p, P1 대비 -5 ~ -10 %p). 이는 질문 유형 분기와 별도로 모든 유형에서 관찰되는 효과로 보인다 (qtype × hallucination 분해는 향후 Full 500Q 에서 재확인). 가설은 단순하다 — 구조화된 섹션 (관련 기억 / 배경 / 인접 / 잠재 / 최근 활발) 과 집계치 (N 개 관련 맥락, 영역 분포, 거리 밀집 힌트) 가 LLM 에게 "이 정보가 어디서 왔는지, 얼마나 강한 신호인지" 의 메타 감각을 주어, 추가 정보를 *꾸며내기* 보다는 *모름을 인정하기* 또는 *주어진 범위 내에서 답하기* 쪽으로 기울게 한다는 것이다. 정확도만 보는 벤치에서는 보이지 않지만, 실서비스의 신뢰성 축에서는 결정적인 기여다.

### 5.3 방법론이 잡아내는 것 — retrieval recall 이 놓치는 축

같은 retrieval 위에서 prompt 조립만 바꾼 ablation 이 없었다면, P1 의 +0.10 graded 이득은 "embedding 모델 하나 바꿔서 R@5 가 움직였다" 와 구분되지 않는다. 본 harness 는 retrieval 을 고정하고 prompt layer 만 바꾸므로, 신호의 출처가 prompt 조립 쪽이라는 것을 구조적으로 보장한다. 이는 "구조화된 memory layer 의 기여" 를 정량화할 수 있는 드문 장치다.

추가로 2-layer judge 는 대규모 LLM 판정 비용을 반으로 줄이면서도 graded granularity (0~3) 를 유지한다. Layer 1 은 정답/오답이 명확한 케이스에서 무료로 동작하고, Layer 2 는 회색지대에서만 비용을 지불한다. Token 공정성 protocol (§3.4) 은 비교의 신뢰도를 올리는 부수효과로, "P2 가 불리한 이유가 구조 때문인가 token 때문인가" 라는 흔한 혼동을 차단한다.

### 5.4 R-I9/R-I10 의 실증

P2β 가 Binary 기준 세 run 모두 · Graded 기준 세 run 중 두 run 에서 P2α 보다 미세하게 나쁘다는 관찰은, DOSI 가 처음부터 지켜온 "내부 indexing 은 LLM 이든 사용자든 출력 표면에 내보내지 않는다" 는 원칙의 실증적 뒷받침이다. 이 원칙은 원래 신뢰성 · 사용자 경험의 이유로 채택되었으나, 성능 면에서도 손해가 아니(오히려 이득일 가능성) 라는 데이터가 처음 나왔다. 60Q 표본에서의 약 신호임을 다시 강조한다.

### 5.5 경제성

P1 = P0 + ~50 토큰. Haiku 4.5 기준 추가 비용은 세션당 수 원 단위 이하이며, 효과 대비 비용은 사실상 무료다. P2α 는 +24% input 이지만 hallucination 감소가 실제 서비스 맥락에서 중요한 신뢰성 축을 커버하므로, 비용 대비 가치가 task 특성에 따라 정당화된다. 이 경제성 판단은 본 pilot 의 LongMemEval 범위에 한정된다.

---

## 6. Limitations

**표본 크기.** 60Q pilot 이다. 세 반복 실행에서 방향이 일관되지만, 60Q 수준에서의 ±3~5 %p 편차는 우연 변동과 구조 신호를 명확히 분리하기 어렵다. 본 보고의 수치는 "방향 신호" 로만 해석해야 하며, 통계적 유의성 주장은 500Q full 이후에 한다.

**단일 generator.** Claude Haiku 4.5 하나만 돌렸다. 다른 family (GPT-4o-mini, Gemini Flash) 에서 prompt 조립 감수성이 다를 수 있다. 특히 structural cue 에 대한 민감도는 모델마다 달라서, P2α 의 hallucination 감소가 Haiku 의 특성인지 일반적인 기여인지는 다중 generator 확인이 필요하다.

**α 단독 측정.** β Chroma retrieval 경로는 설계되어 있으나 아직 돌리지 않았다. "retrieval 이 바뀌어도 prompt 조립의 기여가 유지되는가" 를 검증하려면 α/β 모두에서 같은 Δ 방향이 재현되어야 한다. 본 pilot 은 α 내부 비교에 한정된다.

**LongMemEval 특성.** 주로 사실 검색형 질문 (user 의 과거 발화·속성·수치를 찾아내는 유형) 이 많다. 멀티홉 추론, 장기 시간 추적, 행동 변화 감지 등에서는 prompt 조립의 기여 구조가 다를 수 있다.

**Judge auto-correlation.** Sonnet 4.6 이 Haiku 4.5 의 답변을 평가한다. 동일 family 간의 style preference 가 judging 에 스며들 가능성은 구조적으로 남아 있다 (self-preference 완화를 위해 한 체급 위 모델을 골랐으나 완전한 독립은 아니다). Future 에서는 non-Anthropic judge (예: GPT-4) 로 교차 검증이 필요하다.

**Token 공정성의 잔여 차이.** 05:01 run 에서 P2α 가 P0 보다 약 +24% token 이다. 완전한 token equality 는 달성되지 않았고, 이 차이가 결과에 얼마나 기여하는지 분리하려면 token 을 양쪽에서 균등하게 sweep 하는 후속 실험이 필요하다.

**sceneShards off.** LongMemEval 특성 (각 세션이 독립 scene) 에 맞춰 off 로 뒀다. 실제 서비스 (한 세션 내 다중 shard) 에서는 on 이 맞고, 그 조건에서 P1/P2 기여가 어떻게 달라지는지 별도 측정해야 한다.

---

## 7. Future Work

**Full 500Q benchmark.** Pilot gating (방향 · 안정성 · 비용) 을 통과했으므로 다음 단계는 LongMemEval oracle 500Q 전체에서 같은 4변종을 돌리는 것. Δ 의 신뢰구간을 좁혀 "약 신호" 에서 "유의 신호" 로 끌어올린다.

**다 generator robustness.** GPT-4o-mini · Gemini 2.5 Flash · (가능하면) 오픈소스 가벼운 모델 한둘에서 같은 harness 를 돌린다. P1 / P2α 의 Δ 방향이 모델 family 를 넘어 유지되는지 확인.

**β Chroma co-measurement.** ChromaDB verbatim + MemPalace 식 top-k concat 을 β retriever 로 올리고, Option X 로 DOSI scene 구조체를 역매핑해 함께 반환. 이렇게 하면 α/β × P0/P1/P2α/P2β 의 8변종 매트릭스가 완성된다 — "retrieval 경로와 무관하게 DOSI prompt 조립이 이득을 주는가" 의 독립 증명이 된다.

**5-axis rerank axis-removal ablation.** resolveContext 의 5축 (base · coherence · ancestry · recency · scene) 중 하나씩 빼서 retrieval recall 과 prompt 조립 기여가 어떻게 움직이는지 분해. 축의 상대 기여 순위를 측정한다.

**Session-scale stress test.** LongMemEval oracle 의 100 세션 규모를 넘어 수백~수천 세션이 축적된 corpus 에서 같은 방법론을 돌린다. DOSI 의 공간 구조가 이 규모에서 어떻게 거동하는지, P2α 의 hallucination 감소가 규모와 함께 증폭되는지 관찰.

**Judge 교차검증.** 판정에 non-Anthropic judge (GPT-4o 등) 를 병치해, 2-layer 결과의 판정 auto-correlation 을 정량화한다.

---

## 8. 재현 가능성

```bash
cd mcp-server
npm install
export ANTHROPIC_API_KEY=...

# Pilot (60Q, ≈13분, ≈$1.3)
npx tsx benchmark/ablation/run-qa-ablation.ts --sample

# Full (500Q, ≈2시간, ≈$11)
npx tsx benchmark/ablation/run-qa-ablation.ts
```

주요 모듈은 `benchmark/ablation/` 하위다.

| 파일 | 역할 |
|---|---|
| `types.ts` | PromptVariant · Retriever · Judge · TrialResult 공유 타입 |
| `prompt-variants.ts` | P0 / P1 / P2α / P2β 빌더 (공정 비교 보장) |
| `judge.ts` | 2-layer judge (containment + Sonnet 4.6 grader) |
| `retrieval-alpha.ts` | α — DOSI resolveContext 래퍼 (Option X scene 동반 반환) |
| `harness.ts` | Trial 루프 · 집계 · 결과 JSON+MD 저장 |
| `run-qa-ablation.ts` | 메인 runner (CLI 진입점) |
| `results/ablation/ablation-*.json` | trial-level 원시 기록 |
| `results/ablation/ablation-*.md` | 집계 리포트 |

3 반복 실행의 원시 수치는 `paper/data-appendix.md` 에 표로 정리한다.

---

## License & Credits

코드 · 데이터 · 본 문서 모두 **MIT**. DOSI 는 MUNGI 서비스의 엔진 레이어로 개발되었으며, 본 실험은 DOSI 내부 방법론 증명 실험 (다) 에 해당한다 (MUNGI 자체는 본 범위 밖).

데이터셋: [LongMemEval (Wu et al., 2024)](https://github.com/xiaowu0162/LongMemEval) oracle split.
모델: Anthropic [Claude Haiku 4.5](https://www.anthropic.com/claude) (generator), [Claude Sonnet 4.6](https://www.anthropic.com/claude) (judge).
관련 시스템 참고: [MemPalace](https://arxiv.org/abs/...), [Mem0](https://mem0.ai), [Zep](https://www.getzep.com/), [MemGPT](https://arxiv.org/abs/2310.08560) (공개 논문·repo 링크는 실제 commit 시 확인 후 채움).

---

## 부속 문서

- **[paper/data-appendix.md](./data-appendix.md)** — 3 run 의 원시 trial 수치 요약
- **[mcp-server/ARCHITECTURE.md](../ARCHITECTURE.md)** — DOSI 엔진 설계 결정 전체 기록
- **[mcp-server/HANDOFF.md](../HANDOFF.md)** — 엔진 현재 상태 · 남은 과제
