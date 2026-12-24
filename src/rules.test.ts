import { describe, expect, it } from 'vitest';
import { ignores, inScope, loadRules } from './rules.js';

/** A base commit held in memory. */
const base =
  (files: Record<string, unknown>) =>
  async (path: string): Promise<string | undefined> => {
    const value = files[path];
    return value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value);
  };

const ROOT = {
  '.greptile/config.json': {
    instructions: 'This is a monorepo.',
    ignorePatterns: 'dist/**\n*.generated.*\npnpm-lock.yaml\n**/__snapshots__/**',
    rules: [
      { id: 'no-any', rule: 'Never use any.', severity: 'high', scope: ['**/*.{ts,tsx}', '!**/generated/**'] },
      { id: 'pkg-versions', rule: 'Use workspace:* versions.', scope: ['**/package.json'] },
      { id: 'tests-named', rule: 'Name unit tests .spec.ts.', scope: ['packages/{api,web}/**/*.spec.ts'] },
      { id: 'off', rule: 'Disabled at the source.', enabled: false },
      { rule: 'A rule with no id or scope.' },
      { id: 'broken' },
    ],
  },
  '.greptile/rules.md': '# Root guidance',
  '.greptile/files.json': {
    files: [
      { path: 'AGENTS.md', description: 'Development guide' },
      { path: 'docs/migrations.md', scope: ['packages/api/src/migrations/**'] },
    ],
  },
  // Ignored: a .greptile/ folder sits beside it.
  'greptile.json': { rules: [{ id: 'legacy-root', rule: 'Must not load.' }] },
  'packages/api/.greptile/config.json': {
    disabledRules: ['pkg-versions'],
    rules: [{ id: 'delete-path', rule: 'New resources need a delete path.', scope: ['src/migrations/**'] }],
  },
  'packages/api/.greptile/rules.md': '# API guidance',
  'packages/api/.greptile/files.json': { files: [{ path: 'schema.sql' }] },
  'packages/legacy/greptile.json': { instructions: 'Legacy package.', rules: [{ id: 'legacy', rule: 'Old style.' }] },
};

const ids = (rules: { id?: string; rule: string }[]): string[] => rules.map((rule) => rule.id ?? rule.rule);

describe('loadRules', () => {
  it('applies root rules by scope, with negation and braces', async () => {
    const rules = await loadRules(
      ['src/a.ts', 'src/generated/b.ts', 'package.json', 'packages/web/x.spec.ts'],
      base(ROOT),
    );
    expect(ids(rules.get('src/a.ts')?.rules ?? [])).toEqual(['no-any', 'A rule with no id or scope.']);
    expect(ids(rules.get('src/generated/b.ts')?.rules ?? [])).toEqual(['A rule with no id or scope.']);
    expect(ids(rules.get('package.json')?.rules ?? [])).toEqual(['pkg-versions', 'A rule with no id or scope.']);
    expect(ids(rules.get('packages/web/x.spec.ts')?.rules ?? [])).toContain('tests-named');
    expect(rules.get('src/a.ts')?.rules[0]).toEqual({ id: 'no-any', rule: 'Never use any.', severity: 'high' });
  });

  it('adds a nested folder to its parents, scoped to its own directory, and lets it disable a parent rule', async () => {
    const rules = await loadRules(['packages/api/src/migrations/1.ts', 'packages/api/package.json'], base(ROOT));
    const migration = rules.get('packages/api/src/migrations/1.ts');
    expect(ids(migration?.rules ?? [])).toEqual(['no-any', 'A rule with no id or scope.', 'delete-path']);
    expect(migration?.prose).toEqual(['This is a monorepo.', '# Root guidance', '# API guidance']);
    expect(migration?.docs).toEqual([
      { path: 'AGENTS.md', description: 'Development guide' },
      { path: 'docs/migrations.md' },
      { path: 'packages/api/schema.sql' },
    ]);
    expect(ids(rules.get('packages/api/package.json')?.rules ?? [])).toEqual(['A rule with no id or scope.']);
  });

  it('reads greptile.json only where no .greptile/ folder exists', async () => {
    const rules = await loadRules(['packages/legacy/index.js', 'index.js'], base(ROOT));
    expect(ids(rules.get('packages/legacy/index.js')?.rules ?? [])).toEqual(['A rule with no id or scope.', 'legacy']);
    expect(rules.get('packages/legacy/index.js')?.prose).toContain('Legacy package.');
    expect(ids(rules.get('index.js')?.rules ?? [])).not.toContain('legacy-root');
  });

  it('marks ignored files, and leaves out rules the caller skips', async () => {
    const rules = await loadRules(
      ['dist/a.js', 'packages/api/dist/a.js', 'src/x.generated.ts', 'packages/web/pnpm-lock.yaml', 'src/a.ts'],
      base(ROOT),
      ['no-any'],
    );
    expect([...rules].filter(([, file]) => file.ignored).map(([path]) => path)).toEqual([
      'dist/a.js',
      'src/x.generated.ts',
      'packages/web/pnpm-lock.yaml',
    ]);
    expect(ids(rules.get('src/a.ts')?.rules ?? [])).toEqual(['A rule with no id or scope.']);
  });

  it('returns nothing to apply for a repository with no config, and reads each folder once', async () => {
    const seen: string[] = [];
    const rules = await loadRules(['a/b/c.ts', 'a/b/d.ts'], async (path) => {
      seen.push(path);
      return undefined;
    });
    expect(rules.get('a/b/c.ts')).toEqual({ ignored: false, rules: [], prose: [], docs: [], sources: [] });
    expect(seen).toHaveLength(new Set(seen).size);
  });

  it('refuses a config it cannot parse, naming the file', async () => {
    await expect(loadRules(['a.ts'], base({ '.greptile/config.json': '{ nope' }))).rejects.toThrow(
      '.greptile/config.json is not valid JSON',
    );
    await expect(loadRules(['a.ts'], base({ '.greptile/files.json': '[]' }))).rejects.toThrow(
      '.greptile/files.json must hold a JSON object',
    );
  });
});

