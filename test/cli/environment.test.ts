import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Services } from '../../src/cli/context.js';
import { localStateDir } from '../../src/core/paths.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { runCli } from '../helpers/cli.js';
import { cleanupTmpDirs, makeRepo } from '../helpers/repo.js';

afterEach(cleanupTmpDirs);

// A variable name no developer's shell is likely to export, so the tests control whether it is set.
const TOKEN_VAR = 'STICKY_TEST_TEAM_TOKEN';
const SECRET = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';

async function setup() {
  const repo = await makeRepo();
  expect((await runCli(['init', '--skip-hooks'], { cwd: repo.dir })).code).toBe(0);
  const hook = (payload: Record<string, unknown>) =>
    runCli(['run-hook', 'claude-code'], {
      cwd: repo.dir,
      stdin: JSON.stringify({ session_id: 'sess-env', cwd: repo.dir, transcript_path: '/dev/null', ...payload }),
    });
  const start = () => hook({ hook_event_name: 'SessionStart', source: 'startup' });
  const file = (rel: string) => readFile(path.join(repo.dir, rel), 'utf8');
  const write = async (rel: string, content: string) => {
    await mkdir(path.dirname(path.join(repo.dir, rel)), { recursive: true });
    await writeFile(path.join(repo.dir, rel), content);
  };
  const run = (argv: string[]) => runCli(argv, { cwd: repo.dir });
  return { ...repo, hook, start, file, write, run };
}

