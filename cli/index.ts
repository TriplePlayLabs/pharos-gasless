// pnpm gasless <command> — QuotaGuardSponsor CLI for Pharos Atlantic (chain 688689). TriplePlay Labs.
import { fundCommand, keysCommand, statusCommand } from './commands/accounts.ts';
import { deployCommand } from './commands/deploy.ts';
import { deployV2Command, v2VaultCommand } from './commands/deployV2.ts';
import { preflightCommand, reportCommand, sendCommand } from './commands/tx.ts';
import { vaultCommand } from './commands/vault.ts';
import { verifyCommand } from './commands/verify.ts';
import { verifyV2Command } from './commands/verifyV2.ts';
import { warmupCommand } from './commands/warmup.ts';
import { watchCommand } from './commands/watch.ts';
import { errorText } from './lib/config.ts';
import { requestsSent } from './lib/rpc.ts';
import { flag, parseArgs } from './lib/store.ts';

const HELP = `pnpm gasless <command>

  keys                       create missing role keys in .env (never printed)
  status                     activation, nonce and balance per role; vault and quotas
  fund --to A,B,C --amount X [--yes]
                             top up roles from FUNDER to at least X PHRS
  deploy [--force]           deploy GaslessCounter x2 + QuotaGuardSponsor and configure quotas
  deploy-v2 [--force]        deploy QuotaGuardSponsorV2 + SessionForwarder + SessionCounter next to v1
  v2-vault [--fund X --yes] [--pool-cap X]
                             fund the v2 vault and set its pool cap (kept within the headroom on chain)
  vault [--fund X --yes] [--max-gas-price-gwei N] [--withdraw] [--claim]
                             manage the sponsor's SponsorRegistry vault; shows the water level
  preflight --as A --payer quota|faucet|targeted|0x… [--target counter|other|0x…]
            [--call ping:1|pong:1|0x…] [--value WEI] [--gas N] [--max-fee-gwei N] [--voucher own|A|B|C|none]
                             every check before signing a 0x53 transaction
  send <same flags> [--force] preflight, sign, broadcast, then attribute the fee
  report <txHash> …          who paid: receipt, sender balance and vault settlement
  warmup                     FaucetSponsor warmup: activation, valid, rejected, app revert
  verify                     boundary verification on QuotaGuardSponsor (writes evidence/)
  verify-v2 [--dry-run] [--yes]
                             end-to-end verification on QuotaGuardSponsorV2 + SessionForwarder + SessionCounter
                             (writes evidence/verify-v2.json; --dry-run simulates via eth_call only)
  watch [--interval 60] [--warn-below PHRS] [--webhook https://…] [--accounts 0x…,0x…]
        [--top-up PHRS --max-total PHRS [--max-daily PHRS] (--yes | --dry-run)] [--once]
                             poll the vault, water level and quotas (one Multicall3 call per round);
                             warn below the threshold (default 10 % of W); --once exits 2 (warn) or 3 (critical)
`;

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case 'keys':
      return keysCommand();
    case 'status':
      return statusCommand();
    case 'fund':
      return fundCommand(
        (flag(args, 'to') ?? '').split(',').filter(Boolean),
        flag(args, 'amount') ?? '0.003',
        args.flags.yes === true,
      );
    case 'deploy':
      return deployCommand(args.flags.force === true);
    case 'deploy-v2':
      return deployV2Command(args.flags.force === true);
    case 'v2-vault':
      return v2VaultCommand({
        fund: flag(args, 'fund'),
        poolCap: flag(args, 'pool-cap'),
        yes: args.flags.yes === true,
      });
    case 'vault':
      return vaultCommand({
        fund: flag(args, 'fund'),
        maxGasPriceGwei: flag(args, 'max-gas-price-gwei'),
        withdraw: args.flags.withdraw === true,
        claim: args.flags.claim === true,
        yes: args.flags.yes === true,
      });
    case 'preflight':
      return preflightCommand(args);
    case 'send':
      return sendCommand(args);
    case 'report':
      return reportCommand(args.positional);
    case 'warmup':
      return warmupCommand();
    case 'verify':
      return verifyCommand();
    case 'verify-v2':
      return verifyV2Command({ dryRun: args.flags['dry-run'] === true, yes: args.flags.yes === true });
    case 'watch':
      return watchCommand(args);
    default:
      console.log(HELP);
  }
}

main()
  .then(() => {
    if (process.env.GASLESS_DEBUG) console.error(`RPC requests: ${requestsSent()}`);
  })
  .catch((err: unknown) => {
    console.error(`error: ${errorText(err)}`);
    process.exitCode = 1;
  });
