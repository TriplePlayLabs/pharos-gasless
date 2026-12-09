// pnpm check:secrets — run before every push (the pre-push hook in .githooks/ does). It fails closed:
//   1. no .env file may be tracked;
//   2. without a .env to compare against it fails, unless --no-env is passed (for CI);
//   3. no private key from .env may appear in the tree or anywhere in the git history;
//   4. no line in the tree or history may assign a hex value to a *PRIVATE_KEY name;
//   5. every 64-hex value in the tree and history must be known: recorded under evidence/ or deployments/
//      (transaction hashes our tools wrote) or listed in .secrets-allowlist after a human checked it.
// It never prints a value: findings name the commit, file and line, and a short fingerprint.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const HEX64 = /(?<![0-9a-fA-F])(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])/g;
const KEY_ASSIGNMENT = /PRIVATE_KEY["']?\s*[:=]\s*["']?(?:0x)?[0-9a-fA-F]{32,}/;
const ENV_KEY_LINE = /^\s*(?:export\s+)?[A-Z0-9_]*PRIVATE_KEY\s*=\s*(["']?)(?:0x)?([0-9a-fA-F]{64})\1\s*(?:#.*)?$/;
const ENV_KEY_NAME = /^\s*(?:export\s+)?[A-Z0-9_]*PRIVATE_KEY\s*=\s*\S/;
const RECORD_HOMES = [/^evidence\//, /^deployments\//];
const ALLOWLIST = '.secrets-allowlist';

interface Finding {
  readonly where: string;
  readonly fingerprint: string;
}

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const fingerprint = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 8);

function trackedFiles(): string[] {
  return git('ls-files', '-z')
    .split('\0')
    .filter((f) => f && existsSync(f) && !f.startsWith('lib/'));
}

/** The keys in .env. Accepts `export`, quotes and trailing comments; counts lines it cannot parse. */
export function envKeys(text: string): { keys: string[]; unparsed: number } {
  const keys: string[] = [];
  let unparsed = 0;
  for (const line of text.split('\n')) {
    const m = ENV_KEY_LINE.exec(line);
    if (m?.[2]) keys.push(m[2].toLowerCase());
    else if (ENV_KEY_NAME.test(line)) unparsed++;
  }
  return { keys, unparsed };
}

/** The full patch history, or '' for a repository with no commits yet. Any other git error is fatal. */
function history(): string {
  try {
    return git('log', '--all', '-p', '--no-color', '--no-ext-diff', '--format=commit %H');
  } catch (err) {
    const text = err instanceof Error ? `${err.message} ${String((err as { stderr?: unknown }).stderr ?? '')}` : '';
    if (/does not have any commits yet|bad default revision/.test(text)) return '';
    throw err;
  }
}

interface ScannedLine {
  readonly where: string;
  readonly file: string;
  readonly text: string;
}

/** Added lines of the history, each with its commit and file. */
export function historyLines(patch: string): ScannedLine[] {
  const out: ScannedLine[] = [];
  let commit = '';
  let file = '';
  for (const line of patch.split('\n')) {
    if (line.startsWith('commit ')) commit = line.slice(7, 19);
    else if (line.startsWith('+++ ')) file = line.replace(/^\+\+\+ (b\/)?/, '');
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      out.push({ where: `${commit} ${file}`, file, text: line.slice(1) });
    }
  }
  return out;
}

function treeLines(files: readonly string[]): ScannedLine[] {
  return files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .map((text, i) => ({ where: `${file}:${i + 1}`, file, text })),
  );
}

export function allowlist(text: string): Set<string> {
  return new Set(
    text
      .split('\n')
      .map((l) => l.replace(/#.*/, '').trim().toLowerCase().replace(/^0x/, ''))
      .filter((l) => /^[0-9a-f]{64}$/.test(l)),
  );
}

/** Scans lines for key assignments and unknown 64-hex values. */
export function scan(
  lines: readonly ScannedLine[],
  known: ReadonlySet<string>,
): { assignments: Finding[]; unknown: Finding[] } {
  const assignments: Finding[] = [];
  const unknown = new Map<string, Finding>();
  for (const l of lines) {
    if (KEY_ASSIGNMENT.test(l.text)) assignments.push({ where: l.where, fingerprint: fingerprint(l.text) });
    if (RECORD_HOMES.some((re) => re.test(l.file))) continue;
    for (const m of l.text.matchAll(HEX64)) {
      const value = (m[1] ?? '').toLowerCase();
      if (!known.has(value) && !unknown.has(value))
        unknown.set(value, { where: l.where, fingerprint: fingerprint(value) });
    }
  }
  return { assignments, unknown: [...unknown.values()] };
}

function recordedValues(lines: readonly ScannedLine[]): Set<string> {
  const values = new Set<string>();
  for (const l of lines) {
    if (!RECORD_HOMES.some((re) => re.test(l.file))) continue;
    for (const m of l.text.matchAll(HEX64)) values.add((m[1] ?? '').toLowerCase());
  }
  return values;
}

function main(argv: readonly string[]): number {
  const noEnv = argv.includes('--no-env');
  let failures = 0;
  const fail = (msg: string): void => {
    console.log(`FAIL  ${msg}`);
    failures++;
  };

  const envFiles = git('ls-files')
    .split('\n')
    .filter((f) => /(^|\/)\.env(\..+)?$/.test(f) && !f.endsWith('.env.example'));
  if (envFiles.length > 0) fail(`tracked env files: ${envFiles.join(', ')}`);
  else console.log('ok    no .env file is tracked');

  const files = trackedFiles();
  const tree = treeLines(files);
  const past = historyLines(history());
  const all = [...tree, ...past];

  if (!existsSync('.env')) {
    if (noEnv) console.log('skip  no .env (--no-env): only the history and pattern checks run');
    else fail('no .env to compare against; pass --no-env to run without one (CI)');
  } else {
    const { keys, unparsed } = envKeys(readFileSync('.env', 'utf8'));
    if (unparsed > 0) fail(`${unparsed} *PRIVATE_KEY line(s) in .env could not be parsed as a 32-byte hex key`);
    const haystack = all.map((l) => l.text.toLowerCase()).join('\n');
    const found = keys.filter((k) => haystack.includes(k)).length;
    if (found > 0) fail(`${found} private key(s) from .env found in the tree or the git history`);
    else console.log(`ok    none of the ${keys.length} private keys in .env appears in the tree or history`);
  }

  const known = new Set([
    ...recordedValues(all),
    ...(existsSync(ALLOWLIST) ? allowlist(readFileSync(ALLOWLIST, 'utf8')) : []),
  ]);
  const { assignments, unknown } = scan(all, known);
  for (const a of assignments) fail(`a *PRIVATE_KEY assignment with a hex value at ${a.where} (#${a.fingerprint})`);
  if (assignments.length === 0) console.log('ok    no *PRIVATE_KEY assignment with a value in the tree or history');
  for (const u of unknown) {
    fail(`unknown 64-hex value at ${u.where} (#${u.fingerprint}); check it, then add it to ${ALLOWLIST}`);
  }
  if (unknown.length === 0) {
    console.log(`ok    every 64-hex value is a recorded hash or in ${ALLOWLIST} (${known.size} known)`);
  }

  console.log(failures === 0 ? 'PASS' : 'FAIL');
  return failures === 0 ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.log(`FAIL  ${err instanceof Error ? err.message.split('\n')[0] : 'error'}`);
    process.exitCode = 1;
  }
}
