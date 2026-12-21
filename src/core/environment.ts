import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

/**
 * Team environment sync. The team's AI setup (MCP servers, skills, agents,
 * commands, permissions) is committed under .sticky-note/environment/ and
 * provisioned into the project-scoped Claude Code locations when a teammate's
 * session starts. Local only: no network, no cloud.
 *
 * Merge rules: entries the user added are never touched. Team entries are added
 * or updated. Anything this module wrote earlier (tracked in a machine-local
 * state file) is removed when the team drops it. Files the user already owns at
 * a target path are never overwritten; they are reported as conflicts.
 *
 * Secrets: an MCP server whose `${VAR}` placeholders have no value (process env
 * or .env) is not written. Secret values are never written to a committed file.
 */

export const ENVIRONMENT_DIR = path.join('.sticky-note', 'environment');
export const MANIFEST_PATH = path.join(ENVIRONMENT_DIR, 'manifest.json');
export const DOTENV_FILE = '.env';
/** Machine-local record of what this module wrote. Under .sticky-note/*, so never committed. */
const STATE_PATH = path.join('.sticky-note', 'environment-state.json');
const MCP_PATH = '.mcp.json';
const SETTINGS_PATH = path.join('.claude', 'settings.json');
/** Registered by `init`; a team manifest may not redefine it. */
export const RESERVED_SERVER = 'sticky-note';
/** Placeholders Claude Code fills in itself, so they never need a secret. */
const BUILT_IN_VARS = new Set(['CLAUDE_PROJECT_DIR']);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export const RESOURCE_KINDS = ['skills', 'agents', 'commands'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export const McpServer = z.object({
  type: z.literal('stdio').default('stdio'),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  /** Values may be `${VAR}` placeholders, which are secrets to be provided by bootstrap. */
  env: z.record(z.string(), z.string()).default({}),
  description: z.string().optional(),
});
export type McpServer = z.infer<typeof McpServer>;

export const EnvVarMeta = z.object({
  description: z.string().optional(),
  docs_url: z.string().optional(),
  required: z.boolean().default(true),
});

/** `.sticky-note/environment/manifest.json`. Keys match the v3 format so existing team manifests load. */
export const Manifest = z.object({
  version: z.string().default('1'),
  mcp_servers: z.record(z.string(), McpServer).default({}),
  permissions: z.array(z.string().min(1)).default([]),
  env_vars: z.record(z.string(), EnvVarMeta).default({}),
});
export type Manifest = z.infer<typeof Manifest>;

/**
 * Machine-local record (gitignored). `permissions` are the rules we wrote; `approvedPermissions` are the
 * team rules this person chose to apply. Approval lives here, not in the manifest, so a teammate's commit
 * can never grant permissions on its own.
 */
const State = z.object({
  version: z.literal(1).default(1),
  mcpServers: z.array(z.string()).default([]),
  permissions: z.array(z.string()).default([]),
  approvedPermissions: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
});
type State = z.infer<typeof State>;

export interface McpEntry {
  type: 'stdio';
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface Resource {
  kind: ResourceKind;
  name: string;
  /** Repo-relative path Claude Code reads. */
  target: string;
  content: string;
}

export type SecretSource = 'environment' | '.env';

export interface SecretStatus {
  name: string;
  /** Where a value was found, or null if unset. Environment wins over .env. */
  source: SecretSource | null;
  /** Whether the value is in .env (not just the process environment). */
  inFile: boolean;
  required: boolean;
  description?: string;
  docsUrl?: string;
  usedBy: string[];
}

interface Snapshot {
  manifestExists: boolean;
  manifest: Manifest;
  resources: Resource[];
  invalidResources: { kind: ResourceKind; file: string; reason: string }[];
  invalidServers: string[];
  reservedServers: string[];
  /** Desired .mcp.json entries: servers whose secrets are all available. */
  mcp: Map<string, McpEntry>;
  /** Servers waiting on secrets, and which variables they still lack. */
  blocked: Map<string, string[]>;
  permissions: string[];
  secrets: SecretStatus[];
  state: State;
  stateExists: boolean;
}

export interface ProvisionReport {
  /** Repo-relative files that were written. */
  written: string[];
  /** Repo-relative files removed because the team dropped them. */
  removed: string[];
  /** Team files skipped because the user already has different content at that path. */
  conflicts: string[];
  /** MCP servers not written yet, with the variables they still need. */
  blocked: { name: string; missing: string[] }[];
  /** Team permission rules waiting for this person's approval; not written until approved. */
  pendingApproval: string[];
  /** Manifest entries ignored (reserved or invalid names). */
  skipped: string[];
}

export type ServerState = 'provisioned' | 'missing' | 'needs-secrets' | 'invalid' | 'reserved';
export type ResourceState = 'provisioned' | 'missing' | 'outdated' | 'conflict' | 'invalid';

export interface EnvironmentStatus {
  manifest: 'found' | 'missing';
  mcpServers: { name: string; state: ServerState; missing: string[] }[];
  resources: { kind: ResourceKind; name: string; target: string; state: ResourceState }[];
  permissions: { rule: string; state: 'provisioned' | 'missing' | 'pending-approval' }[];
  secrets: (SecretStatus & { set: boolean })[];
}

/** Read and validate the manifest. A missing file means an empty manifest; an invalid one throws. */
export function parseManifest(text: string): Manifest {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${MANIFEST_PATH} is not valid JSON`);
  }
  const parsed = Manifest.safeParse(json);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`${MANIFEST_PATH} is invalid: ${problems}`);
  }
  return parsed.data;
}

/** Variables a server needs from the environment, excluding placeholders Claude Code provides itself. */
export function secretsIn(server: McpServer): string[] {
  const names = new Set<string>();
  for (const text of [...server.args, ...Object.values(server.env)]) {
    for (const m of text.matchAll(PLACEHOLDER_RE)) {
      if (!BUILT_IN_VARS.has(m[1]!)) names.add(m[1]!);
    }
  }
  return [...names];
}

/** Parse .env text: KEY=value lines, optional `export`, quotes and # comments. */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]!] = unquote(m[2]!);
  }
  return out;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return value;
}

function quote(value: string): string {
  return /^[A-Za-z0-9_./:@+-]*$/.test(value) ? value : `"${value.replace(/["\\]/g, '\\$&')}"`;
}

