#!/usr/bin/env tsx
/**
 * 시드 스크립트 — 기존 agent-os 그래프 데이터를 MCP JSON 형식으로 변환.
 *
 * 사용법: cd mcp-server && npx tsx src/seed-from-app.ts
 *
 * 이 스크립트는 ../src/data/ 를 직접 import하지 않고 (Vite/React 종속),
 * 대신 stdin에서 노드/엣지 JSON을 받거나, 하드코딩된 기본 도메인을 세팅합니다.
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import type { MemoryGraph, GraphNode } from './types.js';

const DATA_DIR =
  process.env.DRIFT_DATA_DIR ?? join(homedir(), '.drift');
mkdirSync(DATA_DIR, { recursive: true });

const graphPath = join(DATA_DIR, 'graph.json');

// 기존 그래프 로드 (있으면)
let graph: MemoryGraph = { nodes: [], edges: [], domains: {} };
if (existsSync(graphPath)) {
  try {
    graph = JSON.parse(readFileSync(graphPath, 'utf-8'));
    console.log(`기존 그래프 로드: ${graph.nodes.length}개 노드`);
  } catch {
    console.log('기존 그래프 파싱 실패, 새로 생성');
  }
}

// 기본 도메인 설정 (아직 없으면)
const DEFAULT_DOMAINS: Record<string, { label: string; color: string }> = {
  '건강': { label: '건강', color: '#bad4ba' },
  '업무': { label: '업무', color: '#bac4d4' },
  '성장': { label: '성장', color: '#d4caba' },
};

for (const [key, meta] of Object.entries(DEFAULT_DOMAINS)) {
  if (!graph.domains[key]) {
    graph.domains[key] = meta;
  }
}

// stdin에서 추가 노드 받기 (파이프)
if (!process.stdin.isTTY) {
  let data = '';
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk) => (data += chunk));
  process.stdin.on('end', () => {
    try {
      const imported = JSON.parse(data) as {
        nodes?: GraphNode[];
        edges?: Array<{ source: string; target: string }>;
      };
      if (imported.nodes) {
        const existingIds = new Set(graph.nodes.map((n) => n.id));
        let added = 0;
        for (const n of imported.nodes) {
          if (!existingIds.has(n.id)) {
            graph.nodes.push(n);
            added++;
          }
        }
        console.log(`stdin에서 ${added}개 노드 추가`);
      }
      if (imported.edges) {
        const existingEdges = new Set(
          graph.edges.map((e) => `${e.source}->${e.target}`)
        );
        let added = 0;
        for (const e of imported.edges) {
          const key = `${e.source}->${e.target}`;
          if (!existingEdges.has(key)) {
            graph.edges.push(e);
            added++;
          }
        }
        console.log(`stdin에서 ${added}개 엣지 추가`);
      }
    } catch (err) {
      console.error('stdin JSON 파싱 실패:', err);
    }
    save();
  });
} else {
  save();
}

function save() {
  writeFileSync(graphPath, JSON.stringify(graph, null, 2), 'utf-8');
  console.log(
    `저장 완료: ${graphPath}\n  노드 ${graph.nodes.length}개, 엣지 ${graph.edges.length}개, 도메인 ${Object.keys(graph.domains).length}개`
  );
}
