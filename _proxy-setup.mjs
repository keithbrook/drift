// Sandbox proxy + MITM CA 설정 (preload 전용).
// 사용:
//   NODE_OPTIONS='--import ./_proxy-setup.mjs' npx tsx ...
import { ProxyAgent, setGlobalDispatcher } from 'undici';
import fs from 'node:fs';

const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
if (proxy) {
  setGlobalDispatcher(new ProxyAgent(proxy));
  if (process.env.DEBUG_PROXY) console.error(`[proxy-setup] dispatcher=${proxy}`);
}

// MITM CA 신뢰 — NODE_EXTRA_CA_CERTS 가 이미 주입돼 있으면 skip
if (!process.env.NODE_EXTRA_CA_CERTS) {
  const candidates = [
    '/etc/ssl/certs/mitm-proxy-ca.pem',
    '/usr/local/share/ca-certificates/mitm-proxy-ca.crt',
    '/etc/ssl/certs/mitm-proxy-ca.crt',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      process.env.NODE_EXTRA_CA_CERTS = p;
      if (process.env.DEBUG_PROXY) console.error(`[proxy-setup] NODE_EXTRA_CA_CERTS=${p}`);
      break;
    }
  }
}
