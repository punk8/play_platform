import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import nextConfig from '../next.config.ts';
import { getRollpotLink, WHITEPAPER_PDF, X_URL } from '../src/lib/public-site.ts';

test('PUBLIC01 Rollpot stays an opening-soon preview without an explicit web destination', () => {
  for (const value of [undefined, '', '   ', '/rollpot', '//example.com', 'javascript:alert(1)', 'data:text/html,hello', 'https://user:secret@example.com']) {
    assert.deepEqual(getRollpotLink(value), { href: '/rollpot', external: false, status: 'Opening soon' });
  }
  assert.deepEqual(getRollpotLink('https://rollpot.example/play?round=1'), {
    href: 'https://rollpot.example/play?round=1', external: true, status: 'Explore the app',
  });
});

test('PUBLIC02 future platform entry points and their subpaths redirect temporarily', async () => {
  const redirects = await nextConfig.redirects();
  assert.deepEqual(redirects.map(item => item.source), [
    '/kingdom/:path*', '/founding/:path*', '/house/:path*', '/distributions/:path*',
    '/support/:path*', '/treasury/:path*', '/bond/:path*',
  ]);
  for (const redirect of redirects) {
    assert.equal(redirect.destination, '/');
    assert.equal(redirect.permanent, false, 'the public introduction must not permanently hide future platform routes');
  }
});

test('PUBLIC06 CashPot resolves to its own document while public pages stay on Next.js', async () => {
  assert.deepEqual(await nextConfig.rewrites(), [
    { source: '/cashpot', destination: '/cashpot/index.html' },
  ]);
});

test('PUBLIC03 the root and home loading boundary do not initialize wallet or ledger panels', () => {
  for (const file of ['../src/app/layout.tsx', '../src/app/(platform)/loading.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(?:import[^;]*(?:Providers|PlatformShell|WalletButton|loadLedger)|<Providers\b)/);
  }
});

test('PUBLIC05 links to X end with the X logo in place of the word, labelled for screen readers', () => {
  for (const file of ['../src/components/public/site-shell.tsx', '../src/app/rollpot/page.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const links = [...source.matchAll(/<a [^>]*href=\{X_URL\}[^>]*>([\s\S]*?)<\/a>/g)].map(match => match[1]);
    assert.ok(links.length > 0, `${file} links to X`);
    for (const content of links) {
      assert.match(content, /^Follow (the launch )?on <XLogo label="X" \/>$/, `${file}: ${content}`);
      assert.doesNotMatch(content, /<Arrow/, `${file}: ${content}`);
    }
  }
  const shell = readFileSync(new URL('../src/components/public/site-shell.tsx', import.meta.url), 'utf8');
  assert.match(shell, /role: 'img', 'aria-label': label/, 'a labelled logo is announced as the word it replaces');
});

test('PUBLIC04 the public links point to the official account and a real PDF document', () => {
  assert.equal(X_URL, 'https://x.com/PlayPotFun');
  const pdf = readFileSync(new URL(`../public${WHITEPAPER_PDF}`, import.meta.url));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});