/** The team commits a manifest and a skill; the teammate has their own MCP server and settings. */
async function teamRepo() {
  const repo = await setup();
  await repo.write(
    '.sticky-note/environment/manifest.json',
    JSON.stringify({ mcp_servers: { context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@latest'] } }, permissions: ['Bash(npm test:*)'] }, null, 2),
  );
  await repo.write('.sticky-note/environment/skills/react-doctor.md', '# React doctor\n');
  const mcp = JSON.parse(await repo.file('.mcp.json'));
  mcp.mcpServers.mine = { type: 'stdio', command: 'my-tool' };
  await repo.write('.mcp.json', JSON.stringify(mcp, null, 2));
  await repo.write(
    '.claude/settings.json',
    JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }, null, 2),
  );
  return repo;
}

describe('team environment sync', () => {
  it('provisions on session start, keeps the teammate\'s own config, and never blocks on the hook', async () => {
    const repo = await teamRepo();
    const add = await runCli(
      ['env', 'add-server', 'github', '--command', 'npx', '--arg=-y', '--arg=@modelcontextprotocol/server-github', '--env', `GITHUB_PERSONAL_ACCESS_TOKEN=${TOKEN_VAR}`, '--description', 'GitHub API access', '--json'],
      { cwd: repo.dir },
    );
    expect(add.code).toBe(0);
    expect(add.json()).toMatchObject({ ok: true, name: 'github', result: 'added' });

    expect((await repo.start()).code).toBe(0);

    const mcp = JSON.parse(await repo.file('.mcp.json'));
    expect(Object.keys(mcp.mcpServers).sort()).toEqual(['context7', 'mine', 'sticky-note']);
    expect(mcp.mcpServers.mine).toEqual({ type: 'stdio', command: 'my-tool' });
    expect(await repo.file('.claude/skills/react-doctor/SKILL.md')).toBe('# React doctor\n');

    // Team permission rules wait for this person's approval.
    const before = JSON.parse(await repo.file('.claude/settings.json'));
    expect(before.permissions.allow).toEqual(['Bash(ls)']);
    expect(before.hooks.Stop).toHaveLength(1);

    const approve = await runCli(['env', 'approve-permissions', '--yes', '--json'], { cwd: repo.dir });
    expect(approve.code).toBe(0);
    const settings = JSON.parse(await repo.file('.claude/settings.json'));
    expect(settings.permissions.allow).toEqual(['Bash(ls)', 'Bash(npm test:*)']);
    expect(settings.hooks.Stop).toHaveLength(1);
  });

  it('does not write a secret-needing server until its secret exists', async () => {
    const repo = await teamRepo();
    await repo.run(['env', 'add-server', 'github', '--arg=-y', '--arg=@modelcontextprotocol/server-github', '--env', `GITHUB_PERSONAL_ACCESS_TOKEN=${TOKEN_VAR}`]);
    await repo.start();
    expect(JSON.parse(await repo.file('.mcp.json')).mcpServers.github).toBeUndefined();

    const status = await runCli(['env', 'status', '--json'], { cwd: repo.dir });
    expect(status.code).toBe(0);
    const github = status.json().mcpServers.find((s: { name: string }) => s.name === 'github');
    expect(github).toEqual({ name: 'github', state: 'needs-secrets', missing: [TOKEN_VAR] });
    expect(status.out).not.toContain(SECRET);
  });

  it('bootstrap saves the secret to a gitignored .env and writes only the placeholder to .mcp.json', async () => {
    const repo = await teamRepo();
    await repo.run(['env', 'add-server', 'github', '--arg=-y', '--arg=@modelcontextprotocol/server-github', '--env', `GITHUB_PERSONAL_ACCESS_TOKEN=${TOKEN_VAR}`]);
    await repo.start();

    process.env[TOKEN_VAR] = SECRET;
    let boot;
    try {
      boot = await runCli(['bootstrap'], { cwd: repo.dir });
    } finally {
      delete process.env[TOKEN_VAR];
    }
    expect(boot.code).toBe(0);
    expect(boot.out).not.toContain(SECRET);
    expect(boot.out).toContain(TOKEN_VAR);

    expect(await repo.file('.env')).toContain(`${TOKEN_VAR}=${SECRET}`);
    expect(await repo.file('.gitignore')).toContain('.env');
    const mcp = await repo.file('.mcp.json');
    expect(JSON.parse(mcp).mcpServers.github.env).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: `\${${TOKEN_VAR}}` });
    expect(mcp).not.toContain(SECRET);

    // Commit everything the team would share: the secret must not be in any committed file.
    await repo.git.run(['add', '-A']);
    await repo.git.run(['commit', '--quiet', '-m', 'team environment']);
    expect(await repo.git.tryRun(['check-ignore', '.env'])).toBe('.env');
    expect(await repo.git.tryRun(['grep', '-F', SECRET, 'HEAD'])).toBeNull();
  });

  it('is idempotent across sessions and rewrites nothing once provisioned', async () => {
    const repo = await teamRepo();
    await repo.start();
    const before = await repo.file('.mcp.json');
    const settings = await repo.file('.claude/settings.json');
    await repo.start();
    expect(await repo.file('.mcp.json')).toBe(before);
    expect(await repo.file('.claude/settings.json')).toBe(settings);
  });

  it('logs and carries on when the team config cannot be merged', async () => {
    const repo = await teamRepo();
    await repo.write('.mcp.json', '{ broken');
    const result = await repo.start();
    expect(result.code).toBe(0);
    const log = path.join(await localStateDir(repo.git), 'logs', 'hooks.log');
    expect(await readFile(log, 'utf8')).toMatch(/environment not provisioned: \.mcp\.json is not valid JSON/);
  });

  it('reports the status with no environment, and env status lists the provisioned pieces', async () => {
    const bare = await setup();
    expect((await runCli(['env', 'status'], { cwd: bare.dir })).out).toMatch(/No team environment/);

    const repo = await teamRepo();
    await repo.start();
    expect((await runCli(['env', 'approve-permissions', '--yes'], { cwd: repo.dir })).code).toBe(0);
    const human = (await runCli(['env', 'status'], { cwd: repo.dir })).out;
    expect(human).toMatch(/provisioned\s+context7/);
    expect(human).toMatch(/provisioned\s+\.claude\/skills\/react-doctor\/SKILL\.md/);
    expect(human).toMatch(/provisioned\s+Bash\(npm test:\*\)/);
  });

  it('exposes the same status read-only through the get_environment_status MCP tool', async () => {
    const repo = await teamRepo();
    await repo.run(['env', 'add-server', 'github', '--arg=-y', '--arg=@modelcontextprotocol/server-github', '--env', `GITHUB_PERSONAL_ACCESS_TOKEN=${TOKEN_VAR}`]);
    await repo.start();

    const server = createMcpServer(new Services(repo.dir), '0.0.0-test');
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const result = (await client.callTool({ name: 'get_environment_status', arguments: {} })) as { content: { text: string }[]; isError?: boolean };
    const text = result.content.map((c) => c.text).join('\n');
    expect(result.isError).toBeFalsy();
    expect(text).toMatch(/needs-secrets\s+github/);
    expect(text).toMatch(/provisioned\s+context7/);
    expect(text).not.toContain(SECRET);
  });
});