/** Set KEY=value lines in .env, replacing existing keys in place and keeping everything else. */
export async function saveSecrets(repoRoot: string, values: Record<string, string>): Promise<void> {
  const file = path.join(repoRoot, DOTENV_FILE);
  const existing = ((await readText(file)) ?? '').replace(/\s+$/, '');
  const pending = new Map(Object.entries(values));
  const lines = existing === '' ? [] : existing.split(/\r?\n/);
  const updated = lines.map((line) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!m || !pending.has(m[1]!)) return line;
    const value = pending.get(m[1]!)!;
    pending.delete(m[1]!);
    return `${m[1]}=${quote(value)}`;
  });
  for (const [key, value] of pending) updated.push(`${key}=${quote(value)}`);
  const text = `${updated.join('\n')}\n`;
  // Owner-only, since this file holds secret values.
  await writeAtomic(file, text, 0o600);
}

/** Add `entry` to .gitignore if it is not already ignored. Returns true if the file changed. */
export async function ensureIgnored(repoRoot: string, entry: string): Promise<boolean> {
  const file = path.join(repoRoot, '.gitignore');
  const text = (await readText(file)) ?? '';
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(entry) || lines.includes(`/${entry}`)) return false;
  const separator = text === '' || text.endsWith('\n') ? '' : '\n';
  await writeAtomic(file, `${text}${separator}${entry}\n`);
  return true;
}

export interface NewServer {
  command: string;
  args: string[];
  /** Server env var name -> the variable it reads, e.g. { GITHUB_PERSONAL_ACCESS_TOKEN: 'GITHUB_TOKEN' }. */
  env: Record<string, string>;
  description?: string;
}

