// SPDX-License-Identifier: Apache-2.0
// Release logic shared by the bridge repositories. Runs on Node 24 with no dependencies, from the root of the
// repository being released. Settings come from the environment: PACKAGE, DOCKERFILE, GITHUB_REPOSITORY, and for the
// GitHub API GH_TOKEN.
//   plan                   what the workflow should do now, as step outputs: mode=version|publish|finish|none, version,
//                          sha, npm-tag, backport
//   dependency-changeset   write a changeset for shipped dependency updates that were merged without one
//   notes <version>        the version's section of the changelog
//   wait-npm <version> <integrity|-> <minutes>   wait until the version is live on npm; print its integrity and tarball
//   image-tags <version>   the image tags of the version, one per line; X.Y and latest never move backwards
//   verify <version>       fail unless npm, the GitHub Release, the image and the MCP Registry all have the version
// GITHUB_REF decides whether this is a backport: main releases normally, release/x.y releases patches of x.y only.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type Mode = 'version' | 'publish' | 'finish' | 'none';
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PACKAGE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const DEP_SPEC_RE = /^[0-9A-Za-z.+~^<>=*|-]{1,64}$/;
const IMAGE_REF_RE = /^[a-z0-9][a-z0-9./:_-]{0,199}(?:@sha256:[0-9a-f]{64})?$/;

export const CLI_DIR = 'apps/cli';
export const DEPENDENCY_CHANGESET = '.changeset/dependency-updates.md';
export const PLATFORMS = ['linux/amd64', 'linux/arm64'];

function fail(message: string): never {
  throw new Error(message);
}

// --- Versions ------------------------------------------------------------------------------------------------------

function compareStable(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return 0;
}

const stableOnly = (versions: readonly string[]): string[] =>
  versions.filter((v) => SEMVER_RE.test(v) && !v.includes('-'));

export interface ReleaseRef {
  /** A patch of an older minor, from its `release/x.y` branch. It never becomes `latest` anywhere. */
  readonly backport: boolean;
  /** The npm dist-tag. Approving a version staged as `latest` moves `latest` to it, whatever its number. */
  readonly npmTag: string;
}

/** `main` releases anything; `release/x.y` only `x.y.*`; any other ref nothing. */
export function releaseRef(ref: string, version: string): ReleaseRef {
  if (ref === 'refs/heads/main') return { backport: false, npmTag: version.includes('-') ? 'next' : 'latest' };
  const line = /^refs\/heads\/release\/(\d+\.\d+)$/.exec(ref)?.[1];
  if (line === undefined) return fail(`releases run from main or release/<major>.<minor> only, not ${ref}`);
  if (!version.startsWith(`${line}.`)) return fail(`release/${line} releases ${line}.x only, not ${version}`);
  return { backport: true, npmTag: `release-${line}` };
}

/**
 * `X.Y.Z` always; `X.Y` and `latest` only when no published stable version is higher; a prerelease only its own, and a
 * backport never `latest`.
 */
export function imageTags(version: string, published: readonly string[], backport = false): string[] {
  if (!SEMVER_RE.test(version)) fail(`not a version: ${version}`);
  if (version.includes('-')) return [version];
  const stable = stableOnly(published);
  const line = version.split('.').slice(0, 2).join('.');
  const highest = (among: string[]) => among.every((v) => compareStable(v, version) <= 0);
  const tags = [version];
  if (highest(stable.filter((v) => v.startsWith(`${line}.`)))) tags.push(line);
  if (!backport && highest(stable)) tags.push('latest');
  return tags;
}

/** The body of the `## <version>` section of a Changesets changelog. */
export function extractNotes(changelog: string, version: string): string | undefined {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  const body = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  return body === '' ? undefined : body;
}

// --- Where a version is published ------------------------------------------------------------------------------------

export interface Target {
  readonly packageName: string;
  readonly repo: string;
  readonly image: string;
  readonly serverName: string;
}

export function targetOf(packageName: string, repo: string): Target {
  if (!PACKAGE_RE.test(packageName)) fail(`PACKAGE is missing or malformed: ${packageName}`);
  if (!REPO_RE.test(repo)) fail(`GITHUB_REPOSITORY is missing or malformed: ${repo}`);
  const owner = repo.split('/')[0] as string;
  return {
    packageName,
    repo,
    image: `${owner.toLowerCase()}/${packageName}`,
    serverName: `io.github.${owner}/${packageName}`,
  };
}

