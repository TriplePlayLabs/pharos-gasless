# QuotaGuardSponsor: per-account gas quotas for Pharos sponsored transactions

**Track 1, Custom willPay Policy Contract** of the _Build Gasless on Pharos_ challenge. Built by **TriplePlay Labs**. MIT licence.

QuotaGuardSponsor is a payer contract for Pharos native sponsored transactions (EIP-2718 type `0x53`). The node asks it `willPay(ctx)` before it charges the payer's SponsorRegistry vault. The contract answers yes only for requests the owner has allowed:

- a call to an allowlisted contract and function;
- within a gas cap and a fee cap;
- with no attached value (unless the owner allows it);
- from an account with its own reserved quota: a transaction count, a wei budget and a cooldown;
- with an optional single-use EIP-712 voucher in `payerData`.

Every refusal reverts with `Denied(reason)`, so the reason can be read back from the chain. Every acceptance emits `Sponsored`.

The repository also has a TypeScript CLI (viem) that does the rest:

- checks whether an account is activated;
- runs a preflight that names each reason a request would fail;
- builds, signs and sends `0x53` transactions;
- reports who paid for any transaction, from balances and vault settlement;
- runs the whole boundary verification against the live contract and writes the evidence to `evidence/`.

## Why it is useful

A dApp that pays its users' gas needs three guarantees:

1. One user cannot spend another user's allowance.
2. Nobody can turn the sponsor into a general gas card for arbitrary contracts.
3. The operator knows the worst case before the vault is drained.

QuotaGuardSponsor makes each guarantee a check on chain:

- Quotas are per sender. The node always calls `willPay` with the sender as `msg.sender`, so the contract can bind identity to the caller.
- Calls are allowlisted by target and selector.
- Every budget is reserved up front: the sum of all budgets can never exceed `poolCapWei`. The operator funds the vault for the pool cap and knows no account can take more than its own reservation.

The CLI's preflight and fee report answer the two questions developers hit first: "why was my sponsored transaction refused?" and "who actually paid?"

## Live on Pharos Atlantic Testnet (chain 688689)