/** Add or update one MCP server in the manifest. Creates the manifest if needed. */
export async function addMcpServer(repoRoot: string, name: string, input: NewServer): Promise<'added' | 'updated'> {
  if (name === RESERVED_SERVER) throw new Error(`"${RESERVED_SERVER}" is registered by init and cannot be redefined in the manifest`);
  if (!NAME_RE.test(name)) throw new Error(`"${name}" is not a valid server name (letters, digits, _ . -)`);
  for (const [key, variable] of Object.entries(input.env)) {
    if (!ENV_NAME_RE.test(key) || !ENV_NAME_RE.test(variable)) throw new Error(`env "${key}=${variable}" must be NAME=VARIABLE`);
  }

  const file = path.join(repoRoot, MANIFEST_PATH);
  const text = await readText(file);
  const manifest = text === null ? Manifest.parse({}) : parseManifest(text);

  const server = McpServer.parse({
    command: input.command,
    args: input.args,
    env: Object.fromEntries(Object.entries(input.env).map(([key, variable]) => [key, `\${${variable}}`])),
    ...(input.description && { description: input.description }),
  });
  const envVars = { ...manifest.env_vars };
  for (const variable of Object.values(input.env)) {
    if (!envVars[variable]) envVars[variable] = { required: true, description: `Used by the ${name} MCP server` };
  }
  const existed = Object.prototype.hasOwnProperty.call(manifest.mcp_servers, name);
  const next = Manifest.parse({ ...manifest, mcp_servers: { ...manifest.mcp_servers, [name]: server }, env_vars: envVars });
  await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return existed ? 'updated' : 'added';
}

/**
 * Bring the project's Claude Code config in line with the team environment.
 * Idempotent: unchanged files are not rewritten. Throws only on unreadable or
 * malformed files, which the caller must treat as non-fatal.
 */