export interface NpmVersion {
  readonly integrity: string;
  readonly tarball: string;
}
export interface Image {
  readonly digest: string;
  readonly platforms: readonly string[];
}

/** Read-only questions to the four channels. An answer that is neither yes nor no throws: it is never guessed. */
export class Channels {
  private readonly target: Target;
  private readonly fetcher: Fetch;
  private readonly token: string | undefined;
  private readonly retryMs: number;

  constructor(target: Target, fetcher: Fetch, token?: string, retryMs = 3000) {
    this.target = target;
    this.fetcher = fetcher;
    this.token = token;
    this.retryMs = retryMs;
  }

  private async get(url: string, headers: Record<string, string> = {}): Promise<Response> {
    let last = '';
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (attempt > 1) await new Promise((r) => setTimeout(r, this.retryMs * (attempt - 1)));
      try {
        const res = await this.fetcher(url, { headers, signal: AbortSignal.timeout(20_000) });
        if (res.status !== 408 && res.status !== 429 && res.status < 500) return res;
        last = `HTTP ${res.status}`;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
    }
    return fail(`${new URL(url).host} did not answer: ${last}`);
  }

  /** JSON, or `undefined` for a 404. */
  private async json(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    const res = await this.get(url, headers);
    if (res.status === 404) return undefined;
    if (!res.ok) fail(`unexpected HTTP ${res.status} from ${url}`);
    return res.json();
  }

  github(path: string): Promise<unknown> {
    return this.json(`https://api.github.com/${path}`, {
      accept: 'application/vnd.github+json',
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    });
  }

  async npm(version: string): Promise<NpmVersion | undefined> {
    const doc = (await this.json(`https://registry.npmjs.org/${this.target.packageName}/${version}`, {
      'cache-control': 'no-cache',
    })) as { dist?: { integrity?: unknown; tarball?: unknown } } | undefined;
    if (doc === undefined) return undefined;
    const { integrity, tarball } = doc.dist ?? {};
    if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity))
      return fail('npm gave no sha512 integrity');
    if (typeof tarball !== 'string' || !tarball.startsWith('https://registry.npmjs.org/'))
      return fail('npm gave an unexpected tarball address');
    return { integrity, tarball };
  }

  async npmVersions(): Promise<string[]> {
    const doc = (await this.json(`https://registry.npmjs.org/${this.target.packageName}`, {
      accept: 'application/vnd.npm.install-v1+json',
    })) as { versions?: Record<string, unknown> } | undefined;
    return Object.keys(doc?.versions ?? {});
  }

  /** The commit a published version was built from, according to its npm provenance. */
  async npmCommit(version: string): Promise<string> {
    const doc = (await this.json(
      `https://registry.npmjs.org/-/npm/v1/attestations/${this.target.packageName}@${version}`,
    )) as
      | { attestations?: Array<{ predicateType?: string; bundle?: { dsseEnvelope?: { payload?: string } } }> }
      | undefined;
    const slsa = doc?.attestations?.find((a) => a.predicateType === 'https://slsa.dev/provenance/v1');
    const payload = slsa?.bundle?.dsseEnvelope?.payload;
    if (payload === undefined) return fail(`${version} has no provenance on npm; finish the release by hand`);
    const statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as {
      predicate?: {
        buildDefinition?: { resolvedDependencies?: Array<{ uri?: string; digest?: { gitCommit?: string } }> };
      };
    };
    const source = statement.predicate?.buildDefinition?.resolvedDependencies?.[0];
    const commit = source?.digest?.gitCommit ?? '';
    if (!source?.uri?.startsWith(`git+https://github.com/${this.target.repo}@`) || !COMMIT_RE.test(commit))
      return fail(`the npm provenance of ${version} does not name a commit of ${this.target.repo}`);
    return commit;
  }

  async released(version: string): Promise<boolean> {
    return (await this.github(`repos/${this.target.repo}/releases/tags/v${version}`)) !== undefined;
  }

  /** The commit `v<version>` points at, or `undefined` when there is no such tag. */
  async tagCommit(version: string): Promise<string | undefined> {
    if ((await this.github(`repos/${this.target.repo}/git/ref/tags/v${version}`)) === undefined) return undefined;
    const commit = (await this.github(`repos/${this.target.repo}/commits/v${version}`)) as { sha?: string } | undefined;
    return commit?.sha ?? fail(`tag v${version} does not point at a commit`);
  }

  /** The public image under a tag. A package that is private or does not exist looks the same: not there. */
  async imageAt(tag: string): Promise<Image | undefined> {
    const auth = await this.get(`https://ghcr.io/token?scope=repository:${this.target.image}:pull&service=ghcr.io`);
    if ([401, 403, 404].includes(auth.status)) return undefined;
    if (!auth.ok) fail(`unexpected HTTP ${auth.status} from the ghcr.io token service`);
    const { token } = (await auth.json()) as { token: string };
    const res = await this.get(`https://ghcr.io/v2/${this.target.image}/manifests/${tag}`, {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
    });
    if ([401, 403, 404].includes(res.status)) return undefined;
    if (!res.ok) fail(`unexpected HTTP ${res.status} from ghcr.io`);
    const digest = res.headers.get('docker-content-digest') ?? fail('ghcr.io gave no digest');
    const index = (await res.json()) as {
      manifests?: Array<{ platform?: { os?: string; architecture?: string } }>;
    };
    const platforms = (index.manifests ?? [])
      .map((m) => `${m.platform?.os}/${m.platform?.architecture}`)
      .filter((p) => !p.includes('unknown') && !p.includes('undefined'));
    return { digest, platforms };
  }

  async listed(version: string): Promise<boolean> {
    const name = encodeURIComponent(this.target.serverName);
    const url = `https://registry.modelcontextprotocol.io/v0.1/servers/${name}/versions/${version}`;
    return (await this.json(url)) !== undefined;
  }
}

