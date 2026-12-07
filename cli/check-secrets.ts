// pnpm check:secrets — run before every push. Fails when a .env file is tracked or when any private key
// from .env appears in a tracked file or anywhere in the git history. Key values are never printed.
// It also lists 64-hex strings outside evidence/, deployments/ and the Markdown docs, for a human to review:
// transaction hashes and digests are expected there, keys are not.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const HEX64 = /(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const HASH_HOMES = [/^evidence\//, /^deployments\//, /\.md$/, /^foundry\.lock$/, /^pnpm-lock\.yaml$/];

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

function trackedFiles(): string[] {
  return git('ls-files', '-z')
    .split('\0')
    .filter((f) => f && existsSync(f) && !f.startsWith('lib/'));
}

function envKeys(): string[] {
  if (!existsSync('.env')) return [];
  return readFileSync('.env', 'utf8')
    .split('\n')
    .map((line) => /^[A-Z0-9_]*PRIVATE_KEY\s*=\s*(?:0x)?([0-9a-fA-F]{64})\s*$/.exec(line)?.[1]?.toLowerCase())
    .filter((k): k is string => Boolean(k));
}

function main(): number {
  let failures = 0;
  const files = trackedFiles();

  const envFiles = git('ls-files')
    .split('\n')
    .filter((f) => /(^|\/)\.env(\..+)?$/.test(f) && !f.endsWith('.env.example'));
  if (envFiles.length > 0) {
    console.log(`FAIL  tracked env files: ${envFiles.join(', ')}`);
    failures++;
  } else console.log('ok    no .env file is tracked');

  const keys = envKeys();
  if (keys.length === 0) console.log('skip  no .env with *_PRIVATE_KEY entries to compare against');
  else {
    const tree = files.map((f) => readFileSync(f, 'utf8').toLowerCase()).join('\n');
    let history = '';
    try {
      history = git('log', '--all', '-p', '--no-color').toLowerCase();
    } catch {
      // no commits yet
    }
    keys.forEach((key, i) => {
      const where = [tree.includes(key) ? 'working tree' : '', history.includes(key) ? 'git history' : ''].filter(
        Boolean,
      );
      if (where.length > 0) {
        console.log(`FAIL  private key #${i + 1} from .env found in the ${where.join(' and ')}`);
        failures++;
      }
    });
    if (failures === 0)
      console.log(`ok    none of the ${keys.length} private keys in .env appears in the tree or history`);
  }

  const review: string[] = [];
  for (const f of files) {
    if (HASH_HOMES.some((re) => re.test(f))) continue;
    readFileSync(f, 'utf8')
      .split('\n')
      .forEach((line, n) => {
        if (line.match(HEX64)) review.push(`${f}:${n + 1}`);
      });
  }
  console.log(
    review.length === 0
      ? 'ok    no 64-hex strings in code'
      : `note  64-hex strings in code (test vectors, digests, hashes); review:\n      ${review.join('\n      ')}`,
  );
  console.log(failures === 0 ? 'PASS' : 'FAIL');
  return failures === 0 ? 0 : 1;
}

process.exitCode = main();