describe('AGENTS.md and CLAUDE.md', () => {
  const GUIDED = {
    'AGENTS.md': '# Repo guide\nAdd a changeset for any user-facing change.',
    'CLAUDE.md': '@AGENTS.md',
    'packages/api/CLAUDE.md': 'Every query filters by organization id.',
    'packages/api/AGENTS.md': 'Every query filters by organization id.',
    'packages/web/CLAUDE.md': '../../AGENTS.md',
  };

  it('apply to their own directory and everything under it, root first', async () => {
    const rules = await loadRules(['packages/api/src/a.ts', 'src/b.ts'], base(GUIDED));
    expect(rules.get('packages/api/src/a.ts')?.prose).toEqual([
      'From AGENTS.md:\n# Repo guide\nAdd a changeset for any user-facing change.',
      'From packages/api/AGENTS.md:\nEvery query filters by organization id.',
    ]);
    expect(rules.get('src/b.ts')?.prose).toHaveLength(1);
    expect(rules.get('packages/api/src/a.ts')?.sources).toEqual(['AGENTS.md', 'packages/api/AGENTS.md']);
  });

  it('leave out a guide that only points at another one, and a copy of one', async () => {
    const rules = await loadRules(['packages/web/a.ts'], base(GUIDED));
    // The root CLAUDE.md is an import line and the one in packages/web is a symlink, which git shows as its target.
    expect(rules.get('packages/web/a.ts')?.sources).toEqual(['AGENTS.md']);
  });

  it('add to a .greptile/ folder beside them instead of replacing it', async () => {
    const rules = await loadRules(['src/a.ts'], base({ ...ROOT, 'AGENTS.md': 'Use pnpm.' }));
    expect(rules.get('src/a.ts')?.prose).toEqual([
      'This is a monorepo.',
      '# Root guidance',
      'From AGENTS.md:\nUse pnpm.',
    ]);
    expect(ids(rules.get('src/a.ts')?.rules ?? [])).toContain('no-any');
    expect(rules.get('src/a.ts')?.sources).toEqual([
      '.greptile/config.json',
      '.greptile/rules.md',
      '.greptile/files.json',
      'AGENTS.md',
    ]);
  });

  it('keeps long guidance pinned to the base instead of asking tools to read the working tree', async () => {
    const text = 'x'.repeat(20_001) + 'BASE ONLY';
    const rules = await loadRules(['a.ts'], base({ 'AGENTS.md': text }));
    expect(rules.get('a.ts')?.prose).toEqual(['From AGENTS.md:\n' + text]);
    expect(rules.get('a.ts')?.docs).toEqual([]);
  });

  it('loads REVIEW.md from the base commit alongside AGENTS.md and cascades nested REVIEW.md', async () => {
    const files = {
      'AGENTS.md': 'Run pnpm test.',
      'REVIEW.md': 'Failure means leaking secrets.',
      'packages/api/REVIEW.md': 'Every route checks auth.',
    };
    const rules = await loadRules(['packages/api/src/route.ts', 'src/index.ts'], base(files));
    expect(rules.get('packages/api/src/route.ts')?.sources).toEqual([
      'AGENTS.md',
      'REVIEW.md',
      'packages/api/REVIEW.md',
    ]);
    expect(rules.get('packages/api/src/route.ts')?.prose).toEqual([
      'From AGENTS.md:\nRun pnpm test.',
      'From REVIEW.md:\nFailure means leaking secrets.',
      'From packages/api/REVIEW.md:\nEvery route checks auth.',
    ]);
    expect(rules.get('src/index.ts')?.sources).toEqual(['AGENTS.md', 'REVIEW.md']);
  });
});