/**
 * What a version lacks besides npm. The moving tags are written last, after signing, so a `latest` that points elsewhere
 * also reveals an image job that stopped halfway. Backports are not listed in the MCP Registry.
 */
export async function missingAfterNpm(channels: Channels, version: string, backport = false): Promise<string[]> {
  const [released, image, listed, versions] = await Promise.all([
    channels.released(version),
    channels.imageAt(version),
    channels.listed(version),
    channels.npmVersions(),
  ]);
  const missing: string[] = [];
  if (!released) missing.push('GitHub Release');
  if (image === undefined) missing.push('Docker image');
  else if (imageTags(version, versions, backport).includes('latest')) {
    if ((await channels.imageAt('latest'))?.digest !== image.digest) missing.push('Docker image tag latest');
  }
  if (!backport && !listed) missing.push('MCP Registry');
  return missing;
}

// --- Plan ------------------------------------------------------------------------------------------------------------

export interface Plan {
  readonly mode: Mode;
  readonly sha: string;
  readonly notice?: string;
}

/**
 * - pending changesets: open the version PR
 * - not on npm: publish from the current commit
 * - on npm but missing elsewhere (an interrupted release): finish, from the commit npm's provenance names
 * - released everywhere: a version PR when shipped dependencies changed since the tag, otherwise nothing
 */
export async function decidePlan(
  channels: Channels,
  input: {
    version: string;
    pending: number;
    headSha: string;
    backport?: boolean;
    dependencyChanges: () => Promise<DependencyChange[]>;
  },
): Promise<Plan> {
  const { version, pending, headSha, backport = false } = input;
  if (pending > 0) return { mode: 'version', sha: headSha };
  if (version === '0.0.0') return { mode: 'none', sha: headSha };
  if ((await channels.npm(version)) === undefined) {
    if (await channels.released(version))
      fail(`v${version} has a GitHub Release but is not on npm; fix it by hand before releasing`);
    const tag = await channels.tagCommit(version);
    if (tag !== undefined && tag !== headSha) fail(`tag v${version} already exists on another commit (${tag})`);
    // A backport is older than main's versions by nature; it must still be the newest of its own line.
    const line = `${version.split('.').slice(0, 2).join('.')}.`;
    const newer = stableOnly(await channels.npmVersions())
      .filter((v) => !backport || v.startsWith(line))
      .filter((v) => compareStable(v, version) > 0);
    if (!version.includes('-') && newer.length > 0)
      fail(`npm already has ${newer.sort(compareStable).at(-1)}; refusing to publish the older ${version}`);
    return { mode: 'publish', sha: headSha };
  }
  const missing = await missingAfterNpm(channels, version, backport);
  if (missing.length > 0)
    return {
      mode: 'finish',
      sha: await channels.npmCommit(version),
      notice: `${version} is on npm but missing from: ${missing.join(', ')}; finishing it`,
    };
  const changes = await input.dependencyChanges();
  if (changes.length === 0) return { mode: 'none', sha: headSha };
  return {
    mode: 'version',
    sha: headSha,
    notice: `shipped dependencies changed since v${version}: ${changes.map((c) => c.name).join(', ')}; opening the version PR`,
  };
}

