import { ProxyAgent, setGlobalDispatcher, fetch as undiciFetch } from 'undici';
setGlobalDispatcher(new ProxyAgent(process.env.HTTPS_PROXY || 'http://localhost:3128'));
try {
  const r = await undiciFetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 4,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  console.log('status=', r.status);
  console.log('body=', (await r.text()).slice(0, 200));
} catch (e) {
  console.log('err=', e.message);
  console.log('cause=', e.cause?.message);
}
