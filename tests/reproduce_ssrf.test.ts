import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import type { NextRequest } from 'next/server';

const require = createRequire(import.meta.url);
const ts: typeof import('typescript') = require('typescript');
const source = readFileSync(new URL('../src/app/api/proxy-image/route.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const exportsObject: { GET?: (request: NextRequest) => Promise<Response> } = {};
new Function('require', 'exports', outputText)(require, exportsObject);
const GET = exportsObject.GET!;

function request(sourceUrl?: string) {
  const nextUrl = new URL('http://localhost:3000/api/proxy-image');
  if (sourceUrl !== undefined) nextUrl.searchParams.set('url', sourceUrl);
  return { nextUrl } as NextRequest;
}

test('non-allowed proxy sources are rejected without fetching', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { assert.fail('Unexpected fetch'); });
  t.mock.method(console, 'warn', () => {});
  for (const url of [
    'http://localhost:8080/secret',
    'http://169.254.169.254/latest/meta-data/',
    'https://unlisted.example/image.jpg',
    'https://res.cloudinary.com/demo/image/upload/sample.jpg',
    'https://cdninstagram.com.not-allowed.example/image.jpg',
  ]) assert.equal((await GET(request(url))).status, 403, url);
  assert.equal((await GET(request('not-a-url'))).status, 400);
  assert.equal((await GET(request())).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test('the actual proxy still serves both supported CDNs without following redirects', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(options?.redirect, 'error');
    return new Response('fixture', { headers: { 'content-type': 'image/jpeg' } });
  });
  const urls = [
    'https://scontent.cdninstagram.com/image.jpg',
    'https://instagram.fmnl9-2.fna.fbcdn.net/image.jpg',
  ];
  for (const url of urls) {
    const response = await GET(request(url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.equal(await response.text(), 'fixture');
  }
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), urls);
});
