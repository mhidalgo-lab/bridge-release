// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  Channels,
  changesSinceRelease,
  type DependencyChange,
  decidePlan,
  dependencyChanges,
  dependencyChangesetText,
  extractNotes,
  imageTags,
  type Manifest,
  releaseRef,
  runtimeImage,
  shippedDependencies,
  shippedDirs,
  targetOf,
  verify,
  waitForNpm,
} from '../release.ts';

const HEAD = 'a'.repeat(40);
const RELEASED = 'b'.repeat(40);
const INTEGRITY = `sha512-${'A'.repeat(86)}==`;
const OTHER = `sha512-${'B'.repeat(86)}==`;
const target = targetOf('demo-bridge', 'Demo-Lab/demo-bridge');

interface World {
  npm?: string[];
  released?: string[];
  images?: Record<string, { digest: string; platforms?: string[] }>;
  listed?: string[];
  tags?: Record<string, string>;
  provenanceRepo?: string;
  integrity?: string;
  status?: Record<string, number>;
}

/** The four channels, answering from `world`. Any address the code should not ask for fails the test. */
function channels(world: World): Channels {
  const json = (body: unknown, headers = {}) => new Response(JSON.stringify(body), { headers });
  const missing = () => new Response('{}', { status: 404 });
  return new Channels(
    target,
    async (address) => {
      const url = new URL(address);
      const forced = world.status?.[url.host];
      if (forced !== undefined) return new Response('{}', { status: forced });
      const last = decodeURIComponent(url.pathname.split('/').at(-1) as string);
      if (url.host === 'registry.npmjs.org') {
        if (url.pathname === '/demo-bridge')
          return json({ versions: Object.fromEntries((world.npm ?? []).map((v) => [v, {}])) });
        if (url.pathname.startsWith('/-/npm/v1/attestations/')) {
          const statement = {
            predicate: {
              buildDefinition: {
                resolvedDependencies: [
                  {
                    uri: `git+https://github.com/${world.provenanceRepo ?? target.repo}@refs/heads/main`,
                    digest: { gitCommit: RELEASED },
                  },
                ],
              },
            },
          };
          const payload = Buffer.from(JSON.stringify(statement)).toString('base64');
          return json({
            attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: { dsseEnvelope: { payload } } }],
          });
        }
        if (!world.npm?.includes(last)) return missing();
        return json({
          dist: { integrity: world.integrity ?? INTEGRITY, tarball: 'https://registry.npmjs.org/demo-bridge/-/x.tgz' },
        });
      }
      if (url.host === 'api.github.com') {
        const version = last.replace(/^v/, '');
        if (url.pathname.includes('/releases/tags/')) return world.released?.includes(version) ? json({}) : missing();
        const commit = world.tags?.[version];
        if (url.pathname.includes('/git/ref/tags/') || url.pathname.includes('/commits/'))
          return commit ? json({ sha: commit }) : missing();
      }
      if (url.host === 'ghcr.io') {
        if (url.pathname === '/token') return json({ token: 't' });
        const image = world.images?.[last];
        if (!image) return missing();
        const manifests = (image.platforms ?? ['linux/amd64', 'linux/arm64', 'unknown/unknown']).map((p) => {
          const [os, architecture] = p.split('/');
          return { platform: { os, architecture } };
        });
        return json({ manifests }, { 'docker-content-digest': image.digest });
      }
      if (url.host === 'registry.modelcontextprotocol.io') return world.listed?.includes(last) ? json({}) : missing();
      throw new Error(`unexpected request: ${address}`);
    },
    undefined,
    0,
  );
}

const image = { digest: 'sha256:1' };
const complete: World = {
  npm: ['1.0.0', '1.1.0'],
  released: ['1.1.0'],
  images: { '1.1.0': image, '1.1': image, latest: image },
  listed: ['1.1.0'],
  tags: { '1.1.0': RELEASED },
};
const plan = (world: World, changes: DependencyChange[] = [], pending = 0, version = '1.1.0') =>
  decidePlan(channels(world), { version, pending, headSha: HEAD, dependencyChanges: async () => changes });