// --- Shipped dependency updates merged without a changeset -------------------------------------------------------------

export interface Manifest {
  name?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
}
export interface ShippedDependency {
  spec: string;
  bundled: boolean;
}
export interface DependencyChange {
  name: string;
  from: string | undefined;
  to: string | undefined;
  bundled: boolean;
  image?: true;
}

function stringRecord(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail('dependencies is not an object');
  for (const [k, v] of Object.entries(value)) if (typeof v !== 'string') fail(`dependency ${k} has no string specifier`);
  return value as Record<string, string>;
}

/** The CLI and the workspace packages it bundles (its `workspace:` dependencies of any kind), transitively. */
export function shippedDirs(manifests: ReadonlyMap<string, Manifest>): string[] {
  const dirByName = new Map<unknown, string>();
  for (const [dir, m] of manifests) dirByName.set(m.name, dir);
  const out: string[] = [];
  const queue = [CLI_DIR];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    if (out.includes(dir)) continue;
    const m = manifests.get(dir) ?? fail(`no package.json in ${dir}`);
    out.push(dir);
    const deps = { ...(dir === CLI_DIR ? stringRecord(m.devDependencies) : {}), ...stringRecord(m.dependencies) };
    for (const [name, spec] of Object.entries(deps))
      if (spec.startsWith('workspace:'))
        queue.push(dirByName.get(name) ?? fail(`${dir} depends on ${name}, which is not in the workspace`));
  }
  return out;
}

/** Third-party dependencies of `dirs`. The CLI's own are installed by npm; the others are bundled. */
export function shippedDependencies(
  manifests: ReadonlyMap<string, Manifest>,
  dirs: readonly string[],
): Map<string, ShippedDependency> {
  const external = new Set(Object.keys(stringRecord(manifests.get(CLI_DIR)?.dependencies)));
  const specs = new Map<string, Set<string>>();
  for (const dir of dirs)
    for (const [name, spec] of Object.entries(stringRecord(manifests.get(dir)?.dependencies))) {
      if (spec.startsWith('workspace:')) continue;
      if (!NPM_NAME_RE.test(name)) fail(`${dir}: unexpected dependency name ${JSON.stringify(name)}`);
      if (!DEP_SPEC_RE.test(spec)) fail(`${dir}: unexpected specifier ${JSON.stringify(spec)} of ${name}`);
      specs.set(name, (specs.get(name) ?? new Set()).add(spec));
    }
  return new Map(
    [...specs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, set]) => [
      name,
      { spec: [...set].sort().join(', '), bundled: !external.has(name) },
    ]),
  );
}

/** The image of the last `FROM`, with `ARG NAME=default` values filled in. */
export function runtimeImage(dockerfile: string | undefined): string | undefined {
  const text = dockerfile ?? '';
  const args = new Map([...text.matchAll(/^ARG\s+(\w+)=(\S+)\s*$/gim)].map((m) => [m[1], m[2]]));
  const from = [...text.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+\S+)?\s*$/gim)].at(-1)?.[1];
  if (from === undefined) return undefined;
  const image = from.replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => args.get(a ?? b) ?? all);
  return IMAGE_REF_RE.test(image) ? image : fail(`unexpected runtime image ${JSON.stringify(image)}`);
}

export function dependencyChanges(
  before: ReadonlyMap<string, ShippedDependency>,
  after: ReadonlyMap<string, ShippedDependency>,
  imageBefore?: string,
  imageAfter?: string,
): DependencyChange[] {
  const out: DependencyChange[] = [];
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const from = before.get(name);
    const to = after.get(name);
    if (from?.spec !== to?.spec)
      out.push({ name, from: from?.spec, to: to?.spec, bundled: (to ?? from)?.bundled ?? false });
  }
  if (imageBefore !== imageAfter && imageAfter !== undefined)
    out.push({ name: 'Docker runtime base image', from: imageBefore, to: imageAfter, bundled: false, image: true });
  return out;
}

function changeLine(c: DependencyChange): string {
  if (c.image) {
    const label = (ref: string) => {
      const [name, digest] = ref.split('@sha256:');
      return digest === undefined ? `\`${name}\`` : `\`${name}\` (\`sha256:${digest.slice(0, 12)}\`)`;
    };
    return `- Docker image: built on ${label(c.to as string)}${c.from === undefined ? '' : `, was ${label(c.from)}`}`;
  }
  const where = c.bundled ? ' (bundled)' : '';
  if (c.from === undefined) return `- \`${c.name}\` ${c.to}${where}: new`;
  if (c.to === undefined) return `- \`${c.name}\`${where}: removed (was ${c.from})`;
  return `- \`${c.name}\` ${c.from} → ${c.to}${where}`;
}

