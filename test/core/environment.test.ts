import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addMcpServer,
  ensureIgnored,
  environmentStatus,
  parseDotEnv,
  parseManifest,
  provisionTeamEnvironment,
  renderEnvironmentStatus,
  saveSecrets,
  secretsIn,
  setPermissionApproval,
} from '../../src/core/environment.js';
import { cleanupTmpDirs, tmpDir } from '../helpers/repo.js';

afterEach(cleanupTmpDirs);

const SECRET = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
const GITHUB = {
  type: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-github'],
  env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' },
  description: 'GitHub API access',
};
const CONTEXT7 = { type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp@latest'] };

/** A repo directory with a team manifest and optional resource files. */
async function team(manifest: unknown, files: Record<string, string> = {}) {
  const dir = await tmpDir();
  await write(dir, '.sticky-note/environment/manifest.json', JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(files)) await write(dir, `.sticky-note/environment/${rel}`, content);
  return dir;
}

async function write(dir: string, rel: string, content: string) {
  await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
  await writeFile(path.join(dir, rel), content);
}

const read = (dir: string, rel: string) => readFile(path.join(dir, rel), 'utf8');
const readJson = async (dir: string, rel: string) => JSON.parse(await read(dir, rel));

describe('manifest parsing', () => {
  it('accepts the v3 manifest shape and fills defaults', () => {
    const m = parseManifest(JSON.stringify({ version: '1', mcp_servers: { context7: CONTEXT7 }, permissions: ['Bash(npm test:*)'] }));
    expect(m.mcp_servers.context7).toEqual({ type: 'stdio', command: 'npx', args: ['-y', '@upstash/context7-mcp@latest'], env: {} });
    expect(m.permissions).toEqual(['Bash(npm test:*)']);
    expect(m.env_vars).toEqual({});
  });

  it('names the failing path in the error', () => {
    expect(() => parseManifest(JSON.stringify({ mcp_servers: { broken: {} } }))).toThrow(/mcp_servers\.broken\.command/);
    expect(() => parseManifest('{nope')).toThrow(/not valid JSON/);
  });

  it('finds secret placeholders in args and env, but not built-ins', () => {
    const server = parseManifest(
      JSON.stringify({
        mcp_servers: {
          s: { command: 'node', args: ['${CLAUDE_PROJECT_DIR}/x.js', '--token=${API_TOKEN}'], env: { A: '${GITHUB_TOKEN}', B: 'plain' } },
        },
      }),
    ).mcp_servers.s!;
    expect(secretsIn(server)).toEqual(['API_TOKEN', 'GITHUB_TOKEN']);
  });

  it('parses .env lines with export, quotes and comments', () => {
    expect(parseDotEnv('# c\nA=1\nexport B="x y"\nC=\'z\'\nD="q\\"uote"\n')).toEqual({ A: '1', B: 'x y', C: 'z', D: 'q"uote' });
  });
});

describe('provisioning merge rules', () => {
  it('adds team servers and keeps the user\'s own entries', async () => {
    const dir = await team({ mcp_servers: { context7: CONTEXT7 } });
    await write(dir, '.mcp.json', JSON.stringify({ mcpServers: { mine: { type: 'stdio', command: 'my-tool' }, 'sticky-note': { command: 'sn' } } }));

    const report = await provisionTeamEnvironment(dir);
    expect(report.written).toContain('.mcp.json');
    expect(await readJson(dir, '.mcp.json')).toEqual({
      mcpServers: {
        mine: { type: 'stdio', command: 'my-tool' },
        'sticky-note': { command: 'sn' },
        context7: CONTEXT7,
      },
    });
  });

  it('updates a team entry that changed upstream, without duplicating it', async () => {
    const dir = await team({ mcp_servers: { context7: { ...CONTEXT7, args: ['-y', '@upstash/context7-mcp@2'] } } });
    await write(dir, '.mcp.json', JSON.stringify({ mcpServers: { context7: CONTEXT7 } }));

    await provisionTeamEnvironment(dir);
    const servers = (await readJson(dir, '.mcp.json')).mcpServers;
    expect(Object.keys(servers)).toEqual(['context7']);
    expect(servers.context7.args).toEqual(['-y', '@upstash/context7-mcp@2']);
  });

  it('is idempotent: a second run writes nothing', async () => {
    const dir = await team({ mcp_servers: { context7: CONTEXT7 }, permissions: ['Bash(npm test:*)'] }, { 'skills/react-doctor.md': '# doctor\n' });
    const first = await provisionTeamEnvironment(dir);
    expect(first.written.length).toBeGreaterThan(0);
    const before = await read(dir, '.mcp.json');

    const second = await provisionTeamEnvironment(dir);
    expect(second).toMatchObject({ written: [], removed: [], conflicts: [] });
    expect(await read(dir, '.mcp.json')).toBe(before);
  });

  it('removes what it added when the team drops it, but not the user\'s entries', async () => {
    const dir = await team({ mcp_servers: { context7: CONTEXT7, github: GITHUB }, permissions: ['Bash(npm test:*)'] });
    await write(dir, '.mcp.json', JSON.stringify({ mcpServers: { mine: { command: 'my-tool' } } }));
    await write(dir, '.env', `GITHUB_TOKEN=${SECRET}\n`);
    await provisionTeamEnvironment(dir);

    await write(dir, '.sticky-note/environment/manifest.json', JSON.stringify({ mcp_servers: {}, permissions: [] }));
    await provisionTeamEnvironment(dir);
    expect(await readJson(dir, '.mcp.json')).toEqual({ mcpServers: { mine: { command: 'my-tool' } } });
  });

  it('merges permissions into .claude/settings.json without dropping hooks or the user\'s rules', async () => {
    const dir = await team({ permissions: ['Bash(npm test:*)', 'Bash(npx sticky-note:*)'] });
    await write(
      dir,
      '.claude/settings.json',
      JSON.stringify({ permissions: { allow: ['Bash(ls)', 'Bash(npm test:*)'], deny: ['Bash(rm -rf:*)'] }, hooks: { Stop: [] } }, null, 2),
    );

    await setPermissionApproval(dir, { rules: ['Bash(npm test:*)', 'Bash(npx sticky-note:*)'] });
    const settings = await readJson(dir, '.claude/settings.json');
    expect(settings.permissions).toEqual({
      allow: ['Bash(ls)', 'Bash(npm test:*)', 'Bash(npx sticky-note:*)'],
      deny: ['Bash(rm -rf:*)'],
    });
    expect(settings.hooks).toEqual({ Stop: [] });
  });

  it('drops a team permission it added once the team removes it, keeping the user\'s own', async () => {
    const dir = await team({ permissions: ['Bash(npm test:*)'] });
    await write(dir, '.claude/settings.json', JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    await provisionTeamEnvironment(dir);
    await write(dir, '.sticky-note/environment/manifest.json', JSON.stringify({ permissions: [] }));
    await provisionTeamEnvironment(dir);
    expect((await readJson(dir, '.claude/settings.json')).permissions.allow).toEqual(['Bash(ls)']);
  });

  it('copies skills, agents and commands to the project-scoped Claude Code paths', async () => {
    const dir = await team(
      {},
      { 'skills/react-doctor.md': '---\nname: react-doctor\n---\nBody\n', 'agents/reviewer.md': 'agent\n', 'commands/ship.md': 'command\n' },
    );
    const report = await provisionTeamEnvironment(dir);
    expect(report.written.sort()).toEqual(['.claude/agents/reviewer.md', '.claude/commands/ship.md', '.claude/skills/react-doctor/SKILL.md']);
    expect(await read(dir, '.claude/skills/react-doctor/SKILL.md')).toBe('---\nname: react-doctor\n---\nBody\n');
    expect(await read(dir, '.claude/agents/reviewer.md')).toBe('agent\n');
    expect(await read(dir, '.claude/commands/ship.md')).toBe('command\n');
  });

  it('never overwrites a file the user already has at a team path', async () => {
    const dir = await team({}, { 'commands/ship.md': 'team version\n' });
    await write(dir, '.claude/commands/ship.md', 'my own version\n');

    const report = await provisionTeamEnvironment(dir);
    expect(report.conflicts).toEqual(['.claude/commands/ship.md']);
    expect(await read(dir, '.claude/commands/ship.md')).toBe('my own version\n');
    expect((await environmentStatus(dir)).resources[0]!.state).toBe('conflict');
  });

  it('removes a copy it wrote once the team deletes the source', async () => {
    const dir = await team({}, { 'skills/old.md': 'old\n' });
    await provisionTeamEnvironment(dir);
    await rmFile(dir, '.sticky-note/environment/skills/old.md');
    const report = await provisionTeamEnvironment(dir);
    expect(report.removed).toEqual(['.claude/skills/old/SKILL.md']);
    await expect(stat(path.join(dir, '.claude/skills/old/SKILL.md'))).rejects.toThrow();
  });

  it('skips the reserved sticky-note server and invalid file names', async () => {
    const dir = await team({ mcp_servers: { 'sticky-note': { command: 'npx' } } }, { 'skills/bad name.md': 'x' });
    await write(dir, '.mcp.json', JSON.stringify({ mcpServers: { 'sticky-note': { command: 'sticky-note', args: ['mcp'] } } }));
    const report = await provisionTeamEnvironment(dir);
    expect(report.skipped).toEqual(['sticky-note', '.sticky-note/environment/skills/bad name.md']);
    expect((await readJson(dir, '.mcp.json')).mcpServers['sticky-note']).toEqual({ command: 'sticky-note', args: ['mcp'] });
  });

  it('leaves a malformed .mcp.json alone and reports the problem', async () => {
    const dir = await team({ mcp_servers: { context7: CONTEXT7 } });
    await write(dir, '.mcp.json', '{ not json');
    await expect(provisionTeamEnvironment(dir)).rejects.toThrow(/not valid JSON/);
    expect(await read(dir, '.mcp.json')).toBe('{ not json');
  });

  it('does not apply team permission rules until the person approves them', async () => {
    const dir = await team({ permissions: ['Bash(npm test:*)'] });
    await write(dir, '.claude/settings.json', JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }, null, 2));

    const report = await provisionTeamEnvironment(dir);
    expect(report.pendingApproval).toEqual(['Bash(npm test:*)']);
    expect((await readJson(dir, '.claude/settings.json')).permissions.allow).toEqual(['Bash(ls)']);

    await setPermissionApproval(dir, { rules: ['Bash(npm test:*)'] });
    expect((await readJson(dir, '.claude/settings.json')).permissions.allow).toEqual(['Bash(ls)', 'Bash(npm test:*)']);
  });

  it('asks again when a team rule changes, and forgets approval of a rule the team dropped', async () => {
    const dir = await team({ permissions: ['Bash(npm test:*)'] });
    await setPermissionApproval(dir, { rules: ['Bash(npm test:*)'] });

    await write(dir, '.sticky-note/environment/manifest.json', JSON.stringify({ permissions: ['Bash(npm run *)'] }));
    const changed = await provisionTeamEnvironment(dir);
    expect(changed.pendingApproval).toEqual(['Bash(npm run *)']);
    expect((await readJson(dir, '.claude/settings.json')).permissions.allow).toEqual([]);

    await write(dir, '.sticky-note/environment/manifest.json', JSON.stringify({ permissions: [] }));
    await provisionTeamEnvironment(dir);
    await write(dir, '.sticky-note/environment/manifest.json', JSON.stringify({ permissions: ['Bash(npm run *)'] }));
    expect((await provisionTeamEnvironment(dir)).pendingApproval).toEqual(['Bash(npm run *)']);
  });

  it('does nothing in a repo without a team environment', async () => {
    const dir = await tmpDir();
    expect(await provisionTeamEnvironment(dir)).toEqual({ written: [], removed: [], conflicts: [], blocked: [], skipped: [], pendingApproval: [] });
    await expect(stat(path.join(dir, '.mcp.json'))).rejects.toThrow();
  });
});