describe('plan', () => {
  it('opens the version PR while changesets are pending', async () => {
    assert.equal((await plan({}, [], 2)).mode, 'version');
  });

  it('publishes a version npm lacks from the current commit', async () => {
    assert.deepEqual(await plan({ npm: ['1.0.0'] }), { mode: 'publish', sha: HEAD });
  });

  it('does nothing when every channel has the version', async () => {
    assert.equal((await plan(complete)).mode, 'none');
  });

  for (const [name, world, expected] of [
    ['the Docker image', { ...complete, images: {} }, /Docker image/],
    ['the GitHub Release', { ...complete, released: [] }, /GitHub Release/],
    ['the MCP Registry', { ...complete, listed: [] }, /MCP Registry/],
    ['the latest tag', { ...complete, images: { '1.1.0': image, latest: { digest: 'sha256:0' } } }, /tag latest/],
  ] as const)
    it(`finishes a version that is missing from ${name}, from the commit npm names`, async () => {
      const p = await plan(world);
      assert.equal(p.mode, 'finish');
      assert.equal(p.sha, RELEASED);
      assert.match(p.notice ?? '', expected);
    });

  it('opens the version PR for dependency updates only once the release is complete', async () => {
    const change = [{ name: 'hono', from: '1.0.0', to: '1.0.1', bundled: false }];
    assert.equal((await plan(complete, change)).mode, 'version');
    assert.equal((await plan({ ...complete, images: {} }, change)).mode, 'finish');
  });

  it('refuses unsafe states', async () => {
    await assert.rejects(plan({ npm: ['1.0.0'], released: ['1.1.0'] }), /not on npm/);
    await assert.rejects(plan({ npm: ['1.0.0'], tags: { '1.1.0': RELEASED } }), /another commit/);
    await assert.rejects(plan({ npm: ['1.2.0'] }), /refusing to publish the older/);
    await assert.rejects(plan({ ...complete, images: {}, provenanceRepo: 'evil/demo' }), /does not name a commit/);
  });

  it('fails instead of guessing when a channel does not answer', async () => {
    for (const host of ['registry.npmjs.org', 'api.github.com', 'ghcr.io', 'registry.modelcontextprotocol.io'])
      await assert.rejects(plan({ ...complete, status: { [host]: 503 } }), /did not answer: HTTP 503/, host);
  });
});

describe('backports from release/x.y', () => {
  const backport = (world: World, version = '1.0.1') =>
    decidePlan(channels(world), { version, pending: 0, headSha: HEAD, backport: true, dependencyChanges: async () => [] });
  const done: World = {
    npm: ['1.0.0', '1.0.1', '1.1.0'],
    released: ['1.0.1'],
    images: { '1.0.1': image, '1.0': image, '1.1.0': { digest: 'sha256:2' }, latest: { digest: 'sha256:2' } },
  };

  it('releases only from main, or from the branch of its own minor', () => {
    assert.deepEqual(releaseRef('refs/heads/main', '1.1.0'), { backport: false, npmTag: 'latest' });
    assert.deepEqual(releaseRef('refs/heads/main', '1.1.0-rc.1'), { backport: false, npmTag: 'next' });
    assert.deepEqual(releaseRef('refs/heads/release/1.0', '1.0.1'), { backport: true, npmTag: 'release-1.0' });
    for (const ref of ['', 'refs/heads/feat/x', 'refs/tags/v1.0.1', 'refs/heads/release/1', 'refs/heads/release/1.0/x'])
      assert.throws(() => releaseRef(ref, '1.0.1'), /releases run from/, ref);
    assert.throws(() => releaseRef('refs/heads/release/1.0', '1.1.0'), /releases 1\.0\.x only/);
    assert.throws(() => releaseRef('refs/heads/release/1.1', '1.10.0'), /releases 1\.1\.x only/);
  });

  it('publishes below the newest version, but never below the newest of its line', async () => {
    assert.equal((await backport({ npm: ['1.0.0', '1.1.0'] })).mode, 'publish');
    await assert.rejects(plan({ npm: ['1.0.0', '1.1.0'] }, [], 0, '1.0.1'), /refusing to publish the older/);
    await assert.rejects(backport({ npm: ['1.0.2', '1.1.0'] }), /npm already has 1\.0\.2/);
  });

  it('is complete without latest and without the MCP Registry', async () => {
    assert.equal((await backport(done)).mode, 'none');
    assert.equal((await verify(channels(done), '1.0.1', true)).ok, true);
    assert.equal((await verify(channels(done), '1.0.1')).ok, false);
    assert.equal((await backport({ ...done, images: {} })).mode, 'finish');
  });

  it('never takes the latest image tag, even as the highest version', () => {
    assert.deepEqual(imageTags('1.0.1', ['1.0.0'], true), ['1.0.1', '1.0']);
  });
});

