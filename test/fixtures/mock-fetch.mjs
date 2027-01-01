import { readFile } from 'node:fs/promises';

const release = JSON.parse(await readFile(new URL('./release.json', import.meta.url), 'utf8'));
release.assets[0].digest = `sha256:${process.env.MOCK_DIGEST ?? 'a'.repeat(64)}`;
globalThis.fetch = async url => {
  if (!String(url).startsWith('https://api.github.com/repos/acme/tool/releases')) throw new Error('Unexpected request');
  if (process.env.MOCK_STATUS) return new Response('{}', { status: Number(process.env.MOCK_STATUS) });
  if (process.env.MOCK_MISSING) return new Response('{"message":"Not Found"}', { status: 404 });
  if (process.env.MOCK_LIMIT_TAG && String(url).endsWith('/tags/' + process.env.MOCK_LIMIT_TAG)) {
    return new Response(null, { status: 429, headers: { 'x-ratelimit-reset': '1893456000' } });
  }
  if (process.env.MOCK_RATE_LIMIT) return new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
  const tag = decodeURIComponent(String(url).split('/releases/tags/')[1] ?? release.tag_name);
  return new Response(JSON.stringify({ ...release, tag_name: tag }), { status: 200, headers: { etag: `"${process.env.MOCK_DIGEST ?? 'a'.repeat(64)}"` } });
};
