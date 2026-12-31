// Where an installed till looks for new versions, with electron-updater's own reader, and what it says when the
// installers repository is empty or can't be found.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { nothingPublished } from '../update-feed.js';
import { loadConfig } from '../storefront/src/config.js';

const require = createRequire(import.meta.url);
const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider');
// The updater's own copy: npm can install another one for the build tools, whose errors the updater doesn't recognise.
const { HttpError } = createRequire(require.resolve('electron-updater'))('builder-util-runtime');
const read = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const [publish] = pkg.build.publish;

/** What GitHub answers, by address; anything else is a 404, as for a missing or private repository. */
function latest(pages: Record<string, string>, asked: string[] = []) {
  const executor = { request: async (o: any) => {
    const url = `https://${o.hostname || o.host}${o.path}`; asked.push(url);
    assert.ok(!Object.keys(o.headers || {}).some((h) => h.toLowerCase() === 'authorization'), 'no login is sent');
    if (!(url in pages)) throw new HttpError(404, `Not found ${url}`);
    return pages[url];
  } };
  return new GitHubProvider(publish, { currentVersion: '1.18.0' }, { platform: 'win32', executor }).getLatestVersion();
}
const R = 'https://github.com/hasbach/omnipos-releases/releases';
const feed = (entries = '') => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Releases</title>${entries}</feed>`;
const entry = '<entry><link rel="alternate" type="text/html" href="https://github.com/hasbach/omnipos-releases/releases/tag/v1.19.0"/><title>1.19</title><content>New</content></entry>';

test('later versions come from the installers repository, without a login', async () => {
  assert.deepEqual(pkg.build.publish, [{ provider: 'github', owner: 'hasbach', repo: 'omnipos-releases', releaseType: 'release' }], 'no token and no private flag');
  const asked: string[] = [];
  const info = await latest({ [`${R}.atom`]: feed(entry), [`${R}/latest`]: '{"tag_name":"v1.19.0"}',
    [`${R}/download/v1.19.0/latest.yml`]: 'version: 1.19.0\nfiles:\n  - url: OmniPOS-Setup.exe\n    sha512: abc\n    size: 1\npath: OmniPOS-Setup.exe\nsha512: abc\n' }, asked);
  assert.equal(info.version, '1.19.0');
  assert.ok(asked.length && asked.every((u) => u.startsWith(R)), asked.join('\n'));
});

test('a missing, private or empty installers repository is not an error for the shop; a real failure still is', async () => {
  const why = (pages: Record<string, string>) => latest(pages).then(() => null, (e: any) => e);
  assert.equal(nothingPublished(await why({})), true, 'missing or private');
  assert.equal(nothingPublished(await why({ [`${R}.atom`]: feed() })), true, 'no release yet');
  assert.equal(nothingPublished(await why({ [`${R}.atom`]: feed(entry), [`${R}/latest`]: '{"tag_name":"v1.19.0"}' })), false, 'a release without its latest.yml is a mistake to see');
  assert.equal(nothingPublished(Object.assign(new Error('net::ERR_INTERNET_DISCONNECTED'), { code: 'ERR_INTERNET_DISCONNECTED' })), false);
  assert.equal(nothingPublished(new HttpError(503, 'down')), false);
  assert.equal(nothingPublished(undefined), false);
});

test('nothing sends a customer to the code repository', () => {
  assert.equal(loadConfig({}).websiteUrl, 'https://github.com/hasbach/omnipos-releases');
  const main = read('electron-main.js');
  assert.ok(!/setFeedURL|GH_TOKEN|GITHUB_TOKEN/.test(main));
  for (const dir of ['src', 'server', 'storefront/src']) for (const f of fs.readdirSync(new URL(`../${dir}`, import.meta.url), { recursive: true }) as string[]) {
    if (/\.(ts|tsx|js|css|html)$/.test(f)) assert.ok(!/github\.com\/hasbach\/omnipos(?!-releases)/.test(read(`${dir}/${f}`)), `${dir}/${f}`);
  }
});