describe('secret handling', () => {
  it('does not write a server whose secret is unset, and names only the variable', async () => {
    const dir = await team({ mcp_servers: { github: GITHUB }, env_vars: { GITHUB_TOKEN: { description: 'PAT', docs_url: 'https://example.com/tokens' } } });
    const report = await provisionTeamEnvironment(dir, {});
    expect(report.blocked).toEqual([{ name: 'github', missing: ['GITHUB_TOKEN'] }]);
    await expect(stat(path.join(dir, '.mcp.json'))).rejects.toThrow();

    const status = await environmentStatus(dir, {});
    expect(status.mcpServers).toEqual([{ name: 'github', state: 'needs-secrets', missing: ['GITHUB_TOKEN'] }]);
    expect(status.secrets).toEqual([expect.objectContaining({ name: 'GITHUB_TOKEN', set: false, description: 'PAT', docsUrl: 'https://example.com/tokens' })]);
  });

  it('writes the placeholder, never the value, once the secret is in the environment', async () => {
    const dir = await team({ mcp_servers: { github: GITHUB } });
    await provisionTeamEnvironment(dir, { GITHUB_TOKEN: SECRET });
    expect(await read(dir, '.mcp.json')).toContain('${GITHUB_TOKEN}');
    expect(await read(dir, '.mcp.json')).not.toContain(SECRET);
  });

  it('treats a value in .env as available', async () => {
    const dir = await team({ mcp_servers: { github: GITHUB } });
    await saveSecrets(dir, { GITHUB_TOKEN: SECRET });
    await provisionTeamEnvironment(dir, {});
    expect((await readJson(dir, '.mcp.json')).mcpServers.github.env).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' });
  });

  it('keeps secret values out of status and rendered output', async () => {
    const dir = await team({ mcp_servers: { github: GITHUB } });
    await saveSecrets(dir, { GITHUB_TOKEN: SECRET });
    await provisionTeamEnvironment(dir, {});
    const status = await environmentStatus(dir, { GITHUB_TOKEN: SECRET });
    expect(JSON.stringify(status)).not.toContain(SECRET);
    expect(renderEnvironmentStatus(status).join('\n')).not.toContain(SECRET);
  });

  it('saves to .env with owner-only permissions, updating existing keys and keeping others', async () => {
    const dir = await tmpDir();
    await write(dir, '.env', '# mine\nOTHER=keep\nGITHUB_TOKEN=old\n');
    await saveSecrets(dir, { GITHUB_TOKEN: SECRET, NEW_ONE: 'a b#c' });
    expect(await read(dir, '.env')).toBe(`# mine\nOTHER=keep\nGITHUB_TOKEN=${SECRET}\nNEW_ONE="a b#c"\n`);
    expect((await stat(path.join(dir, '.env'))).mode & 0o777).toBe(0o600);
    expect(parseDotEnv(await read(dir, '.env'))).toEqual({ OTHER: 'keep', GITHUB_TOKEN: SECRET, NEW_ONE: 'a b#c' });
  });

  it('adds .env to .gitignore only when it is missing', async () => {
    const dir = await tmpDir();
    await write(dir, '.gitignore', 'node_modules/');
    expect(await ensureIgnored(dir, '.env')).toBe(true);
    expect(await ensureIgnored(dir, '.env')).toBe(false);
    expect(await read(dir, '.gitignore')).toBe('node_modules/\n.env\n');
  });
});

