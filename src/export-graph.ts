#!/usr/bin/env tsx
/**
 * 기존 agent-os TS 소스에서 그래프 데이터를 추출 → MCP JSON으로 변환.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { GraphNode, GraphEdge, MemoryGraph } from './types.js';

const APP_SRC = join(import.meta.dirname, '..', '..', 'src', 'data');
const DATA_DIR =
  process.env.DRIFT_DATA_DIR || join(homedir(), '.drift');
mkdirSync(DATA_DIR, { recursive: true });

function extractNodes(raw: string): GraphNode[] {
  const nodes: GraphNode[] = [];
  const re =
    /id:\s*'([^']+)',\s*label:\s*'([^']+)',\s*domain:\s*'([^']+)',\s*type:\s*'([^']+)',\s*x:\s*([\d.]+),\s*y:\s*([\d.]+)/g;
  let m: RegExpExecArray | null;
  while (true) {
    m = re.exec(raw);
    if (m === null) break;
    if (m[4] === 'agent') continue; // agent 노드 제외
    nodes.push({
      id: m[1],
      label: m[2],
      domain: m[3],
      x: parseFloat(m[5]),
      y: parseFloat(m[6]),
    });
  }
  // narrative summary 추출
  const narrRe = /id:\s*'([^']+)'[\s\S]*?summary:\s*'([^']+)'/g;
  while (true) {
    const nm = narrRe.exec(raw);
    if (nm === null) break;
    const node = nodes.find((n) => n.id === nm[1]);
    if (node) node.narrative = nm[2];
  }
  return nodes;
}

function extractEdges(raw: string): GraphEdge[] {
  const edges: GraphEdge[] = [];
  const re = /source:\s*'([^']+)',\s*target:\s*'([^']+)'/g;
  while (true) {
    const m = re.exec(raw);
    if (m === null) break;
    edges.push({ source: m[1], target: m[2] });
  }
  return edges;
}

const userRaw = readFileSync(join(APP_SRC, 'user-nodes.ts'), 'utf-8');
const sugRaw = readFileSync(join(APP_SRC, 'suggested-nodes.ts'), 'utf-8');

const nodes = [...extractNodes(userRaw), ...extractNodes(sugRaw)];
const edges = [...extractEdges(userRaw), ...extractEdges(sugRaw)];

const graph: MemoryGraph = {
  nodes,
  edges,
  domains: {
    '건강': { label: '건강', color: '#bad4ba' },
    '업무': { label: '업무', color: '#bac4d4' },
    '성장': { label: '성장', color: '#d4caba' },
  },
};

const outPath = join(DATA_DIR, 'graph.json');
writeFileSync(outPath, JSON.stringify(graph, null, 2), 'utf-8');
console.log(`✅ 노드 ${nodes.length}개, 엣지 ${edges.length}개 → ${outPath}`);
