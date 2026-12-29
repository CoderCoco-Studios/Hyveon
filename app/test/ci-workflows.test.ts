import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';

/** Absolute path to the repo root (two directories above `app/test/`). */
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/** Reads a repo file as text. */
function read(relativePath: string): string {
  return readFileSync(`${repoRoot}${relativePath}`, 'utf8');
}

/** Returns the `strategy.matrix` block (from `matrix:` to the job's `runs-on:`) of a workflow's package job. */
function packageMatrix(workflow: string): string {
  const start = workflow.indexOf('      matrix:');
  const end = workflow.indexOf('    runs-on: ${{ matrix.os }}', start);
  return workflow.slice(start, end).trim();
}

describe('build-package action', () => {
  // @spec APP-UPDATE-PKG-006
  it('should reinstall @tailwindcss/oxide at the version the lockfile resolves, not a hard-coded one', () => {
    const action = read('.github/actions/build-package/action.yml');
    const install = /npm install --no-save .*@tailwindcss\/oxide.*/.exec(action)?.[0] ?? '';

    expect(install).not.toMatch(/oxide@\d/);
    expect(action).toContain("require('./package-lock.json')");
  });

  // @spec APP-UPDATE-PKG-006
  it('should read the version on its own line and refuse a non-semver result before installing', () => {
    const action = read('.github/actions/build-package/action.yml');
    const versionRead = action.indexOf('v=$(node -p');
    const guard = action.indexOf('[[ "$v" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]]');
    const install = action.indexOf('npm install --no-save "@tailwindcss/oxide@${v}"');

    expect(versionRead).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(versionRead);
    expect(install).toBeGreaterThan(guard);
    expect(action.slice(guard, install)).toContain('exit 1');
    expect(action).not.toMatch(/oxide@\$\(/);
  });

  // @spec APP-UPDATE-PKG-006
  it('should read a version out of the lockfile that is a plain semver', () => {
    const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { version?: string }> };

    expect(lock.packages['node_modules/@tailwindcss/oxide']?.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('publish-release action', () => {
  /** The `Delete incomplete draft` step's text. */
  function cleanupStep(): string {
    const action = read('.github/actions/publish-release/action.yml');
    return action.slice(action.indexOf('name: Delete incomplete draft'));
  }

  // @spec APP-UPDATE-DRAFT-004
  it('should run its cleanup after verification on any failure, not only when the release id was output', () => {
    const action = read('.github/actions/publish-release/action.yml');

    expect(action.indexOf('name: Delete incomplete draft')).toBeGreaterThan(
      action.indexOf('name: Verify feed and installer assets'),
    );
    expect(cleanupStep()).toContain('if: ${{ failure() }}');
  });

  // @spec APP-UPDATE-DRAFT-004
  it('should find the draft by tag via env when the upload failed before the id was output', () => {
    const cleanup = cleanupStep();

    expect(cleanup).toContain('TAG: ${{ inputs.tag }}');
    expect(cleanup).toContain('select(.draft and .tag_name == env.TAG)');
  });

  // @spec APP-UPDATE-DRAFT-004
  it('should delete only a release that is still a draft', () => {
    const cleanup = cleanupStep();
    const draftCheck = cleanup.indexOf('--jq .draft)" = true');
    const del = cleanup.indexOf('-X DELETE "repos/${GITHUB_REPOSITORY}/releases/${RELEASE_ID}"');

    expect(draftCheck).toBeGreaterThan(-1);
    expect(del).toBeGreaterThan(draftCheck);
  });
});

describe('publish-release asset verification', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'hyveon-verify-'));
    writeFeed('pkg-win-nsis', 'latest.yml', ['Hyveon-Setup.exe']);
    writeFeed('pkg-mac-dmg', 'latest-mac.yml', ['Hyveon-arm64.zip', 'Hyveon-arm64.dmg']);
    writeFeed('pkg-linux-AppImage', 'latest-linux.yml', ['Hyveon.AppImage']);
  });

  afterEach(() => rmSync(workDir, { recursive: true, force: true }));

  /** Writes an electron-builder-shaped feed listing `urls` where `download-artifact` would place it. */
  function writeFeed(artifact: string, name: string, urls: string[]): void {
    mkdirSync(join(workDir, 'dist', artifact), { recursive: true });
    const files = urls.map((url) => `  - url: ${url}\n    sha512: abc==\n    size: 1\n`).join('');
    writeFileSync(
      join(workDir, 'dist', artifact, name),
      `version: 1.0.0\nfiles:\n${files}path: ${urls[0]}\nsha512: abc==\nreleaseDate: '2026-01-01T00:00:00.000Z'\n`,
    );
  }

  /** Runs the action's real verification script with `gh` stubbed to report `assets`; returns its exit code and output. */
  function verify(assets: string[]): { code: number; output: string } {
    const action = read('.github/actions/publish-release/action.yml').replace(/\r\n/g, '\n');
    const step = action.slice(action.indexOf('name: Verify feed and installer assets'));
    const body = /\n {6}run: \|\n((?: {8}.*\n|\n)+)/.exec(step)?.[1] ?? '';
    const stub = `GITHUB_REPOSITORY=o/r\nRELEASE_ID=1\ngh() { printf '%s\\n' ${assets.map((a) => `'${a}'`).join(' ')}; }\n`;
    try {
      const output = execFileSync('bash', ['-c', `{ ${stub}${body.replace(/^ {8}/gm, '')}\n} 2>&1`], {
        cwd: workDir,
        encoding: 'utf8',
      });
      return { code: 0, output };
    } catch (err) {
      const failed = err as { status: number; stdout: string };
      return { code: failed.status, output: failed.stdout };
    }
  }

  const feeds = ['latest.yml', 'latest-mac.yml', 'latest-linux.yml'];
  const installers = ['Hyveon-Setup.exe', 'Hyveon-arm64.zip', 'Hyveon-arm64.dmg', 'Hyveon.AppImage'];

  // @spec APP-UPDATE-DRAFT-003
  it('should pass when every feed, installer and feed-listed file is an asset', () => {
    expect(verify([...feeds, ...installers])).toMatchObject({ code: 0 });
  });

  // @spec APP-UPDATE-DRAFT-007
  it('should fail when the Windows installer was uploaded under a name latest.yml does not list', () => {
    const renamed = installers.map((name) => name.replace('Hyveon-Setup.exe', 'Hyveon.Setup.exe'));
    const result = verify([...feeds, ...renamed]);

    expect(result.code).toBe(1);
    expect(result.output).toContain('Hyveon-Setup.exe (listed in latest.yml)');
  });

  // @spec APP-UPDATE-DRAFT-007
  it('should fail when a feed lists no files', () => {
    writeFileSync(join(workDir, 'dist', 'pkg-win-nsis', 'latest.yml'), 'version: 1.0.0\n');
    const result = verify([...feeds, ...installers]);

    expect(result.code).toBe(1);
    expect(result.output).toContain('file entries in latest.yml');
  });
});

describe('package workflows', () => {
  // @spec APP-UPDATE-PKG-005
  it('should build the same platform matrix in the PR and release package jobs', () => {
    const pr = packageMatrix(read('.github/workflows/package.yml'));
    const release = packageMatrix(read('.github/workflows/release.yml'));

    expect(pr).toContain('artifact_glob');
    expect(release).toBe(pr);
  });
});