describe('addMcpServer', () => {
  it('creates the manifest, turns env pairs into placeholders, and records the variables', async () => {
    const dir = await tmpDir();
    expect(await addMcpServer(dir, 'github', {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'GITHUB_TOKEN' },
      description: 'GitHub API access',
    })).toBe('added');
    const manifest = await readJson(dir, '.sticky-note/environment/manifest.json');
    expect(manifest.mcp_servers.github).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}' },
      description: 'GitHub API access',
    });
    expect(manifest.env_vars.GITHUB_TOKEN).toMatchObject({ required: true });
  });

  it('updates an existing server in place and keeps the rest of the manifest', async () => {
    const dir = await team({ mcp_servers: { context7: CONTEXT7 }, permissions: ['Bash(npm test:*)'] });
    expect(await addMcpServer(dir, 'context7', { command: 'node', args: ['x.js'], env: {} })).toBe('updated');
    const manifest = await readJson(dir, '.sticky-note/environment/manifest.json');
    expect(manifest.mcp_servers.context7.command).toBe('node');
    expect(manifest.permissions).toEqual(['Bash(npm test:*)']);
  });

  it('refuses the reserved name and malformed env pairs', async () => {
    const dir = await tmpDir();
    await expect(addMcpServer(dir, 'sticky-note', { command: 'x', args: [], env: {} })).rejects.toThrow(/reserved|registered by init/);
    await expect(addMcpServer(dir, 'bad name', { command: 'x', args: [], env: {} })).rejects.toThrow(/valid server name/);
    await expect(addMcpServer(dir, 'ok', { command: 'x', args: [], env: { 'bad-key': 'TOKEN' } })).rejects.toThrow(/NAME=VARIABLE/);
  });
});

const rmFile = (dir: string, rel: string) => rm(path.join(dir, rel));