export function dependencyChangesetText(
  packageName: string,
  version: string,
  changes: readonly DependencyChange[],
): string | undefined {
  if (changes.length === 0) return undefined;
  return ['---', `'${packageName}': patch`, '---', '', `Dependency updates since ${version}:`, '', ...changes.map(changeLine), ''].join('\n');
}

export function workspaceManifests(root: string): Map<string, Manifest> {
  const out = new Map<string, Manifest>();
  for (const parent of ['apps', 'packages']) {
    if (!existsSync(`${root}/${parent}`)) continue;
    for (const d of readdirSync(`${root}/${parent}`)) {
      const file = `${root}/${parent}/${d}/package.json`;
      if (existsSync(file)) out.set(`${parent}/${d}`, JSON.parse(readFileSync(file, 'utf8')) as Manifest);
    }
  }
  return out;
}

/** What ships differently from tag `v<version>`, whose files are read through the contents API. */
export async function changesSinceRelease(
  root: string,
  repo: string,
  version: string,
  dockerfile: string,
  github: (path: string) => Promise<unknown>,
): Promise<DependencyChange[]> {
  const atTag = async (path: string): Promise<string | undefined> => {
    const file = (await github(`repos/${repo}/contents/${path}?ref=${encodeURIComponent(`v${version}`)}`)) as
      | { encoding?: string; content?: string }
      | undefined;
    if (file === undefined) return undefined;
    if (file.encoding !== 'base64' || typeof file.content !== 'string')
      return fail(`unexpected contents API answer for ${path}`);
    return Buffer.from(file.content, 'base64').toString('utf8');
  };
  const now = workspaceManifests(root);
  const dirs = shippedDirs(now);
  const then = new Map<string, Manifest>();
  for (const dir of dirs) {
    const text = await atTag(`${dir}/package.json`);
    if (text !== undefined) then.set(dir, JSON.parse(text) as Manifest);
    else if (dir === CLI_DIR) return fail(`v${version} has no ${CLI_DIR}/package.json to compare with`);
  }
  const current = `${root}/${dockerfile}`;
  return dependencyChanges(
    shippedDependencies(then, dirs.filter((d) => then.has(d))),
    shippedDependencies(now, dirs),
    runtimeImage(await atTag(dockerfile)),
    runtimeImage(existsSync(current) ? readFileSync(current, 'utf8') : undefined),
  );
}

// --- Commands --------------------------------------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait for the npm approval. `expected` is the tarball this run staged, or `-` when finishing an earlier run. */
export async function waitForNpm(
  channels: Channels,
  version: string,
  expected: string,
  minutes: number,
  pollMs = 20_000,
): Promise<NpmVersion> {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const live = await channels.npm(version);
    if (live !== undefined) {
      if (expected !== '-' && live.integrity !== expected)
        fail(
          `the approved ${version} was staged by another run (npm ${live.integrity}, this run ${expected}). Run Release again on the same branch: it finishes the version from the commit npm has.`,
        );
      return live;
    }
    if (Date.now() >= deadline)
      fail(
        `${version} was not approved on npmjs.com within ${minutes} minutes. Approve it there, then re-run the failed jobs or run Release again on the same branch.`,
      );
    console.error(`waiting for the approval of ${version} on npmjs.com`);
    await sleep(pollMs);
  }
}

/** One line per channel; `ok` is false when any of them lacks the version. */
export async function verify(
  channels: Channels,
  version: string,
  backport = false,
): Promise<{ ok: boolean; lines: string[] }> {
  const [npm, released, image, listed, versions] = await Promise.all([
    channels.npm(version),
    channels.released(version),
    channels.imageAt(version),
    channels.listed(version),
    channels.npmVersions(),
  ]);
  const checks: Array<[string, boolean]> = [
    ['npm', npm !== undefined],
    ['GitHub Release', released],
    ...PLATFORMS.map((p): [string, boolean] => [`Docker image ${p}`, image?.platforms.includes(p) ?? false]),
    ...(backport ? [] : [['MCP Registry', listed] as [string, boolean]]),
  ];
  if (npm !== undefined && image !== undefined)
    for (const tag of imageTags(version, versions, backport).slice(1))
      checks.push([`Docker tag ${tag}`, (await channels.imageAt(tag))?.digest === image.digest]);
  return { ok: checks.every(([, ok]) => ok), lines: checks.map(([name, ok]) => `${ok ? '✅' : '❌'} ${name}`) };
}

