import readline from 'node:readline';
import { Writable } from 'node:stream';
import {
  DOTENV_FILE,
  ensureIgnored,
  environmentStatus,
  MANIFEST_PATH,
  provisionTeamEnvironment,
  renderEnvironmentStatus,
  saveSecrets,
} from '../../core/environment.js';
import { defineCommand } from '../command.js';

/** Read one line without echoing it. Only used on a terminal. */
function askHidden(input: NodeJS.ReadableStream, question: string): Promise<string> {
  return new Promise((resolve) => {
    let muted = false;
    const output = new Writable({
      write(chunk, _encoding, done) {
        if (!muted) process.stdout.write(chunk);
        done();
      },
    });
    const rl = readline.createInterface({ input, output, terminal: true });
    process.stdout.write(question);
    muted = true;
    rl.question('', (answer) => {
      muted = false;
      process.stdout.write('\n');
      rl.close();
      resolve(answer.trim());
    });
  });
}

export const bootstrapCommand = defineCommand({
  name: 'bootstrap',
  summary: 'Provide the secrets team MCP servers need, then provision them',
  description:
    `Finds each \${VAR} the team's MCP servers reference (${MANIFEST_PATH}). A value comes from the process environment, ` +
    `then from ${DOTENV_FILE}. Values that are still missing are prompted for on a terminal and saved to ${DOTENV_FILE}, ` +
    'which is gitignored. Values are never printed. Servers whose secrets are now available are written to .mcp.json.',

  async run({ out, services, stdin }) {
    const repoRoot = await services.repoRoot();
    const before = await environmentStatus(repoRoot);
    if (before.manifest === 'missing') {
      out.print(`No team environment here: ${MANIFEST_PATH} not found.`);
      return;
    }

    const interactive = (stdin as NodeJS.ReadStream).isTTY === true;
    const toSave: Record<string, string> = {};
    for (const secret of before.secrets) {
      if (secret.source === 'environment' && !secret.inFile) {
        toSave[secret.name] = process.env[secret.name]!;
      } else if (secret.source === null && interactive) {
        const hint = [secret.description, secret.docsUrl && `get one at ${secret.docsUrl}`].filter(Boolean).join('; ');
        const value = await askHidden(stdin, `${secret.name}${hint ? ` (${hint})` : ''}: `);
        if (value) toSave[secret.name] = value;
      }
    }

    const saved = Object.keys(toSave);
    if (saved.length > 0) {
      await saveSecrets(repoRoot, toSave);
      await ensureIgnored(repoRoot, DOTENV_FILE);
    }
    const report = await provisionTeamEnvironment(repoRoot);
    const after = await environmentStatus(repoRoot);
    const stillMissing = after.secrets.filter((s) => !s.set).map((s) => s.name);

    out.json({ ok: true, saved, missing: stillMissing, provisioned: report, status: after });
    for (const line of renderEnvironmentStatus(after)) out.print(line);
    if (saved.length > 0) out.success(`Saved ${saved.join(', ')} to ${DOTENV_FILE} (gitignored)`);
    if (stillMissing.length > 0 && !interactive) {
      out.print(`Not a terminal, so nothing was prompted for. Export ${stillMissing.join(', ')} and re-run, or run this in a terminal.`);
    }
    if (after.secrets.some((s) => s.source === '.env')) {
      out.print(out.style(`Claude Code does not load ${DOTENV_FILE} itself. Export the values before starting the agent, e.g. set -a; . ./${DOTENV_FILE}; set +a`, 'dim'));
    }
  },
});
