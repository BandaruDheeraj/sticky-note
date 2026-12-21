import { addMcpServer, environmentStatus, MANIFEST_PATH, renderEnvironmentStatus, setPermissionApproval } from '../../core/environment.js';
import { defineCommand } from '../command.js';
import { UsageError } from '../errors.js';

export const envStatusCommand = defineCommand({
  name: 'env status',
  summary: 'Show what the team environment provisioned here and what is missing',
  description:
    `Compares ${MANIFEST_PATH} with .mcp.json, .claude/ and .claude/settings.json. ` +
    'Secret values are never printed, only their names and where they were found.',

  async run({ out, services }) {
    const status = await environmentStatus(await services.repoRoot());
    out.json({ ok: true, ...status });
    for (const line of renderEnvironmentStatus(status)) out.print(line);
  },
});

export const envAddServerCommand = defineCommand({
  name: 'env add-server',
  summary: 'Add an MCP server to the team manifest',
  description:
    `Writes the server into ${MANIFEST_PATH}, which you then commit. Each --env KEY=VAR passes \${VAR} to the server, ` +
    'making VAR a secret that `sticky-note bootstrap` provides. Teammates get the server on their next session.',
  args: [{ name: 'name', description: 'Server name, e.g. github', required: true }],
  options: {
    command: { type: 'string', valueName: '<cmd>', description: 'Executable to run (default: npx)' },
    arg: { type: 'string', valueName: '<arg>', multiple: true, description: 'Argument, repeatable (write --arg=-y for values that start with -)' },
    env: { type: 'string', valueName: 'KEY=VAR', multiple: true, description: 'Pass the variable VAR to the server as KEY, repeatable' },
    description: { type: 'string', valueName: '<text>', description: 'What the server is for' },
  },
  examples: [
    'sticky-note env add-server context7 --arg=-y --arg=@upstash/context7-mcp@latest',
    'sticky-note env add-server github --arg=-y --arg=@modelcontextprotocol/server-github --env GITHUB_PERSONAL_ACCESS_TOKEN=GITHUB_TOKEN',
  ],

  async run({ out, services }, { args, options }) {
    const env: Record<string, string> = {};
    for (const pair of options.env ?? []) {
      const eq = pair.indexOf('=');
      if (eq <= 0 || eq === pair.length - 1) throw new UsageError(`--env expects KEY=VAR, got "${pair}"`);
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }

    const repoRoot = await services.repoRoot();
    let result: 'added' | 'updated';
    try {
      result = await addMcpServer(repoRoot, args.name!, {
        command: options.command ?? 'npx',
        args: options.arg ?? [],
        env,
        ...(options.description && { description: options.description }),
      });
    } catch (err) {
      throw new UsageError((err as Error).message);
    }

    out.json({ ok: true, name: args.name, result, manifest: MANIFEST_PATH });
    out.success(`${result === 'added' ? 'Added' : 'Updated'} MCP server ${out.style(args.name!, 'cyan')} in ${MANIFEST_PATH}`);
    out.print(out.style('Commit the manifest. If the server needs secrets, run "sticky-note bootstrap".', 'dim'));
  },
});

export const envApprovePermissionsCommand = defineCommand({
  name: 'env approve-permissions',
  summary: 'Approve the team permission rules that apply to you',
  description:
    `Team permission rules in ${MANIFEST_PATH} are not applied until you approve them. Approval is stored only on this ` +
    'machine, so a teammate\'s commit cannot grant permissions on its own. A new or changed rule waits for approval again. ' +
    'With no rules named, approves every pending rule; --yes is required for that, so you see the list first.',
  args: [{ name: 'rules', description: 'Specific rules to approve (default: all pending)', variadic: true }],
  options: {
    yes: { type: 'boolean', description: 'Approve all pending rules without naming them' },
    revoke: { type: 'boolean', description: 'Forget every approval and remove the rules sticky-note wrote' },
  },
  examples: ['sticky-note env approve-permissions', 'sticky-note env approve-permissions --yes', 'sticky-note env approve-permissions --revoke'],

  async run({ out, services, cwd }, { rest, options }) {
    const repoRoot = await services.repoRoot();
    if (options.revoke) {
      const report = await setPermissionApproval(repoRoot, { revoke: true });
      out.json({ ok: true, revoked: true, report });
      return out.print('Approvals cleared; team permission rules removed from this machine.');
    }

    const status = await environmentStatus(repoRoot);
    const pending = status.permissions.filter((p) => p.state === 'pending-approval').map((p) => p.rule);
    if (rest.length === 0 && pending.length === 0) {
      out.json({ ok: true, pending: [] });
      return out.print('No team permission rules are waiting for approval.');
    }
    if (rest.length === 0 && !options.yes) {
      out.json({ ok: false, pending });
      out.print('Team permission rules waiting for your approval:');
      for (const rule of pending) out.print(`  ${rule}`);
      throw new UsageError('Nothing approved yet', 'Re-run with --yes to approve all of them, or name the rules you want.');
    }

    const report = await setPermissionApproval(repoRoot, { rules: rest.length ? rest : pending });
    out.json({ ok: true, approved: rest.length ? rest : pending, report });
    out.success(`Approved ${rest.length ? rest.length : pending.length} rule(s). They apply now.`);
  },
});
