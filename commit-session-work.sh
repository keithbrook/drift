#!/bin/bash
# ============================================================
# DOSI 세션 작업 commit 스크립트
# 작성: 2026-04-18 (DOSI 세션 말미 · sandbox 가 index.lock 못 지워서 Mac 전용)
#
# 사용법:
#   cd ~/Desktop/agent-os/mcp-server
#   bash commit-session-work.sh
#
# 효과: 이번 세션 + 이전 세션들의 누적 작업을 5-6 개 logical commit 으로 남김.
# ============================================================

set -e

cd "$(dirname "$0")"
REPO="$(pwd)"
echo "📁 repo: $REPO"

# ── 0. stale lock 제거 ──
if [ -f .git/index.lock ]; then
  echo "🔓 stale index.lock 제거"
  rm -f .git/index.lock
fi

# ── 1. .gitignore 확정 ──
cat > .gitignore <<'EOF'
node_modules/
dist/
*.tsbuildinfo
.DS_Store

# local ingest / runtime data
.dosi-data/
data-graph.json
data-shards.json

# benchmark heavy artifacts (dataset + experiment outputs — local only)
benchmark/data/
benchmark/LongMemEval/
benchmark/results/

# env
.env
.env.local
EOF

# ── 2. 현재 상태 점검 ──
echo ""
echo "📊 현재 변경 요약:"
git status --short | head -30
echo ""

# ── 3. Commit 1: .gitignore ──
git add .gitignore
if ! git diff --cached --quiet; then
  git commit -m "chore: .gitignore — local data · benchmark heavy artifacts 제외"
fi

# ── 4. Commit 2: core engine (src/) ──
# README 도 함께 포함 (프로젝트 설명)
git add src/ README.md
git commit -m "feat(engine): DOSI v0.9 — Phase I DistrictUnit + Phase II γ scene scope + D3' extended stopword

핵심 설계:
- γ handoffMode default: scene scope + query rerank (Binary +2.1pp monotonic)
- sceneAdj: content Jaccard ≥ 0.10 · 10 components on 60Q
- scenePropagation off default (propagation 기각 — pseudo-bridge · noise)
- DistrictUnit 능동 배정 (off/similarity/urban_plan) — retrieval 영향 0 확인 (dormant)
- D3': sceneAdjDfRatio env (extended stopword · 어시스턴트 filler 제거)
- G1 PromptRenderer (R-I9/10 경계)
- Bulk ingest mode · chunkSync · centroid placement fallback
- Streets/LPA deprecated (conversational data 에서 1 덩이로 수렴)
- 주소 체계 단순화 (domain + districtId) · bunji · dong 제거

공개 메서드 추가:
- setDistrictMode · setScenePropagation · setSceneAdjDfRatio
- getDistrictRegistrySnapshot · getSceneNetworkSnapshot · getSpatialFlowSnapshot
- getSceneAnchorShards · searchSeedShards

검증 (LongMemEval 60Q P2β + γ):
- Binary 38.3% (+2.1pp vs raw handoff)
- Hallucination 16.7%, Missing fact 31.7%

Ref: ARCHITECTURE.md §14, §15"

# ── 5. Commit 3: benchmark harness + diagnostics ──
git add benchmark/ablation/
git add benchmark/diagnose-spatial.ts benchmark/run-answer-bench.ts benchmark/run-benchmark.ts 2>/dev/null || true
git add benchmark/download_longmemeval.sh 2>/dev/null || true
git commit -m "feat(bench): QA ablation harness + 진단 스크립트 suite (Phase I · II · D3' · 자기장)

ablation/:
- retrieval-alpha: γ default · handoffMode 4-way (all/anchor/beta/gamma)
- prompt-variants: P0/P1/P2α/P2β
- judge: 2-layer (containment + graded 0~3)
- generator: Anthropic fetch-based (no SDK)
- harness: district × scenePropagation × handoff sweep
- run-qa-ablation: CLI entry with --districts/--scenepropagation/--handoff/--cleanadj

진단 (diagnose-*.ts):
- retrieval-quality: hit@k per mode (LLM 우회)
- spatial-flow: A' metrics (구 purity · 거리 bridge · 자기장 · scene 분산)
- domain-street: 시 + 거리 조합 가능성
- lpa-sweep: edge threshold sweep (실패 기록)
- scene-state: scene cluster 상태
- scene-network: sceneAdj 원자재
- gamma-failures: γ improved/regressed/failure 분해
- scene-idf: extended stopword 분석 (D2' / D3')

학습 (study-*.ts):
- scene-network: scene 구조 · 생활권 · hub/isolated 분석
- field-intensity: 자기장 개념 first probe
- field-pilot: IDF 가중 edge + weighted LPA (F1 pilot)

결과 (.gitignore · local 만):
- 60Q × 4 prompt × 2 handoff ablation 다수 run
- diagnose 결과 JSON"

# ── 6. Commit 4: documentation ──
git add ARCHITECTURE.md HANDOFF.md NEXT-SESSION-PROMPT.md PAPER-SESSION-PROMPT.md CROSS-SESSION-NOTE.md MOIM-DESIGN-PROMPT.md
git add PILOT-RUN.md LOCAL-BENCH-RUN.md 2>/dev/null || true
git add docs/ 2>/dev/null || true
git commit -m "docs: DOSI 문서 세트 (ARCHITECTURE · HANDOFF · 세션 인수인계 · 논문)

ARCHITECTURE.md:
- §0 네이밍 · 시스템 계층 (DOMO · DOSI · MOIM · MUNGI)
- §14 Phase I · II 결과 + γ 설계 승격
- §14.4.1 D3' 후속 — pseudo-bridge 원인 분석
- §14.5 DOSI 정체성 재정리
- §15 자기장 (Field) 개념 재정립 — scene formation force, not propagation
- §15.8 F1 Pilot 결과 — IDF 가중 + weighted LPA 실패

HANDOFF.md:
- §0 네이밍 · Citation-based reasoning
- §0.5 ★ DOSI ↔ MOIM 역할 분리 (필독)
- §8 Part A/B — 세션 작업 요약
- Phase IV 대기 · citation 시스템 · 유동인구 등 개선 후보

세션 인수인계:
- NEXT-SESSION-PROMPT.md: Phase III citation + 버전업 계획 (v0.9 → v2.0)
- CROSS-SESSION-NOTE.md: 다른 세션 작업자에게 · 경계/금지사항
- MOIM-DESIGN-PROMPT.md: MOIM (ARE) 설계 세션 프롬프트
- PAPER-SESSION-PROMPT.md: 4-가설 narrative (3 실패 + 1 승리)

DOMO 계층:
  MUNGI → DOMO = DOSI (SCE · 이 저장소) + MOIM (ARE · 별도 세션)"

# ── 7. Commit 5: scripts · paper · package ──
git add setup.sh local-run-phase-iii.sh 2>/dev/null || true
git add paper/ 2>/dev/null || true
git add package.json package-lock.json 2>/dev/null || true
git commit -m "build: setup script · Mac pilot run script · paper draft · package deps" 2>/dev/null || echo "  (5번: 변경 없음 skip)"

# ── 8. 나머지 정리 ──
git add -A
git commit -m "chore: 잔여 파일 (scripts · templates · misc)" 2>/dev/null || echo "  (6번: 변경 없음 skip)"

echo ""
echo "═══════════════════════════════════════════════════"
echo "✅ Commit 완료"
echo "═══════════════════════════════════════════════════"
git log --oneline -10
echo ""
echo "origin 으로 push:  git push origin main"