describe('.coderabbit.yaml', () => {
  const YAML = `# yaml-language-server: $schema=https://coderabbit.ai/integrations/schema.v2.json
language: en-US
reviews:
  profile: chill
  path_filters:
    - "!**/*.snap"
    - "!dist/**"
  path_instructions:
    - path: "src/api/**/*.ts"
      instructions: |
        Every handler checks the caller's organization.
        Never log a token.
    - path: "**/*.test.ts"
      instructions: Tests assert on behavior, not on mocks.
    - path: 42
`;

  it('gives a path its instructions and leaves filtered files out', async () => {
    const rules = await loadRules(
      ['src/api/users/get.ts', 'src/api/users/get.test.ts', 'src/ui/a.tsx', 'dist/a.js', 'src/__snapshots__/a.snap'],
      base({ '.coderabbit.yaml': YAML }),
    );
    expect(rules.get('src/api/users/get.ts')?.prose).toEqual([
      "For files matching src/api/**/*.ts (.coderabbit.yaml):\nEvery handler checks the caller's organization.\nNever log a token.",
    ]);
    expect(rules.get('src/api/users/get.test.ts')?.prose).toHaveLength(2);
    expect(rules.get('src/ui/a.tsx')).toMatchObject({ ignored: false, prose: [], sources: ['.coderabbit.yaml'] });
    expect(rules.get('dist/a.js')?.ignored).toBe(true);
    expect(rules.get('src/__snapshots__/a.snap')?.ignored).toBe(true);
  });

  it('reviews only what a plain pattern names once there is one, as CodeRabbit does', async () => {
    const filters = (list: string[]): Record<string, string> => ({
      '.coderabbit.yml': `reviews:\n  path_filters: ${JSON.stringify(list)}\n`,
    });
    const rules = await loadRules(
      ['src/a.ts', 'src/gen/b.ts', 'package.json'],
      base(filters(['src/**', '!src/gen/**'])),
    );
    expect([...rules].map(([path, file]) => [path, file.ignored])).toEqual([
      ['src/a.ts', false],
      ['src/gen/b.ts', true],
      ['package.json', true],
    ]);
  });

  it('reads the filters where version 3 keeps them', async () => {
    const yaml = 'version: 3\nreviews:\n  behavior:\n    path_filters:\n      - "!docs/**"\n';
    const rules = await loadRules(['docs/a.md', 'src/a.ts'], base({ '.coderabbit.yaml': yaml }));
    expect(rules.get('docs/a.md')?.ignored).toBe(true);
    expect(rules.get('src/a.ts')?.ignored).toBe(false);
  });

  it('cannot put back a file the .greptile/ config ignores, and the other way round', async () => {
    const files = {
      '.greptile/config.json': { ignorePatterns: 'vendor/**' },
      '.coderabbit.yaml': 'reviews:\n  path_filters: ["vendor/**", "src/**", "!src/old/**"]\n',
    };
    const rules = await loadRules(['vendor/a.js', 'src/old/a.ts', 'src/a.ts'], base(files));
    expect(rules.get('vendor/a.js')?.ignored).toBe(true);
    expect(rules.get('src/old/a.ts')?.ignored).toBe(true);
    expect(rules.get('src/a.ts')?.ignored).toBe(false);
  });

  it('is fine with a file that sets nothing this reads, and refuses one that is not YAML', async () => {
    const empty = await loadRules(['a.ts'], base({ '.coderabbit.yaml': '# nothing yet\n' }));
    expect(empty.get('a.ts')).toMatchObject({ ignored: false, prose: [], sources: ['.coderabbit.yaml'] });
    await expect(loadRules(['a.ts'], base({ '.coderabbit.yaml': 'reviews: [unclosed' }))).rejects.toThrow(
      '.coderabbit.yaml is not valid YAML',
    );
    await expect(loadRules(['a.ts'], base({ '.coderabbit.yaml': '- a\n- b\n' }))).rejects.toThrow(
      '.coderabbit.yaml must hold a YAML mapping',
    );
  });
});

describe('inScope and ignores', () => {
  it('treats a scope of only negations as everything else', () => {
    expect(inScope('src/a.ts', ['!**/*.md'])).toBe(true);
    expect(inScope('README.md', ['!**/*.md'])).toBe(false);
    expect(inScope('anything', [])).toBe(true);
  });

  it('follows .gitignore: directories, anchoring, comments and re-inclusion', () => {
    expect(ignores('a/node_modules/x.js', ['node_modules/'])).toBe(true);
    expect(ignores('a/node_modules', ['node_modules/'])).toBe(false);
    expect(ignores('a/build/x.js', ['/build'])).toBe(false);
    expect(ignores('build/x.js', ['/build'])).toBe(true);
    expect(ignores('a.log', ['# logs', '', '*.log', '!a.log'])).toBe(false);
    expect(ignores('b.log', ['*.log', '!a.log'])).toBe(true);
  });

  it('does not re-include a file under an ignored directory, as git does not', () => {
    expect(ignores('dist/keep.ts', ['dist/', '!dist/keep.ts'])).toBe(true);
    expect(ignores('dist/sub/keep.ts', ['dist/**', '!dist/sub/keep.ts'])).toBe(true);
    // Ignoring a directory's contents, and not the directory, leaves room to re-include one of them.
    expect(ignores('dist/keep.ts', ['dist/*', '!dist/keep.ts'])).toBe(false);
    expect(ignores('dist/other.ts', ['dist/*', '!dist/keep.ts'])).toBe(true);
  });
});