| What                                          | Address                                                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| QuotaGuardSponsor                             | [`0x394Ee3C6D02Be29b1557590cBF2f6870fc3D0dDa`](https://atlantic.pharosscan.xyz/address/0x394Ee3C6D02Be29b1557590cBF2f6870fc3D0dDa)         |
| GaslessCounter (allowlisted: `ping(uint256)`) | [`0x409cc749cD3797DCb7398D675F9DcD49a4422170`](https://atlantic.pharosscan.xyz/address/0x409cc749cD3797DCb7398D675F9DcD49a4422170)         |
| GaslessCounter (not allowlisted)              | [`0x51e6A9f5Ac56a4011A4F2BFc47E08ABe24e724db`](https://atlantic.pharosscan.xyz/address/0x51e6A9f5Ac56a4011A4F2BFc47E08ABe24e724db)         |
| Owner                                         | `0xFBF16d1466E7ace797177bac6Bd32993CC14CbCC`                                                                                               |
| Voucher issuer                                | `0x571a72D73f421FF058138d9b745Fd021e414D10E`                                                                                               |
| Account A / B / C                             | `0x6a8e94da7b873b181BE846f26DA6C94a3D14eb01` / `0x951Ecbfd6334B8f404Fa966Ede913FB165D198f4` / `0x6479ec3C263F906e007808D9fE04cc2181128190` |
| SponsorRegistry (protocol)                    | `0x6971878D08a820dCd2ac83a879752788aDE4F6C5`                                                                                               |
| FaucetSponsor (protocol, used for the warmup) | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356`                                                                                               |

The live policy:

- `maxGasPerCall` 250,000;
- `maxFeePerGas` 2 gwei;
- cooldown 60 s;
- no value;
- pool cap 0.02 PHRS;
- A and B each have 20 transactions and 0.005 PHRS reserved; C has no quota.

The vault holds about 20.05 PHRS at a max gas price of 1 gwei, just above the 20 PHRS water level, so the node admits `0x53` transactions that name it. Every transaction hash is in [SUBMISSION_PROOF.md](SUBMISSION_PROOF.md). The raw records are in [`evidence/`](evidence) and [`deployments/atlantic.json`](deployments/atlantic.json).

## What we found on Atlantic

Each finding below was observed on chain. The hashes are in SUBMISSION_PROOF.md.

0. **A `0x53` sponsored by QuotaGuardSponsor itself is paid by its vault, and the policy holds inside the real transaction.**
   - On 9 December 2026 the owner locked 16.2 PHRS more (`fundVault`, `0xc8629efb…`), so the vault holds 20.05 PHRS, above the 20 PHRS water level.
   - `pnpm gasless send --as A --payer quota` sent a sponsored `0x53` from A to `GaslessCounter.ping(1)` with a voucher: `0xbae1d445…`, block 34240386. A's balance did not move. The vault dropped by 107,569,000,000,000 wei, which equals the block's sponsored fees (107,569 gas × 1 gwei).
   - `pnpm gasless verify` then passed 12/12. Its first step, "A via QuotaGuardSponsor", was admitted and paid by the vault: `0xb901bf0e…`, block 34240470, 90,457 gas, sender delta 0, settlement matches to the wei.
   - In the same real transaction `willPay` reserved gasLimit × maxFeePerGas (181,212 gas) from A's quota while the vault settled only the gas used (90,457 gas), as designed (finding 5).
1. **Activation means existing in state, not having a nonce above 0.**
   - A `0x53` from an account the chain has never seen is refused at admission with `errcode: 80004, errmsg: INVALID_ACCOUNT_ADDRESS`. No hash is kept.
   - After the account receives 0.001 PHRS, the _same signed bytes_ are accepted, at nonce 0, and the sender pays nothing.
   - We found this twice: once by hand and once with `pnpm gasless warmup` on a fresh throwaway account.
   - `eth_getProof` returns a Pharos-specific `isExist` field. `pnpm gasless status` uses it to show activation.
2. **The water level blocks a small vault before `willPay` runs.**
   - A vault is usable only when `lockedBalance ≥ M × G × P`:
     - M = 1,000 transactions per block (`consensus.max_block_txs_size` in ChainConfig `0x3100…0000`);
     - G = 20,000,000 gas;
     - P = the vault's max gas price.
   - The base fee is a fixed 1 gwei, so P must be at least 1 gwei and the minimum usable vault is **20 PHRS**.
   - With 3.85 PHRS locked (until 9 December), our sponsor got `errcode: 164, TX_SPONSOR_BELOW_WATER_LEVEL`. At 20.05 PHRS the same request is admitted (finding 0).
   - Lowering P to 0.1925 gwei makes W equal to 3.85 PHRS, but then no transaction can pay:
     - a `maxFeePerGas` of 0.1925 gwei is refused with `effective gas price less than base fee`;
     - 1 gwei is refused with `errcode: 165, TX_SPONSOR_GASPRICE_TOO_HIGH`.
   - At P = 0.2 gwei with a 1 gwei fee, the node reports 164 rather than 165. Admission therefore checks base fee, then water level, then max gas price.
3. **A `willPay` refusal is not always an admission refusal: an included, refused request is paid by the sender.**
   - A FaucetSponsor request above the sender's allowance (gasLimit 15,000,000) was admitted and included with status 0.
   - The sender paid gasUsed × 1 gwei (31,216 gas) from its own balance. The receipt still names the FaucetSponsor as `payer`, the vault did not move and the allowance did not change.
   - A `willPay` that _reverts_ behaves the same way. C has no quota, so QuotaGuardSponsor's `willPay` reverts `Denied(NoQuota)`. A real `0x53` from C through it (`pnpm gasless send --as C --payer quota --force`, `0xb3263ec5…`, block 34240784) was admitted and included with status 0. C paid 48,310 gas × 1 gwei; the vault did not move; C's quota and its `ping` count did not change.
   - So a refused sponsorship can cost the user money, whether the payer returns false or reverts. The CLI's `send` therefore refuses to broadcast when the preflight predicts a refusal, unless `--force` is given. The receipt's `payer` field alone does not tell you who paid; balance and vault deltas do (finding 7).
4. **Gas used by a reverting body is still paid by the payer.** `GaslessCounter.ping(0)` reverts. Sent through the FaucetSponsor, the vault paid 42,497 gas and the sender paid nothing.
5. **The FaucetSponsor charges its allowance for the full gas limit; the registry settles only the gas used.**
   - Two examples:

     | Transaction         | Allowance fell by (gasLimit × 1 gwei) | Vault paid (gasUsed × 1 gwei) |
     | ------------------- | ------------------------------------- | ----------------------------- |
     | Valid warmup        | 175,793 gas                           | 105,468 gas                   |
     | Account B's control | 149,746 gas                           | 88,368 gas                    |

   - The node does keep the state changes `willPay` makes.
   - QuotaGuardSponsor reserves the same way: `gasLimit × maxFeePerGas`, the worst case.
6. **`eth_call` hides fee-dependent decisions.**
   - Atlantic runs `eth_call` with a base fee of 0 unless a legacy `gasPrice` is given. So a simulation of the FaucetSponsor's `willPay` said yes to the request in finding 3.
   - The CLI now simulates with `gasPrice = maxFeePerGas`, and with a state override that gives the sender a balance. It then predicts the refusal correctly (`evidence/warmup.json`, step "above allowance").
   - For the same reason, QuotaGuardSponsor's reservation does not read `block.basefee`.
7. **Fee attribution can be checked exactly from public data.**
   - Historical `eth_getBalance` and `eth_call` at block N−1 and N work on the public RPC.
   - For every sponsored transaction we reconciled the vault's drop with gasUsed × effectiveGasPrice of the payer's sponsored transactions in that block. It matched to the wei every time.
   - `debug_traceTransaction`, `eth_getRawTransactionByHash` and EIP-1898 block objects are not available.
8. **The starter kit's `ISponsor` names field 4 of `PaymentContext` `contextFlags`; it is the gas limit.**
   - The order is `(chainId, sender, nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas, calls, payerData)`.
   - We confirmed this by replaying the FaucetSponsor's `willPay` on a fork: it charges field 4 × min(field 5, basefee + field 6).

## How the policy works

`willPay(ctx)` evaluates the request in this order. It reverts `Denied(reason)` at the first failed check. Otherwise it writes the account in one storage slot, marks the voucher used and emits `Sponsored`.

| #   | Check                                                                                                                      | Reason on failure                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 1   | Not paused                                                                                                                 | `Paused`                                                            |
| 2   | `msg.sender == ctx.sender`                                                                                                 | `SenderMismatch`                                                    |
| 3   | `ctx.chainId == block.chainid`                                                                                             | `WrongChain`                                                        |
| 4   | Exactly one call                                                                                                           | `NotSingleCall`                                                     |
| 5   | `value == 0` unless allowed                                                                                                | `ValueNotAllowed`                                                   |
| 6   | Target has an allowlisted selector                                                                                         | `TargetNotAllowed`                                                  |
| 7   | (target, selector) is allowlisted                                                                                          | `SelectorNotAllowed`                                                |
| 8   | `gasLimit ≤ maxGasPerCall`                                                                                                 | `GasLimitTooHigh`                                                   |
| 9   | `maxFeePerGas ≤ policy.maxFeePerGas`                                                                                       | `FeeTooHigh`                                                        |
| 10  | When an issuer is set: a 105-byte voucher signed by the issuer for this sender, target and selector, not expired, not used | `VoucherMissing`, `VoucherInvalid`, `VoucherExpired`, `VoucherUsed` |
| 11  | The account has a quota                                                                                                    | `NoQuota`                                                           |
| 12  | Cooldown since the last sponsored request has passed                                                                       | `CooldownActive`                                                    |
| 13  | `txUsed < txLimit`                                                                                                         | `TxLimitReached`                                                    |
| 14  | `spentWei + gasLimit × maxFeePerGas ≤ budgetWei`                                                                           | `BudgetExceeded`                                                    |

**Design points:**

- **Identity.** Check 2 means a direct call can only ever consume the caller's own quota. The voucher binds to `ctx.sender` as well, so someone else's voucher is worthless (case A2).
- **Bounded cost.**
  - `willPay` has no loops and no external calls. It does one SLOAD/SSTORE of the packed account and one of the voucher bitmap word.
  - Measured on chain as a direct call: 81,044 gas in total, including the 21,000 intrinsic gas and calldata.
  - The Foundry test bounds the execution at below 90k gas cold and below 70k warm.
- **Reservation instead of settlement.**
  - A payer gets no callback after execution, so the contract charges the worst case `gasLimit × maxFeePerGas` when it accepts.
  - The registry then settles the actual `gasUsed × effectiveGasPrice`, which is never more.
  - Budgets are therefore an upper bound on what an account can cost the vault.
- **Reserved quota per account.** `setAccount` keeps the sum of budgets at or below `poolCapWei` and never lowers a limit below what is already used. One account using up its quota cannot touch another's (case B4 and the invariant tests).
- **Vouchers.**
  - Format: EIP-712 `SponsorVoucher(address sender,address target,bytes4 selector,uint256 nonce,uint64 expiry)`, packed into `payerData` as `nonce(32) ‖ expiry(8) ‖ r ‖ s ‖ v`.
  - Nonces live in a bitmap per sender, so the issuer can use any nonce in any order.
  - Setting the issuer to zero turns vouchers off.
- **Vault management.**
  - The contract is itself the payer, so the owner manages its SponsorRegistry vault through it: `fundVault`, `setVaultMaxGasPrice`, `requestVaultWithdrawal` (always the full balance, as the registry requires) and `claimVaultWithdrawal` (after 256 blocks).
  - `receive()` accepts only the registry.
- **Built on audited code.** The contract uses OpenZeppelin v5.7.0 `Ownable2Step`, `Pausable`, `EIP712`, `ECDSA`, `ERC165` and `Address`. OpenZeppelin and forge-std are pinned as git submodules and in `foundry.lock`.
- **ERC-165.** The contract answers `supportsInterface(0x1e0cf379)` (the `willPay` selector, which is the `ISponsor` interface id) and the ERC-165 id. The registry probes for these when the vault is locked.

## Reproduce it with fresh accounts

You need Foundry, Node 24 with pnpm, and one Atlantic key with about 0.05 PHRS. All traffic goes to the public RPC, throttled to 1 request per 650 ms. That keeps it under the RPC's limit of 500 requests per 5 minutes.

```sh
git clone --recurse-submodules https://github.com/TriplePlayLabs/pharos-gasless
cd pharos-gasless
pnpm install
forge build

cp .env.example .env           # then set FUNDER_PRIVATE_KEY (and FUNDER_ADDRESS) by hand
pnpm gasless keys              # creates the other role keys in .env; prints only addresses

pnpm gasless warmup            # FaucetSponsor: not activated -> activated -> app revert -> over allowance
pnpm gasless deploy            # GaslessCounter x2 + QuotaGuardSponsor, quotas for A and B, none for C
pnpm gasless verify            # 12 boundary cases + B's control tx; writes evidence/verify.json
pnpm gasless status            # activation, balances, vault, water level, quotas
pnpm gasless report <txHash>   # who paid: receipt, sender balance and vault at N-1 and N
```

`verify` exits non-zero if any case behaves differently from what is expected.

**To run fully sponsored through your own QuotaGuardSponsor, lock at least the water level:**

```sh
pnpm gasless vault --fund 20                 # or anyone: SponsorRegistry.lockFor(<sponsor>) with value
pnpm gasless preflight --as A --payer quota  # every check, with the reason it would fail
pnpm gasless send --as A --payer quota       # signs and sends the 0x53, then prints the fee report
pnpm gasless send --as C --payer quota --force   # see what a refused request costs C
```

**Other commands:**

- `pnpm gasless fund --to ACCOUNT_A --amount 0.01` tops up a role.
- `pnpm gasless vault --withdraw`, then 256 blocks later `pnpm gasless vault --claim`, returns the vault to the owner.
- `send` also takes `--payer faucet|targeted|0x…`, `--target counter|other|0x…`, `--call ping:1|pong:1|0x…`, `--value`, `--gas`, `--max-fee-gwei` and `--voucher own|A|B|C|none`.

**Checks:**

```sh
pnpm check            # prettier, eslint, tsc, node --test, forge fmt --check, forge build, forge test
pnpm check:secrets    # fails closed: no .env tracked, no .env key or key assignment in the tree or history,
                      # every 64-hex value recorded under evidence/ or deployments/ or in .secrets-allowlist
pnpm hooks:install    # runs the secret check before every git push
```

## Web demo: a new wallet, no gas, one transaction

`pnpm demo` serves a small page at http://localhost:8788. It shows a brand-new user doing a sponsored action and who paid for it. It runs on QuotaGuardSponsorV2 (below); `DEMO_POLICY=v1` runs it on the submitted contract, on localhost only.

1. The page makes a new wallet in the browser. Its key stays in `sessionStorage` and is never sent to the server. The wallet signs a short message to prove the key is its own.
2. The server activates the wallet with 1 wei from `DEMO_FUNDER`, a separate low-balance key, so it exists in state (otherwise the node answers `errcode: 80004`).
3. The quota manager gives the wallet the demo quota (1 transaction, 0.00025 PHRS). It can do that only for an account that never had a quota.
4. The voucher issuer signs a single-use voucher for this exact call, gas limit and fee, valid for 10 minutes. The server simulates `willPay` first.
5. The page signs the `0x53` with the CLI's own encoder (`cli/lib/tx53.ts`, bundled for the browser) and sends it through the server, which relays only the call it prepared.
6. The page shows the fee report from `cli/lib/attribution.ts`: the wallet paid 0, the vault paid gasUsed × 1 gwei, and the vault's drop matches the block's sponsored fees, with explorer links.

To run it, set `DEMO_FUNDER_PRIVATE_KEY`, `QUOTA_MANAGER_PRIVATE_KEY` and `ISSUER_PRIVATE_KEY` in `.env` (`pnpm gasless keys` creates missing ones; fund the first two with a little PHRS), then run `pnpm demo`. The server refuses to start without them, and a public server refuses to start if it also holds the owner key.

The server caps requests per client and in all before any route runs, activations (per wallet, per client, per minute and per hour) and vouchers (per wallet and per hour), and keeps a daily budget of sponsored fees. Unused vouchers give their budget back, and wallets that never send get their quota expired. It stops taking new requests when the vault's headroom above the water level falls below `DEMO_MIN_HEADROOM_PHRS` (default 0.02), and when `DEMO_DISABLED=true`; the page then says so. `docs/deploy.md` lists every setting, how to host it on Cloud Run and what each server key could do if it leaked.

## Version 2: the fixes from the security review

A review of the contract and the demo on 9 December 2026 found that the demo's owner key could cut or freeze anyone's quota through `setAccount`, that `renounceOwnership` would strand the vault, that a voucher bound only the selector, and that nothing on chain kept the pool cap within the vault's headroom. The submitted QuotaGuardSponsor stays as deployed. **QuotaGuardSponsorV2** (`src/v2/`) is a new contract with its own address:

- **A quota manager role.** `activate(address)` gives a fixed quota to an account that never had one, from the manager's own sub-cap; `expireAccount` returns an unused one. The manager cannot change any other account, the policy or the vault, so a public server can hold it instead of the owner key.
- **Vouchers bind the exact action:** the calldata hash, the gas limit and the max fee, not only the selector.
- **The pool cap stays backed.** `setPoolCap` and `setVaultMaxGasPrice` refuse a cap above the vault's locked balance minus the water level, plus what was already reserved, read from the SponsorRegistry.
- **`renounceOwnership` reverts**, on QuotaGuardSponsorV2 and on the SessionForwarder. Ownership moves only with the two-step transfer.
- **Session keys** (next section).

Every exploit the pentest wrote against v1 (`test/pentest/`) has a `test_defence_*` counterpart against v2 (`test/v2/`).

| Contract            | Address                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| QuotaGuardSponsorV2 | [`0x501F837E92d1c62230E6393251C63f1f736CdB73`](https://atlantic.pharosscan.xyz/address/0x501F837E92d1c62230E6393251C63f1f736CdB73) |
| SessionForwarder    | [`0xEB2e6487a97b0781D0136294B9884b56EE1F9edf`](https://atlantic.pharosscan.xyz/address/0xEB2e6487a97b0781D0136294B9884b56EE1F9edf) |
| SessionCounter      | [`0x06701cFc806a3239AdD1815D53d7D0B5d0b116B1`](https://atlantic.pharosscan.xyz/address/0x06701cFc806a3239AdD1815D53d7D0B5d0b116B1) |

The v2 vault is not funded yet: it needs the full 20 PHRS water level, which is the owner's call. Until then v2 sponsors nothing and the hosted demo says the vault is low.

## Session keys, in plain words

A session key lets an app act for your wallet for a short time, within limits you set once, without a wallet pop-up for every action and without gas.

1. Your main wallet signs one **grant** (an EIP-712 message, so no transaction and no gas). It names a second key (the session key), the one contract and the functions it may call, an expiry, how many transactions it may send and the most it may spend on fees.
2. The session key sends the transactions. Each one calls the **SessionForwarder**, which checks the grant: your signature, the expiry, the caps, the contract and the function, and that you have not revoked it. It then calls the contract with your address attached (ERC-2771), so the contract credits **your main wallet**, not the session key.
3. The sponsor charges the gas to **your main wallet's quota**. A session key never gets a quota of its own.
4. You can revoke one grant (`revoke(nonce)`) or every grant you signed before a point (`revokeBelow(nonce)`). A grant signed for another chain or another forwarder does not work here, and a used-up or expired grant cannot be replayed.

In the demo, tick "Send through a session key". If your browser has a wallet extension, it is the main wallet: it signs the proof and the grant (no gas) and never sends a transaction. Otherwise the page makes a second new wallet to play that part.

## Verify v2

`pnpm gasless verify-v2` runs the on-chain verification suite for `QuotaGuardSponsorV2`, `SessionForwarder` and `SessionCounter` and writes the receipts, block snapshots, fee attributions and parent-block revert replays to `evidence/verify-v2.json`.

```sh
pnpm gasless verify-v2 --dry-run   # read-only eth_call / simulation only; sends nothing
pnpm gasless verify-v2 --yes       # runs idempotent setup and broadcasts at 1 gwei (prompts without --yes)
```

Before sending anything, it checks that the v2 vault is at or above the water level, ensures small v2 quotas for A and B without touching existing quotas in a forbidden way, and creates a fresh in-memory session key per run (activated with 1 wei). It proves:

- **CONTROL (`0x53`):** B sends a sponsored call through `QuotaGuardSponsorV2`; B pays 0 and the vault delta matches the block's sponsored fees.
- **SESSION_OK (`0x53`):** A signs one EIP-712 grant off chain; the fresh session key sends a sponsored call through `SessionForwarder`; `SessionCounter` credits A (ERC-2771), the session key pays 0 and has no quota, and A's v2 quota is charged.
- **13 boundary cases (no quota moved):** expired grant (`Expired`), selector not in grant (`SelectorNotGranted`), target not allowed for sessions (`TargetNotAllowed`), revoked grant via `revoke(nonce)` (`Revoked`), replayed grant beyond its tx cap (`TxLimitReached`), grant signed for another chain or another forwarder (`BadSignature`), v2 voucher calldata / gasLimit / maxFeePerGas mismatches (`VoucherInvalid`), C with no quota (`NoQuota`), quota manager refused on an existing account (`AccountNotNew`), and `setPoolCap` above vault headroom refused (`PoolCapAboveHeadroom`, preflight `eth_call`).

## Watch the vault

`pnpm gasless watch` prints one status line per round (default every 60 s): the locked balance, the water level W = 1,000 × 20,000,000 × P, the headroom above W, any pending withdrawal, the pool and each account's quota. All of it is read in one Multicall3 `eth_call` per round.

- It warns when the headroom is below 10 % of W, or below `--warn-below <PHRS>`.
- `--webhook https://…` (or `GASLESS_WEBHOOK_URL`) receives a JSON alert whenever the level changes.
- `--top-up <PHRS> --max-total <PHRS> --yes` lets the owner refill the vault with `fundVault` when it is below the threshold, never more than `--max-total` per run and `--max-daily` (default: the same, at most 25 PHRS) per UTC day. Each top-up is counted when it is broadcast and written to `.gasless/watch-topups.json`, so a timeout or a restart cannot lift the caps. `--dry-run` only says what it would do.
- The webhook must be `https` and must resolve to a public address; `GASLESS_WEBHOOK_URL` wins over the flag.
- `--once` runs one round and exits 0 (ok), 2 (below the threshold) or 3 (the node would refuse the vault), for cron or CI.

## How the boundary verification works

**Three kinds of evidence.** `verify` first sends a real `0x53` from A through QuotaGuardSponsor and reports who paid (since 9 December the vault is above the water level, and the vault pays). It then proves each boundary with two kinds of evidence that do not depend on the vault:

1. **Direct `willPay` transactions.**
   - Each boundary case is sent as an ordinary transaction by the account it concerns, with the exact `PaymentContext` the node would build.
   - `msg.sender` is that account, exactly as when the node calls `willPay` during a `0x53`.
   - An acceptance is a successful receipt with a `Sponsored` event and a quota change. A refusal is a reverted receipt.
   - The reason is read back by replaying the same call at block N−1, which reverts `Denied(reason)`.
   - The quotas are snapshotted before, between and after the cases.
2. **Real sponsored transactions through the FaucetSponsor.** These show the fee-attribution side: who pays for a valid request, a reverting body and a refused request. They include account B's control transaction.

While the vault was below the water level (7 December), the node refused that first step with `errcode: 164` and `verify` recorded the refusal. After the vault was funded, the same code got the step admitted and paid by the vault (finding 0). No code change was needed.

**Boundary A, identity and call isolation:**

| Case | What happens          | Expected             |
| ---- | --------------------- | -------------------- |
| A1   | C submits A's context | `SenderMismatch`     |
| A2   | C uses A's voucher    | `VoucherInvalid`     |
| A3   | C has no quota        | `NoQuota`            |
| A4   | Target not allowed    | `TargetNotAllowed`   |
| A5   | Selector not allowed  | `SelectorNotAllowed` |
| A6   | 1 wei value           | `ValueNotAllowed`    |
| A7   | Gas cap + 1           | `GasLimitTooHigh`    |
| A8   | Fee cap + 1           | `FeeTooHigh`         |

A's and B's quotas are unchanged after all eight.

**Boundary B, fee attribution and quota accounting:**

| Case | What happens             | Expected                                                                 |
| ---- | ------------------------ | ------------------------------------------------------------------------ |
| B1   | A makes a valid request  | accepted, A's txUsed +1 and spentWei +0.0002 PHRS (200,000 gas × 1 gwei) |
| B2   | A replays B1's voucher   | `VoucherUsed`                                                            |
| B3   | A asks again within 60 s | `CooldownActive`                                                         |
| B4   | B makes a valid request  | accepted, B's quota moves only by its own request                        |

## What could not be established, and what it would take

- **Whether the node, for an included refused request, calls `willPay` again at execution or reuses its admission result.** Receipts carry no logs for the authorization phase, and `debug_traceTransaction` is not available. We saw the outcome (the sender paid) but not the mechanism.
- **The exact admission rule that decides whether a refused request is dropped or included.**
  - The protocol proposal says "invalid, no receipt". Atlantic included both kinds of refusal we tried and charged the sender: a `willPay` that returned false (FaucetSponsor, finding 3) and one that reverted (QuotaGuardSponsor, finding 3).
  - Both senders held enough PHRS to pay. We have not tested a refused request from a sender that cannot pay its own gas; it may be dropped at admission instead.

## Decisions

Each decision was made without asking, and the reason is recorded here.

- **Track 1 with a contract payer**, not an EOA payer. It is the only payer type that can enforce a policy on chain.
- **Revert with `Denied(reason)` instead of returning false.**
  - The reason is readable by anyone replaying the call. Both forms mean "no" to the node.
  - Acceptances emit `Sponsored`. We did not add a separate rejection event: a reverted call cannot emit one, and a returned false would let the state change and the event persist for refused requests.
- **Reservation = `gasLimit × maxFeePerGas`, not basefee-dependent.**
  - It is a safe upper bound, and it gives the same answer in `eth_call` and on chain (finding 6).
  - The cost is that a budget is used up faster than actual spending. With the base fee fixed at 1 gwei and the default `maxFeePerGas` of 1 gwei, the difference is only gasLimit versus gasUsed.
- **Single call per request.** A `0x53` has one `to`, so `calls.length == 1` keeps the allowlist exact.
- **Packed storage.**
  - The account is `uint32 txLimit, uint32 txUsed, uint40 lastSponsoredAt, uint72 budgetWei, uint72 spentWei` in one slot.
  - A budget of up to about 4,722 PHRS fits, which is enough for a per-user gas quota. It keeps `willPay` at one storage write.
- **Vouchers are optional, but on in the deployment.** With an issuer set, every request needs a fresh voucher. That gives the dApp server per-action control on top of the quota. Set the issuer to zero to rely on quotas alone.
- **The vault is kept at P = 1 gwei, the lowest usable max gas price.**
  - A lower P would lower the water level, but then no transaction can pay the base fee (finding 2).
  - Until 9 December the funder could lock only 3.85 PHRS. The owner then locked 16.2 PHRS more, to 20.05 PHRS.
  - Every sponsored transaction lowers the vault, and below 20 PHRS the node refuses with `errcode: 164`. The 0.05 PHRS above the water level pays for a few hundred sponsored transactions at about 0.0001 PHRS each. The owner can withdraw everything at any time.
- **Cooldown of 60 s on chain.** It is long enough that B3 always lands inside it at the RPC's pace, and short enough to rerun `verify`.
- **The CLI is plain Node 24 TypeScript** (type stripping, `node --test`) with viem only. There is no build step and nothing to bundle.
- **No code copied from the starter kit or other entries.** We used them only to check facts, and found finding 8 that way.
- **Foundry lint notes.** We kept:
  - `block.timestamp` comparisons, for the cooldown and voucher expiry, at second granularity;
  - two narrowing casts, bounded by the checks just before them;
  - events after calls to the trusted SponsorRegistry in owner-only vault functions.

## Tests

- **Foundry: 149 tests** (`forge test`; 13 of them need a fork of Atlantic and are skipped without `ATLANTIC_FORK_URL`).
  - v1, 57: 47 unit tests (every reason, owner-only functions, two-step ownership, vault flows against a mock registry that runs the three ERC-165 probes, the gas bound, an application revert that still consumes quota), 6 fuzz tests, 3 invariants (usage ≤ allocation; quota moves only through the account's own accepted request; total reserved ≤ pool cap), a fixed mixed sequence and a digest cross-check.
  - Pentest, 43 (`test/pentest/`): forged, replayed and malleated vouchers, call-shape tricks, cooldown and budget edges, owner and vault flows, money invariants with an attacker EOA and contract, and 11 tests on a fork of the live deployment. The `test_exploit_*` cases document what v1 allows.
  - v2 and session keys, 49 (`test/v2/`): a `test_defence_*` case for each v1 exploit (activation cannot touch an existing quota, the manager stops at its sub-cap, renounce reverts, vouchers bind calldata, gas and fee, the pool cap stays within the headroom, fuzzed so quota holders cannot sink the vault), the forwarder (replay, expiry, wrong selector or target, tx and fee caps, revocation per nonce and for all, a signature for another chain or forwarder, fuzzed signers and expiry), the policy charging the main account, digest cross-checks against viem, and 2 tests against the real registry on a fork.
- **Node: 102 tests** (`pnpm test`): the `0x53` encoder against the proposal's test vector and canonical decoding, ABIs against the Foundry build, vouchers and grants, watch (thresholds, top-up caps across restarts, the ledger, webhook address checks), the secret check, RPC URL redaction, and the demo API (activation proofs, protected and already-funded addresses, queued checks, released reservations, expiry, report caching, session mode), limits and settings.

To run the fork tests: `python3 -I test/pentest/atlantic_rpc_proxy.py https://atlantic.dplabs-internal.com 18646 /tmp/rpccache`, then `ATLANTIC_FORK_URL=http://127.0.0.1:18646 forge test`.

## Layout

```
src/QuotaGuardSponsor.sol        the submitted policy contract (v1, unchanged)
src/v2/QuotaGuardSponsorV2.sol   v2: quota manager, exact vouchers, backed pool cap, session charging
src/session/                     SessionForwarder (grants), SessionCounter (ERC-2771 demo target)
src/interfaces/                  ISponsor (PaymentContext), ISponsorRegistry
src/demo/GaslessCounter.sol      demo target: ping (allowlisted), pong (not)
test/                            v1 unit, fuzz, invariant, digest cross-check, mock registry
test/pentest/                    attack suites and the fork proxy
test/v2/                         v2 defences, session keys, digests, fork
cli/index.ts                     pnpm gasless <command>
cli/commands/                    keys, status, fund, deploy, deploy-v2, vault, v2-vault, preflight/send/report,
                                 warmup, verify, watch
cli/lib/v2.ts                    v2 and session ABIs, v2 vouchers, grants
demo/                            pnpm demo: server, API, page (docs/deploy.md for hosting)
cli/lib/tx53.ts                  0x53 encode/sign/decode (+ tests)
cli/lib/send.ts                  preflight, willPay simulation, broadcast, vault state
cli/lib/attribution.ts           fee attribution from balances and vault settlement
cli/check-secrets.ts             secret check (fails closed; the pre-push hook runs it)
evidence/                        warmup.json, verify.json from the live runs
deployments/atlantic.json        addresses, configuration and transaction hashes
```

© 2026 TriplePlay Labs. MIT licence. Not affiliated with Pharos.
