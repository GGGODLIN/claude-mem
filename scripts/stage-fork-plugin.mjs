import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../plugin', import.meta.url));
const destinationArg = process.argv[2];
if (!destinationArg) throw new Error('Usage: node scripts/stage-fork-plugin.mjs <new directory>');
const destination = resolve(destinationArg);
if (existsSync(destination)) throw new Error('The plugin staging directory must be new');
const destinationRelativeToSource = relative(source, destination);
if (!destinationRelativeToSource.startsWith(`..${sep}`)) throw new Error('Stage the fork outside the source plugin');

const temporary = mkdtempSync(join(dirname(destination), `.${basename(destination)}-`));
try {
  cpSync(source, temporary, {
    recursive: true,
    preserveTimestamps: true,
    filter(path) {
      const [directory, skill, file] = relative(source, path).split(sep);
      // Newer bundles and work-view routes use companion scripts from skill
      // directories even when the skill is hidden from Claude Code.
      return directory !== 'node_modules' && !(directory === 'skills' && skill !== 'mem-search' && file === 'SKILL.md');
    },
  });
  const claudeHooks = join(temporary, 'hooks', 'hooks.json');
  const manifest = JSON.parse(readFileSync(claudeHooks, 'utf8'));
  delete manifest.hooks.PreToolUse;
  writeFileSync(claudeHooks, JSON.stringify(manifest, null, 2) + '\n');
  renameSync(temporary, destination);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