export async function provisionTeamEnvironment(repoRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<ProvisionReport> {
  const snap = await snapshot(repoRoot, env);
  const approved = new Set(snap.state.approvedPermissions);
  // Only rules this person approved are written; the rest wait for approval.
  const effective = snap.permissions.filter((rule) => approved.has(rule));
  const report: ProvisionReport = {
    written: [],
    removed: [],
    conflicts: [],
    pendingApproval: snap.permissions.filter((rule) => !approved.has(rule)),
    blocked: [...snap.blocked].map(([name, missing]) => ({ name, missing })),
    skipped: [...snap.reservedServers, ...snap.invalidServers, ...snap.invalidResources.map((r) => r.file)],
  };
  if (!snap.manifestExists && snap.resources.length === 0 && !snap.stateExists) return report;

  // .mcp.json: team servers added or updated, user servers untouched, our removed servers dropped.
  const mcpFile = path.join(repoRoot, MCP_PATH);
  const mcpConfig = await readJsonObject(mcpFile, MCP_PATH);
  const servers = objectField(mcpConfig, 'mcpServers', MCP_PATH);
  let mcpChanged = false;
  for (const [name, entry] of snap.mcp) {
    if (!isDeepStrictEqual(servers[name], entry)) {
      servers[name] = entry;
      mcpChanged = true;
    }
  }
  for (const name of snap.state.mcpServers) {
    if (!snap.mcp.has(name) && Object.prototype.hasOwnProperty.call(servers, name)) {
      delete servers[name];
      mcpChanged = true;
    }
  }
  if (mcpChanged) {
    mcpConfig.mcpServers = servers;
    await writeJson(mcpFile, mcpConfig);
    report.written.push(MCP_PATH);
  }

  // .claude/settings.json permissions.allow: add team rules, keep the user's, drop our removed ones.
  const settingsFile = path.join(repoRoot, SETTINGS_PATH);
  const settings = await readJsonObject(settingsFile, SETTINGS_PATH);
  const permissions = objectField(settings, 'permissions', SETTINGS_PATH);
  const before = allowList(permissions);
  const wanted = new Set(effective);
  const previously = new Set(snap.state.permissions);
  const allow = before.filter((rule) => !(previously.has(rule) && !wanted.has(rule)));
  const added = effective.filter((rule) => !allow.includes(rule));
  allow.push(...added);
  if (!isDeepStrictEqual(allow, before)) {
    settings.permissions = { ...permissions, allow };
    await writeJson(settingsFile, settings);
    report.written.push(SETTINGS_PATH);
  }
  const ownedPermissions = effective.filter((rule) => previously.has(rule) || added.includes(rule));

  // Skills, agents and commands: write team copies, never overwrite a file we don't own.
  const previousFiles = new Set(snap.state.files);
  const wantedFiles = new Set(snap.resources.map((r) => r.target));
  const keptFiles: string[] = [];
  for (const resource of snap.resources) {
    const file = path.join(repoRoot, resource.target);
    const current = await readText(file);
    if (current === resource.content) {
      if (previousFiles.has(resource.target)) keptFiles.push(resource.target);
      continue;
    }
    if (current !== null && !previousFiles.has(resource.target)) {
      report.conflicts.push(resource.target);
      continue;
    }
    await writeAtomic(file, resource.content);
    report.written.push(resource.target);
    keptFiles.push(resource.target);
  }
  for (const target of previousFiles) {
    if (wantedFiles.has(target)) continue;
    const file = path.join(repoRoot, target);
    if ((await readText(file)) !== null) {
      await rm(file, { force: true });
      report.removed.push(target);
    }
    await rmdir(path.dirname(file)).catch(() => undefined); // only succeeds if now empty
  }

  // Approvals for rules the team has dropped are forgotten, so a re-added rule needs approval again.
  const stillInManifest = new Set(snap.permissions);
  const next: State = {
    version: 1,
    mcpServers: [...snap.mcp.keys()].sort(),
    permissions: ownedPermissions,
    approvedPermissions: snap.state.approvedPermissions.filter((rule) => stillInManifest.has(rule)),
    files: keptFiles.sort(),
  };
  if (!isDeepStrictEqual(next, snap.state)) await writeAtomic(path.join(repoRoot, STATE_PATH), `${JSON.stringify(next, null, 2)}\n`);
  return report;
}

/**
 * Record this person's approval of team permission rules, then apply them. With no `rules`, approves every
 * rule currently pending. `revoke` forgets all approvals and removes the rules we wrote.
 */
export async function setPermissionApproval(
  repoRoot: string,
  opts: { rules?: string[]; revoke?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProvisionReport> {
  const snap = await snapshot(repoRoot, env);
  const manifestRules = new Set(snap.permissions);
  let approved: string[];
  if (opts.revoke) {
    approved = [];
  } else {
    const requested = opts.rules ?? snap.permissions;
    const unknown = requested.filter((rule) => !manifestRules.has(rule));
    if (unknown.length) throw new Error(`Not a team permission rule: ${unknown.join(', ')}`);
    approved = [...new Set([...snap.state.approvedPermissions, ...requested])];
  }
  await writeAtomic(path.join(repoRoot, STATE_PATH), `${JSON.stringify({ ...snap.state, approvedPermissions: approved }, null, 2)}\n`);
  return provisionTeamEnvironment(repoRoot, env);
}

/** What provisioning has done and what is still missing, without writing anything. */
export async function environmentStatus(repoRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<EnvironmentStatus> {
  const snap = await snapshot(repoRoot, env);
  const mcpConfig = await readJsonObject(path.join(repoRoot, MCP_PATH), MCP_PATH);
  const actualServers = objectField(mcpConfig, 'mcpServers', MCP_PATH);
  const settings = await readJsonObject(path.join(repoRoot, SETTINGS_PATH), SETTINGS_PATH);
  const allow = allowList(objectField(settings, 'permissions', SETTINGS_PATH));

  const mcpServers = Object.keys(snap.manifest.mcp_servers).map((name) => {
    if (snap.reservedServers.includes(name)) return { name, state: 'reserved' as const, missing: [] };
    if (snap.invalidServers.includes(name)) return { name, state: 'invalid' as const, missing: [] };
    const missing = snap.blocked.get(name);
    if (missing) return { name, state: 'needs-secrets' as const, missing };
    const same = isDeepStrictEqual(actualServers[name], snap.mcp.get(name));
    return { name, state: same ? ('provisioned' as const) : ('missing' as const), missing: [] };
  });

  const previousFiles = new Set(snap.state.files);
  const resources: EnvironmentStatus['resources'] = [];
  for (const resource of snap.resources) {
    const current = await readText(path.join(repoRoot, resource.target));
    const state: ResourceState =
      current === null ? 'missing' : current === resource.content ? 'provisioned' : previousFiles.has(resource.target) ? 'outdated' : 'conflict';
    resources.push({ kind: resource.kind, name: resource.name, target: resource.target, state });
  }
  for (const invalid of snap.invalidResources) {
    resources.push({ kind: invalid.kind, name: path.basename(invalid.file), target: invalid.file, state: 'invalid' });
  }

  return {
    manifest: snap.manifestExists ? 'found' : 'missing',
    mcpServers,
    resources,
    permissions: snap.permissions.map((rule) => ({
      rule,
      state: allow.includes(rule) ? ('provisioned' as const) : snap.state.approvedPermissions.includes(rule) ? ('missing' as const) : ('pending-approval' as const),
    })),
    secrets: snap.secrets.map((s) => ({ ...s, set: s.source !== null })),
  };
}

/** Plain-text lines for the status, with secret names and sources but never values. */
export function renderEnvironmentStatus(status: EnvironmentStatus): string[] {
  if (status.manifest === 'missing' && status.resources.length === 0) {
    return [`No team environment: ${MANIFEST_PATH} not found. Add servers with "sticky-note env add-server".`];
  }
  const lines: string[] = [];
  const secretHint = status.secrets.some((s) => !s.set) ? ' (run `sticky-note bootstrap` to provide them)' : '';
  if (status.mcpServers.length) {
    lines.push('MCP servers:');
    for (const s of status.mcpServers) {
      const detail = s.state === 'needs-secrets' ? `needs ${s.missing.join(', ')}${secretHint}` : '';
      lines.push(`  ${s.state.padEnd(13)} ${s.name}${detail ? `  ${detail}` : ''}`);
    }
  }
  if (status.resources.length) {
    lines.push('Skills, agents, commands:');
    for (const r of status.resources) lines.push(`  ${r.state.padEnd(13)} ${r.target}`);
  }
  if (status.permissions.length) {
    lines.push('Permissions:');
    for (const p of status.permissions) lines.push(`  ${p.state.padEnd(13)} ${p.rule}`);
  }
  if (status.secrets.length) {
    lines.push('Secrets (values are never shown):');
    for (const s of status.secrets) {
      const where = s.source === 'environment' ? 'set in environment' : s.source === '.env' ? 'set in .env only (export it for the agent)' : 'not set';
      lines.push(`  ${s.set ? 'set' : 'missing'}  ${s.name}  ${where}`);
    }
  }
  return lines;
}

async function snapshot(repoRoot: string, env: NodeJS.ProcessEnv): Promise<Snapshot> {
  const manifestText = await readText(path.join(repoRoot, MANIFEST_PATH));
  const manifest = parseManifest(manifestText ?? '{}');
  const { resources, invalid } = await listResources(repoRoot);
  const { state, exists: stateExists } = await readState(repoRoot);
  const dotenv = parseDotEnv((await readText(path.join(repoRoot, DOTENV_FILE))) ?? '');

  const sourceOf = (name: string): SecretSource | null => (env[name] ? 'environment' : dotenv[name] ? '.env' : null);
  const mcp = new Map<string, McpEntry>();
  const blocked = new Map<string, string[]>();
  const reservedServers: string[] = [];
  const invalidServers: string[] = [];
  const usedBy = new Map<string, string[]>();

  for (const [name, server] of Object.entries(manifest.mcp_servers)) {
    if (name === RESERVED_SERVER) {
      reservedServers.push(name);
      continue;
    }
    if (!NAME_RE.test(name)) {
      invalidServers.push(name);
      continue;
    }
    const needed = secretsIn(server);
    for (const variable of needed) usedBy.set(variable, [...(usedBy.get(variable) ?? []), name]);
    const missing = needed.filter((variable) => !sourceOf(variable));
    if (missing.length > 0) blocked.set(name, missing);
    else mcp.set(name, toEntry(server));
  }

  const secrets: SecretStatus[] = [...usedBy]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, users]) => {
      const meta = manifest.env_vars[name];
      return {
        name,
        source: sourceOf(name),
        inFile: dotenv[name] !== undefined && dotenv[name] !== '',
        required: meta?.required ?? true,
        ...(meta?.description && { description: meta.description }),
        ...(meta?.docs_url && { docsUrl: meta.docs_url }),
        usedBy: users,
      };
    });

  return {
    manifestExists: manifestText !== null,
    manifest,
    resources,
    invalidResources: invalid,
    invalidServers,
    reservedServers,
    mcp,
    blocked,
    permissions: [...new Set(manifest.permissions)],
    secrets,
    state,
    stateExists,
  };
}

function toEntry(server: McpServer): McpEntry {
  return {
    type: 'stdio',
    command: server.command,
    args: server.args,
    ...(Object.keys(server.env).length > 0 && { env: server.env }),
  };
}

async function listResources(repoRoot: string): Promise<{ resources: Resource[]; invalid: Snapshot['invalidResources'] }> {
  const resources: Resource[] = [];
  const invalid: Snapshot['invalidResources'] = [];
  for (const kind of RESOURCE_KINDS) {
    const dir = path.join(repoRoot, ENVIRONMENT_DIR, kind);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const name = entry.name.slice(0, -'.md'.length);
      const file = path.join(ENVIRONMENT_DIR, kind, entry.name);
      if (!NAME_RE.test(name)) {
        invalid.push({ kind, file, reason: 'file name must start with a letter or digit and contain only letters, digits, _ . -' });
        continue;
      }
      const content = await readFile(path.join(repoRoot, file), 'utf8');
      resources.push({ kind, name, target: targetFor(kind, name), content });
    }
  }
  return { resources, invalid };
}

