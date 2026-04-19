#!/usr/bin/env bash
# ============================================================
# Phase III v1.0 · 로컬 (Mac) 검증 스크립트 (2026-04-18)
# ============================================================
# Mac 환경 전제: sharp 네이티브 바이너리 설치 완료 → embedding 작동.
# sandbox (linux-arm64v8) 에선 sharp 없어서 BM25 fallback 만 검증 가능했음.
# 이 스크립트가 full embedding 경로 + LLM QA ablation 까지 커버.
#
# 사용:
#   ./local-run-phase-iii.sh [stage]
#
# stage:
#   all           (default) 모든 단계 순서대로
#   compile       TypeScript 컴파일 체크
#   smoke         sandbox smoke 재실행 (embedding 포함 버전)
#   retrieval     60Q retrieval-quality (γ thesis 재확인 + Phase III 영향)
#   ablation      60Q QA ablation — P0/P1/P2β/P2β_v3 (V1 vs V3)
#   rewriter      query rewriter off vs heuristic
#   env-sweep     주요 env 플래그 sweep (maxTokens · highResMax)
#
# 환경변수:
#   ANTHROPIC_API_KEY  : QA ablation 에 필요 (stage=ablation 만)
#   DOSI_DATA_DIR      : engine 데이터 디렉터리 (기본 /tmp/dosi-local-$(date +%s))
#
# 결과:
#   benchmark/results/ablation/ablation-*.md (QA ablation)
#   benchmark/results/diagnose/retrieval-quality-*.json (retrieval-quality)
# ============================================================

set -euo pipefail
cd "$(dirname "$0")"

STAGE="${1:-all}"
NOW="$(date +%Y-%m-%d_%H%M%S)"
export DOSI_DATA_DIR="${DOSI_DATA_DIR:-/tmp/dosi-local-${NOW}}"
mkdir -p "${DOSI_DATA_DIR}"

echo "════════════════════════════════════════════════════════"
echo " Phase III v1.0 로컬 검증 · stage=${STAGE}"
echo " DOSI_DATA_DIR=${DOSI_DATA_DIR}"
echo "════════════════════════════════════════════════════════"

# ────────────────────────────────────────────────
run_compile() {
  echo
  echo "══ 1. TypeScript 컴파일 ═══════════════════════════════"
  npx tsc --noEmit
  echo "   ✅ EXIT=$?"
}

run_smoke() {
  echo
  echo "══ 2. Citation smoke (embedding 포함) ═════════════════"
  npx tsx src/test-citation-smoke.ts \
    2>&1 | grep -E "scenes formed|citations:|scene#|✅|❌|rewrite\(" | tail -20

  echo
  echo "══ 2b. V3 layout smoke ════════════════════════════════"
  npx tsx src/test-v3-layout-smoke.ts \
    2>&1 | grep -E "✅|❌|시 그룹\)|[vV]3" | tail -15
}

run_retrieval() {
  echo
  echo "══ 3. Retrieval quality (γ thesis · handoff sweep) ════"
  echo "    60Q LongMemEval oracle_50, embedding 포함"
  echo
  echo "    🎯 Phase II baseline (15:19 Mac): hit@1 71.7 · hit@5 90.0 · MRR 0.7867 (γ)"
  echo "       async 타이밍 가설 검증 — 이 수치 재현되면 원인 확정"
  echo
  echo "--- 3a. all vs gamma (γ 재현) ---"
  npx tsx benchmark/ablation/diagnose-retrieval-quality.ts \
    --sample --topk 5 --modes off --handoff all,gamma \
    2>&1 | grep -E "전체 집계|mode · sp|off·off|카테고리별|MRR" | tail -15

  echo
  echo "--- 3b. V3 layout (Phase III) retrieval 영향 확인 ---"
  echo "    V1 (default)"
  DOSI_PROMPT_LAYOUT=flat npx tsx benchmark/ablation/diagnose-retrieval-quality.ts \
    --sample --topk 5 --modes off --handoff gamma \
    2>&1 | grep -E "전체 집계|off·off·gamma" | tail -3
  echo "    V3 (scene-grouped)"
  DOSI_PROMPT_LAYOUT=scene-grouped npx tsx benchmark/ablation/diagnose-retrieval-quality.ts \
    --sample --topk 5 --modes off --handoff gamma \
    2>&1 | grep -E "전체 집계|off·off·gamma" | tail -3
  echo
  echo "    ⚠ retrieval-quality 는 prompt 렌더링 전 단계 → V1/V3 수치 동일해야 정상"
}