describe('npm approval', () => {
  it('returns the live version, and refuses a tarball staged by another run', async () => {
    assert.equal((await waitForNpm(channels(complete), '1.1.0', INTEGRITY, 0)).integrity, INTEGRITY);
    assert.equal((await waitForNpm(channels({ ...complete, integrity: OTHER }), '1.1.0', '-', 0)).integrity, OTHER);
    await assert.rejects(waitForNpm(channels({ ...complete, integrity: OTHER }), '1.1.0', INTEGRITY, 0), /another run/);
  });

  it('keeps waiting until it is approved', async () => {
    const world: World = { npm: [] };
    setTimeout(() => {
      world.npm = ['1.1.0'];
    }, 30);
    await waitForNpm(channels(world), '1.1.0', INTEGRITY, 1, 5);
  });

  it('says what to do when the approval does not come', async () => {
    await assert.rejects(waitForNpm(channels({}), '1.1.0', INTEGRITY, 0), /Approve it there, then/);
  });
});

describe('verify', () => {
  it('passes only when every channel, platform and tag is there', async () => {
    assert.equal((await verify(channels(complete), '1.1.0')).ok, true);
    const amd64 = { digest: 'sha256:1', platforms: ['linux/amd64'] };
    for (const world of [
      { ...complete, npm: ['1.0.0'] },
      { ...complete, released: [] },
      { ...complete, listed: [] },
      { ...complete, images: {} },
      { ...complete, images: { '1.1.0': amd64, '1.1': amd64, latest: amd64 } },
      { ...complete, images: { '1.1.0': image, '1.1': image, latest: { digest: 'sha256:0' } } },
    ])
      assert.equal((await verify(channels(world), '1.1.0')).ok, false);
  });

  it('does not expect latest on an older version', async () => {
    const world = { ...complete, npm: ['1.1.0', '2.0.0'], images: { '1.1.0': image, '1.1': image } };
    assert.equal((await verify(channels(world), '1.1.0')).ok, true);
  });
});

describe('image tags', () => {
  it('never moves X.Y or latest backwards', () => {
    assert.deepEqual(imageTags('0.8.0', ['0.6.0', '0.7.0', '0.8.0']), ['0.8.0', '0.8', 'latest']);
    assert.deepEqual(imageTags('0.6.0', ['0.6.0', '0.7.0', '0.8.0']), ['0.6.0', '0.6']);
    assert.deepEqual(imageTags('0.6.1', ['0.6.2', '0.8.0']), ['0.6.1']);
    assert.deepEqual(imageTags('0.10.0', ['0.9.0']), ['0.10.0', '0.10', 'latest']);
    assert.deepEqual(imageTags('1.0.0-rc.1', []), ['1.0.0-rc.1']);
    assert.deepEqual(imageTags('1.0.0', ['1.1.0-rc.1']), ['1.0.0', '1.0', 'latest']);
    assert.throws(() => imageTags('latest', []), /not a version/);
  });
});

describe('release notes', () => {
  it('takes one section', () => {
    const log = '# demo\n\n## 1.1.0\n\n### Minor Changes\n\n- New\n\n## 1.0.0\n\n- Old\n';
    assert.equal(extractNotes(log, '1.1.0'), '### Minor Changes\n\n- New');
    assert.equal(extractNotes(log, '2.0.0'), undefined);
  });
});