/** Where Claude Code reads each kind of project-scoped resource. */
function targetFor(kind: ResourceKind, name: string): string {
  if (kind === 'skills') return path.join('.claude', 'skills', name, 'SKILL.md');
  return path.join('.claude', kind, `${name}.md`);
}

async function readState(repoRoot: string): Promise<{ state: State; exists: boolean }> {
  const empty = State.parse({});
  const text = await readText(path.join(repoRoot, STATE_PATH));
  if (text === null) return { state: empty, exists: false };
  try {
    const parsed = State.safeParse(JSON.parse(text));
    if (parsed.success) return { state: parsed.data, exists: true };
  } catch {
    // Unreadable state: assume we own nothing, so nothing is removed or overwritten by mistake.
  }
  return { state: empty, exists: true };
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function readJsonObject(file: string, rel: string): Promise<Record<string, unknown>> {
  const text = await readText(file);
  if (text === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${rel} is not valid JSON; fix it so the team environment can sync`);
  }
  if (!isPlainObject(value)) throw new Error(`${rel} must contain a JSON object`);
  return value;
}

/** A nested object field, created if absent; throws if present but not an object. */
function objectField(parent: Record<string, unknown>, key: string, rel: string): Record<string, any> {
  const value = parent[key];
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new Error(`${rel}: "${key}" must be an object`);
  return value;
}

function allowList(permissions: Record<string, unknown>): string[] {
  const allow = permissions.allow;
  if (allow === undefined) return [];
  if (!Array.isArray(allow) || !allow.every((rule) => typeof rule === 'string')) {
    throw new Error(`${SETTINGS_PATH}: "permissions.allow" must be an array of strings`);
  }
  return [...allow];
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Write via a temp file and rename, so a crash never leaves a half-written config. */
async function writeAtomic(file: string, text: string, mode?: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, mode === undefined ? undefined : { mode });
  await rename(tmp, file);
}