async function main([command, ...args]: string[]): Promise<void> {
  const env = process.env;
  const root = process.cwd();
  const target = targetOf(env['PACKAGE'] ?? '', env['GITHUB_REPOSITORY'] ?? '');
  const dockerfile = env['DOCKERFILE'] || 'docker/Dockerfile';
  const channels = new Channels(target, fetch, env['GH_TOKEN']);
  const ref = env['GITHUB_REF'] ?? '';
  const versionArg = (): string => (SEMVER_RE.test(args[0] ?? '') ? (args[0] as string) : fail('a version is needed'));
  const cliVersion = (): string => {
    const cli = JSON.parse(readFileSync(`${root}/${CLI_DIR}/package.json`, 'utf8')) as Record<string, string>;
    if (cli['name'] !== target.packageName) fail(`${CLI_DIR}/package.json is ${cli['name']}, not ${target.packageName}`);
    return SEMVER_RE.test(cli['version'] ?? '') ? (cli['version'] as string) : fail('bad version in package.json');
  };
  const changes = (version: string) =>
    changesSinceRelease(root, target.repo, version, dockerfile, (p) => channels.github(p));

  switch (command) {
    case 'plan': {
      const headSha = COMMIT_RE.test(env['GITHUB_SHA'] ?? '') ? (env['GITHUB_SHA'] as string) : fail('no GITHUB_SHA');
      const version = cliVersion();
      const { backport, npmTag } = releaseRef(ref, version);
      const pending = readdirSync(`${root}/.changeset`).filter((f) => f.endsWith('.md') && f !== 'README.md').length;
      const plan = await decidePlan(channels, {
        version,
        pending,
        headSha,
        backport,
        dependencyChanges: () => changes(version),
      });
      if (plan.notice) console.error(`::notice::${plan.notice}`);
      console.log(`mode=${plan.mode}\nversion=${version}\nsha=${plan.sha}\nnpm-tag=${npmTag}\nbackport=${backport}`);
      return;
    }
    case 'dependency-changeset': {
      const version = cliVersion();
      // Before the first release there is no tag to compare with.
      if ((await channels.tagCommit(version)) === undefined) return;
      const text = dependencyChangesetText(target.packageName, version, await changes(version));
      if (text !== undefined) writeFileSync(`${root}/${DEPENDENCY_CHANGESET}`, text);
      console.error(text ?? `no shipped dependency changed since v${version}`);
      return;
    }
    case 'notes': {
      const version = versionArg();
      const notes = extractNotes(readFileSync(`${root}/${CLI_DIR}/CHANGELOG.md`, 'utf8'), version);
      console.log(notes ?? fail(`${CLI_DIR}/CHANGELOG.md has no "## ${version}" section`));
      return;
    }
    case 'wait-npm': {
      const minutes = Number(args[2]);
      if (!args[1] || !(minutes >= 0)) fail('usage: wait-npm <version> <integrity|-> <minutes>');
      const live = await waitForNpm(channels, versionArg(), args[1] as string, minutes);
      console.log(`integrity=${live.integrity}\ntarball=${live.tarball}`);
      return;
    }
    case 'image-tags': {
      const version = versionArg();
      const { backport } = releaseRef(ref, version);
      console.log(imageTags(version, await channels.npmVersions(), backport).join('\n'));
      return;
    }
    case 'verify': {
      const version = versionArg();
      const { backport } = releaseRef(ref, version);
      let result = await verify(channels, version, backport);
      // A channel can take a moment to show what was just published.
      for (let i = 0; i < 5 && !result.ok; i++) {
        await sleep(10_000);
        result = await verify(channels, version, backport);
      }
      const report = [`${target.packageName} ${version}`, '', ...result.lines.map((l) => `- ${l}`), ''].join('\n');
      console.log(report);
      if (env['GITHUB_STEP_SUMMARY']) appendFileSync(env['GITHUB_STEP_SUMMARY'], `### ${report}`);
      if (!result.ok) fail(`${version} is not released everywhere. Fix the failed job, then run Release again on the same branch.`);
      return;
    }
    default:
      fail('usage: release.ts plan | dependency-changeset | notes | wait-npm | image-tags | verify');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