describe('shipped dependencies', () => {
  const workspace = new Map<string, Manifest>([
    [
      'apps/cli',
      { name: 'demo', dependencies: { hono: '4.0.0' }, devDependencies: { '@d/core': 'workspace:*', vitest: '1.0.0' } },
    ],
    ['apps/worker', { name: '@d/worker', dependencies: { wrangler: '4.0.0' } }],
    ['packages/core', { name: '@d/core', dependencies: { '@d/auth': 'workspace:*', zod: '4.0.0' } }],
    ['packages/auth', { name: '@d/auth', dependencies: { jose: '6.0.0', hono: '4.0.1' } }],
  ]);

  it('follows what the CLI bundles and ignores the rest', () => {
    const dirs = shippedDirs(workspace);
    assert.deepEqual(dirs, ['apps/cli', 'packages/core', 'packages/auth']);
    assert.deepEqual(Object.fromEntries(shippedDependencies(workspace, dirs)), {
      hono: { spec: '4.0.0, 4.0.1', bundled: false },
      jose: { spec: '6.0.0', bundled: true },
      zod: { spec: '4.0.0', bundled: true },
    });
  });

  it('refuses names and specifiers that could carry markup into the notes', () => {
    const bad = (deps: Record<string, string>) =>
      shippedDependencies(new Map([['apps/cli', { dependencies: deps }]]), ['apps/cli']);
    assert.throws(() => bad({ 'x`y': '1.0.0' }), /unexpected dependency name/);
    assert.throws(() => bad({ x: '1.0.0 [click](https://evil.example)' }), /unexpected specifier/);
  });

  it('reads the runtime image, also through ARG', () => {
    const digest = 'c'.repeat(64);
    assert.equal(runtimeImage(`FROM a AS build\nFROM gcr.io/x@sha256:${digest}\n`), `gcr.io/x@sha256:${digest}`);
    assert.equal(
      runtimeImage(`ARG RUNTIME=gcr.io/x@sha256:${digest}\nFROM a AS b\nFROM \${RUNTIME}\n`),
      `gcr.io/x@sha256:${digest}`,
    );
    assert.equal(runtimeImage(undefined), undefined);
    assert.throws(() => runtimeImage('FROM `evil`\n'), /unexpected runtime image/);
  });

  it('writes one line per change', () => {
    const dep = (spec: string, bundled = false) => ({ spec, bundled });
    const changes = dependencyChanges(
      new Map([['a', dep('1.0.0')], ['gone', dep('1.0.0', true)]]),
      new Map([['a', dep('1.0.1')], ['fresh', dep('2.0.0')]]),
      'img:1',
      'img:2',
    );
    assert.equal(
      dependencyChangesetText('demo', '1.0.0', changes),
      "---\n'demo': patch\n---\n\nDependency updates since 1.0.0:\n\n- `a` 1.0.0 → 1.0.1\n- `fresh` 2.0.0: new\n- `gone` (bundled): removed (was 1.0.0)\n- Docker image: built on `img:2`, was `img:1`\n",
    );
    assert.equal(dependencyChangesetText('demo', '1.0.0', []), undefined);
  });

  it('compares a checkout with its release tag', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-release-'));
    try {
      mkdirSync(join(root, 'apps/cli'), { recursive: true });
      const manifest = (hono: string) => JSON.stringify({ name: 'demo', dependencies: { hono } });
      writeFileSync(join(root, 'apps/cli/package.json'), manifest('4.0.1'));
      const github = (hono: string) => async (path: string) =>
        path.includes('package.json')
          ? { encoding: 'base64', content: Buffer.from(manifest(hono)).toString('base64') }
          : undefined;
      assert.deepEqual(await changesSinceRelease(root, 'o/r', '1.0.0', 'Dockerfile', github('4.0.1')), []);
      assert.deepEqual(await changesSinceRelease(root, 'o/r', '1.0.0', 'Dockerfile', github('4.0.0')), [
        { name: 'hono', from: '4.0.0', to: '4.0.1', bundled: false },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