preflight_api_key() {
  # 2026-04-18 추가: 300 trial 이 401 로 전부 실패하는 사고 방지용 사전 검증.
  # 이전 세션에서 paste 도중 prefix 소실 → 401 × 5 → abort 경험 반영.
  if [[ -z "${ANTHROPIC_API_KEY:-}" ]]; then
    echo "    ❌ ANTHROPIC_API_KEY 미설정."
    echo "       export ANTHROPIC_API_KEY=sk-ant-api03-..."
    return 1
  fi
  local prefix="${ANTHROPIC_API_KEY:0:13}"
  if [[ "${prefix}" != "sk-ant-api03-" ]]; then
    echo "    ❌ prefix 이상: '${prefix}...'"
    echo "       Anthropic key 는 반드시 'sk-ant-api03-' 로 시작. paste 시 앞부분 손실 가능성."
    return 1
  fi
  local len="${#ANTHROPIC_API_KEY}"
  if (( len < 100 || len > 120 )); then
    echo "    ❌ 길이 이상: ${len} (정상 ~108)"
    return 1
  fi
  echo "    · key prefix OK (sk-ant-api03-) · length=${len}"
  # curl 1 token 테스트 — 실제 인증 통과 여부 확인
  local resp
  resp=$(curl -sS -w "\n__STATUS__%{http_code}" https://api.anthropic.com/v1/messages \
    -H "x-api-key: $ANTHROPIC_API_KEY" \
    -H "anthropic-version: 2023-06-01" \
    -H "content-type: application/json" \
    -d '{"model":"claude-haiku-4-5-20251001","max_tokens":1,"messages":[{"role":"user","content":"."}]}' \
    2>&1)
  local status="${resp##*__STATUS__}"
  if [[ "${status}" != "200" ]]; then
    echo "    ❌ curl 인증 실패 (HTTP ${status})"
    echo "       응답: ${resp%__STATUS__*}" | head -c 200
    echo
    echo "       console.anthropic.com 에서 key active 여부 + billing 확인."
    return 1
  fi
  echo "    ✅ API key 유효 (curl 200 OK)"
  return 0
}

run_ablation() {
  echo
  echo "══ 4. QA Ablation · P0/P1/P2β/P2β_v3 (60Q × 5 variants) ══"
  echo
  echo "── 4-pre. API key 사전 검증 ──"
  if ! preflight_api_key; then
    echo
    echo "    ablation abort — 300 trial 전량 실패 방지."
    return 1
  fi

  echo "    generator=claude-haiku-4-5 · judge=claude-sonnet-4-6"
  echo "    기본 variants: P0, P1, P2_beta, P2_beta_v3 (V3 추가)"
  echo "    예상 비용 ~\$0.60 · 소요 ~8 min"

  # ALL_PROMPT_VARIANTS 에 P2_beta_v3 가 추가됨 → harness 가 자동 포함.
  # --only-alpha 플래그는 α retriever 만 사용 (현재 β 미구현 상태 가정).
  npx tsx benchmark/ablation/run-qa-ablation.ts --sample --only-alpha --topk 5
}

run_rewriter_sweep() {
  echo
  echo "══ 5. Query rewriter · off vs heuristic vs llm ════════════"
  echo "--- 5a. off (baseline) ---"
  DOSI_QUERY_REWRITE=off npx tsx benchmark/ablation/diagnose-retrieval-quality.ts \
    --sample --topk 5 --modes off --handoff gamma \
    2>&1 | grep -E "전체 집계|off·off·gamma" | tail -3
  echo "--- 5b. heuristic (LongMemEval 어휘 매칭 기대 낮음) ---"
  DOSI_QUERY_REWRITE=heuristic npx tsx benchmark/ablation/diagnose-retrieval-quality.ts \
    --sample --topk 5 --modes off --handoff gamma \
    2>&1 | grep -E "전체 집계|off·off·gamma" | tail -3
  if [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then
    echo "--- 5c. llm (Haiku 1-shot, ★ 핵심 검증) ---"
    echo "    ⚠ 60Q × Haiku query ~\$0.03 · 반복 실행 시 캐시 hit"
    echo "    캐시 경로: \${DOSI_DATA_DIR:-~/.dosi}/rewrite-cache.json"
    DOSI_QUERY_REWRITE=llm npx tsx benchmark/ablation/diagnose-retrieval-quality.ts \
      --sample --topk 5 --modes off --handoff gamma \
      2>&1 | grep -E "전체 집계|off·off·gamma|카테고리별|dosi-rewriter" | tail -15
  else
    echo "--- 5c. llm SKIP (ANTHROPIC_API_KEY 미설정) ---"
    echo "    설정 후 재실행: ANTHROPIC_API_KEY=sk-ant-... $0 rewriter"
  fi
  echo
  echo "    ℹ heuristic 은 한국어 smoke fixture 전용 — LongMemEval 영어 에선 효과 0 예상"
  echo "    ℹ llm 은 4Q structural miss 타겟 — hit@5 +5-10pp 기대"
}

run_env_sweep() {
  echo
  echo "══ 6. env 파라미터 sweep ══════════════════════════════"
  echo "    HIGH_RES_MAX 600 vs 1200 · TOKEN_BUDGET 2000 vs 4000"
  for HRM in 600 1200; do
    for TB in 2000 4000; do
      echo "--- HRM=${HRM} · TB=${TB} ---"
      DOSI_HIGH_RES_MAX=${HRM} DOSI_TOKEN_BUDGET=${TB} \
        npx tsx benchmark/ablation/diagnose-retrieval-quality.ts \
        --sample --topk 5 --modes off --handoff gamma \
        2>&1 | grep -E "전체 집계|off·off·gamma" | tail -3
    done
  done
}

# ────────────────────────────────────────────────
case "${STAGE}" in
  all)
    run_compile
    run_smoke
    run_retrieval
    run_rewriter_sweep
    run_ablation
    ;;
  compile)    run_compile ;;
  smoke)      run_smoke ;;
  retrieval)  run_retrieval ;;
  ablation)   run_ablation ;;
  rewriter)   run_rewriter_sweep ;;
  env-sweep)  run_env_sweep ;;
  *)
    echo "❌ 알 수 없는 stage: ${STAGE}"
    echo "사용: $0 [all|compile|smoke|retrieval|ablation|rewriter|env-sweep]"
    exit 1
    ;;
esac

echo
echo "════════════════════════════════════════════════════════"
echo " 완료. 결과는 benchmark/results/ 디렉터리 참조"
echo "════════════════════════════════════════════════════════"
