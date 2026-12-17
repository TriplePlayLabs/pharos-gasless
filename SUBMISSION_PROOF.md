# Submission proof: QuotaGuardSponsor on Pharos Atlantic

- **Built by:** TriplePlay Labs
- **Track:** 1, Custom willPay Policy Contract
- **Network:** Pharos Atlantic Testnet (chain 688689)
- **Explorer:** https://atlantic.pharosscan.xyz
- **Raw records:** [`evidence/verify-v2.json`](evidence/verify-v2.json), [`evidence/v2-funding.json`](evidence/v2-funding.json), [`evidence/verify.json`](evidence/verify.json), [`evidence/step2-b-control-quota-sponsor.json`](evidence/step2-b-control-quota-sponsor.json), [`evidence/step2-a-body-revert-quota-sponsor.json`](evidence/step2-a-body-revert-quota-sponsor.json), [`evidence/step2-c-declined-challenge-sponsor.json`](evidence/step2-c-declined-challenge-sponsor.json), [`evidence/step2-a-body-revert-quota.txt`](evidence/step2-a-body-revert-quota.txt) (A's quota before and after Boundary 2, and its preflight), [`evidence/warmup.json`](evidence/warmup.json) and [`deployments/atlantic.json`](deployments/atlantic.json). They hold the receipts, balance and vault snapshots, and fee reports behind every row below.
- **Rerun:** `pnpm gasless report <hash>` recomputes any fee report from the chain.

## Version 2: session keys on QuotaGuardSponsorV2 (17 December 2026)

Version 2 was built after the 9 December 2026 security review of v1 and deploys `QuotaGuardSponsorV2` (`0x501F837E92d1c62230E6393251C63f1f736CdB73`), `SessionForwarder` (`0xEB2e6487a97b0781D0136294B9884b56EE1F9edf`) and `SessionCounter` (`0x06701cFc806a3239AdD1815D53d7D0B5d0b116B1`). Over v1, it adds a separate quota manager (`0x0175bF6799dC11BC4C2d78475aba2443cb8D7eFa`) that can only activate new accounts within its sub-cap, exact-action vouchers (binding calldata hash, gas limit and max fee), a pool cap kept within vault headroom, disabled `renounceOwnership`, and session keys. With a session key, a main wallet signs one off-chain EIP-712 grant naming the session key, allowed contract and selectors, expiry, transaction cap and fee cap. A game or app can then send transactions through `SessionForwarder` with no wallet pop-ups and no gas: the target credits the main wallet via ERC-2771, the main wallet's quota is charged, and the main wallet can revoke a grant at any time (`revoke(nonce)` or `revokeBelow(nonce)`).

**Vault funding (17 December 2026):** v1's vault was withdrawn (`requestVaultWithdrawal` [`0xac369bb49b0b03a2087899558daa100573e63fd9cf911d50afaec1d0b1f8d2b4`](https://atlantic.pharosscan.xyz/tx/0xac369bb49b0b03a2087899558daa100573e63fd9cf911d50afaec1d0b1f8d2b4), `claimVaultWithdrawal` [`0x674d88b4b66e207e09d23f9a454d0e278cd3e79a5a1f1076b003df7eb76eb412`](https://atlantic.pharosscan.xyz/tx/0x674d88b4b66e207e09d23f9a454d0e278cd3e79a5a1f1076b003df7eb76eb412)) and moved to the v2 vault: `fundVault` `20.6 PHRS` ([`0x7cf2da402a828959ae351f29b8ff5caa679a465a6ebf568090966f8fe9fabb39`](https://atlantic.pharosscan.xyz/tx/0x7cf2da402a828959ae351f29b8ff5caa679a465a6ebf568090966f8fe9fabb39)) and `setPoolCap` `0.5 PHRS` ([`0x6ba4a68b585ae327e267d504cd00f621e8b16113f34e05695cec4e9ce824ec08`](https://atlantic.pharosscan.xyz/tx/0x6ba4a68b585ae327e267d504cd00f621e8b16113f34e05695cec4e9ce824ec08)). At a vault max gas price of `1 gwei`, the water level is `1,000 × 20,000,000 × 1 gwei = 20 PHRS`. v1 sponsors nothing after this move; its Step 2 evidence below stands on the recorded blocks.

- **Control (`CONTROL`):** B sent a sponsored `0x53` `GaslessCounter.ping(1)` through `QuotaGuardSponsorV2` (block `34844234`, `gasLimit 200,000`, `gasUsed 114,132` at `1 gwei`). B paid `0` (`0.012756674 → 0.012756674 PHRS`), the vault dropped `20.6 - 20.599885868 = 0.000114132 PHRS` (`1` sponsored tx in the block, `settlementMatches: true`), and B's v2 quota reserved `200,000 × 1 gwei = 0.0002 PHRS` (`0/1 → 1/1`).
- **Session execution (`SESSION_OK`):** A signed one EIP-712 grant (`maxTxs: 1`, `maxFeeWei: 0.00025 PHRS`, selector `0x773acdef`) for fresh session key `0xE7698C0A2459E17F30E5EdEE83fD28c91CbEDff3` (activated with `1 wei`). The session key sent a sponsored `0x53` through `SessionForwarder` (block `34844257`, `gasLimit 250,000`, `gasUsed 205,732` at `1 gwei`): the session key paid `0` (`1 → 1 wei`) and kept no quota (`0 / 0`), the vault dropped `20.599885868 - 20.599680136 = 0.000205732 PHRS` (`settlementMatches: true`), `SessionCounter` credited A (`pings` `0 → 1`, session key `0 → 0`), and A's v2 quota was charged `250,000 × 1 gwei = 0.00025 PHRS` (`0/1 → 1/1`).
- **Boundary 1 (on-chain) — session-key isolation (`S1–S7`):** Seven direct `willPay` calls from the session key test an expired grant (`S1`, `Expired`), a selector not in the grant (`S2`, `SelectorNotGranted`), a target not allowed for sessions (`S3`, `TargetNotAllowed`), a grant revoked by A via `forwarder.revoke(1797495197004)` (`S4`, `Revoked`), replay beyond `maxTxs` (`S5`, `TxLimitReached`), a grant signed for another chain (`S6`, `BadSignature`) and a grant signed for another forwarder (`S7`, `BadSignature`). Each reverted `Denied(SessionInvalid)` with the matching forwarder reason.
- **Boundary 2 (on-chain + preflight) — exact-action vouchers and quota rules (`V1–V3`, `Q1–Q3`):** Direct `willPay` calls from B rejected mismatched calldata (`V1`), `gasLimit` (`V2`) and `maxFeePerGas` (`V3`) with `Denied(VoucherInvalid)`. C with no v2 quota reverted `Denied(NoQuota)` (`Q1`), and the quota manager attempting to activate an account that already had a quota reverted `AccountNotNew` (`Q2`). As a reproducible preflight (`eth_call` at block `34844433`), the owner (`0xFBF16d1466E7ace797177bac6Bd32993CC14CbCC`) called `setPoolCap` with `requestedPoolCapWei = 600,130,136,000,000,001` (`maxPoolCapWei + 1`, where `maxPoolCapWei = (20,599,680,136,000,000,000 - 20,000,000,000,000,000,000) + (250,000,000,000,000 + 200,000,000,000,000) = 600,130,136,000,000,000` wei); decision: refused with `PoolCapAboveHeadroom(600130136000000001, 600130136000000000)` (`Q3`).

### `pnpm gasless verify-v2` run (17 December 2026)

From `evidence/verify-v2.json` (blocks `34844186`–`34844436`, all fees at `1 gwei`).

| Case       | Account             | What was asked                                                                                                                                                                                              | Observed result                                                                                                                                                                                                               | Transaction                                                                                                                                                                   | Block    |
| ---------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| CONTROL    | B                   | `0x53` `GaslessCounter.ping(1)` via `QuotaGuardSponsorV2`                                                                                                                                                   | success; B paid `0`, vault `20.6 → 20.599885868 PHRS` (`-114,132` gas, settlement matches), B quota `0/1 → 1/1` (`0.0002 PHRS` reserved)                                                                                      | [`0xe3ae770fef50a2b425ce345cdfa3550f7ea8ef4e8962955e42f7c07e31b0a6fe`](https://atlantic.pharosscan.xyz/tx/0xe3ae770fef50a2b425ce345cdfa3550f7ea8ef4e8962955e42f7c07e31b0a6fe) | 34844234 |
| SESSION_OK | Session key (for A) | `0x53` `SessionForwarder.execute` → `SessionCounter.ping` with A's EIP-712 grant                                                                                                                            | success; session key paid `0` (`1 → 1 wei`), vault `20.599885868 → 20.599680136 PHRS` (`-205,732` gas, settlement matches), `SessionCounter` pings A `0 → 1` (session key `0`), A quota `0/1 → 1/1` (`0.00025 PHRS` reserved) | [`0x148e2f18a192d74347b9599363e04cc542f6104afd7057fea9b0ea7277d1f3e2`](https://atlantic.pharosscan.xyz/tx/0x148e2f18a192d74347b9599363e04cc542f6104afd7057fea9b0ea7277d1f3e2) | 34844257 |
| S1         | Session key         | Direct `willPay`: expired session grant                                                                                                                                                                     | `Denied(SessionInvalid)` (forwarder: `Expired`)                                                                                                                                                                               | [`0xa72bfdeb4f895770fce374d9d05434a129cd7d7ee51293e2ab5d223eb6920102`](https://atlantic.pharosscan.xyz/tx/0xa72bfdeb4f895770fce374d9d05434a129cd7d7ee51293e2ab5d223eb6920102) | 34844287 |
| S2         | Session key         | Direct `willPay`: selector not in grant (grant allows `pong`, call invokes `ping`)                                                                                                                          | `Denied(SessionInvalid)` (forwarder: `SelectorNotGranted`)                                                                                                                                                                    | [`0xe0c2fc6c77936c49d9bbed5496b05ece953384729bad148f202ed95ae8179728`](https://atlantic.pharosscan.xyz/tx/0xe0c2fc6c77936c49d9bbed5496b05ece953384729bad148f202ed95ae8179728) | 34844294 |
| S3         | Session key         | Direct `willPay`: target not allowed for sessions (`GaslessCounter` instead of `SessionCounter`)                                                                                                            | `Denied(SessionInvalid)` (forwarder: `TargetNotAllowed`)                                                                                                                                                                      | [`0xd3855943d2732595e32ccab8d7bdfba8bb6da6ad5ff1b4275a8c6b4bc9040c08`](https://atlantic.pharosscan.xyz/tx/0xd3855943d2732595e32ccab8d7bdfba8bb6da6ad5ff1b4275a8c6b4bc9040c08) | 34844303 |
| S4         | Session key         | Direct `willPay`: grant revoked by A via `revoke(1797495197004)` ([`0x6b931cdf…`](https://atlantic.pharosscan.xyz/tx/0x6b931cdfb366599ef511907f2d3739d197925ca9e5c6dde149b3187d23fc6f1f), block `34844369`) | `Denied(SessionInvalid)` (forwarder: `Revoked`)                                                                                                                                                                               | [`0x0a1ca1bd3df104fd2b43eeb8567a88bec3b1e64e73db2570d9132c4a9b4fc385`](https://atlantic.pharosscan.xyz/tx/0x0a1ca1bd3df104fd2b43eeb8567a88bec3b1e64e73db2570d9132c4a9b4fc385) | 34844373 |
| S5         | Session key         | Direct `willPay`: replay `SESSION_OK` grant beyond `maxTxs` (`1`)                                                                                                                                           | `Denied(SessionInvalid)` (forwarder: `TxLimitReached`)                                                                                                                                                                        | [`0xa9b04d25bcd9d385323af7bc833f911ccdfa5e3a79156265f0977874eed24787`](https://atlantic.pharosscan.xyz/tx/0xa9b04d25bcd9d385323af7bc833f911ccdfa5e3a79156265f0977874eed24787) | 34844381 |
| S6         | Session key         | Direct `willPay`: grant signed for another chain (`chainId 1`)                                                                                                                                              | `Denied(SessionInvalid)` (forwarder: `BadSignature`)                                                                                                                                                                          | [`0x0327d38ab975e80e403a16f25cc51c3dae6fd9c10b26dc3a87f996d011a042e8`](https://atlantic.pharosscan.xyz/tx/0x0327d38ab975e80e403a16f25cc51c3dae6fd9c10b26dc3a87f996d011a042e8) | 34844388 |
| S7         | Session key         | Direct `willPay`: grant signed for another forwarder address                                                                                                                                                | `Denied(SessionInvalid)` (forwarder: `BadSignature`)                                                                                                                                                                          | [`0x7816b8b32792e09b2183f1ecb669f089c6ace532281c02323d5f7daabbfdd198`](https://atlantic.pharosscan.xyz/tx/0x7816b8b32792e09b2183f1ecb669f089c6ace532281c02323d5f7daabbfdd198) | 34844395 |
| V1         | B                   | Direct `willPay`: voucher for `ping(1)`, request calls `ping(2)`                                                                                                                                            | `Denied(VoucherInvalid)`                                                                                                                                                                                                      | [`0x0f9bd2c33005e61276356e830d56ae9cdefafb6343607b3c805c7302cfd6b274`](https://atlantic.pharosscan.xyz/tx/0x0f9bd2c33005e61276356e830d56ae9cdefafb6343607b3c805c7302cfd6b274) | 34844402 |
| V2         | B                   | Direct `willPay`: voucher for gasLimit `100,000`, request asks `200,000`                                                                                                                                    | `Denied(VoucherInvalid)`                                                                                                                                                                                                      | [`0xc9d9a276d2af2d86e40446e84a544059e6e31d9affebba344bc276f0a7e503b3`](https://atlantic.pharosscan.xyz/tx/0xc9d9a276d2af2d86e40446e84a544059e6e31d9affebba344bc276f0a7e503b3) | 34844410 |
| V3         | B                   | Direct `willPay`: voucher for `1 gwei`, request offers `2 gwei`                                                                                                                                             | `Denied(VoucherInvalid)`                                                                                                                                                                                                      | [`0xd55adc073dfb06929b879a0e788d855a96d3b601b5b41f3fcf9f55d44ba3023b`](https://atlantic.pharosscan.xyz/tx/0xd55adc073dfb06929b879a0e788d855a96d3b601b5b41f3fcf9f55d44ba3023b) | 34844415 |
| Q1         | C                   | Direct `willPay`: valid v2 voucher, no v2 quota                                                                                                                                                             | `Denied(NoQuota)`                                                                                                                                                                                                             | [`0xa031772a033f0a8e9e731ad4b8582f910ba74abc0e1bdb46379bb31f33488700`](https://atlantic.pharosscan.xyz/tx/0xa031772a033f0a8e9e731ad4b8582f910ba74abc0e1bdb46379bb31f33488700) | 34844423 |
| Q2         | Quota manager       | Direct `activate`: activate an account that already has a quota                                                                                                                                             | `AccountNotNew`                                                                                                                                                                                                               | [`0x53f5602b5f1b5b1af184fd99c548cc28c398d6ac8a78fdd3869f51537233718e`](https://atlantic.pharosscan.xyz/tx/0x53f5602b5f1b5b1af184fd99c548cc28c398d6ac8a78fdd3869f51537233718e) | 34844429 |
| Q3         | Owner (`eth_call`)  | Preflight `setPoolCap` above vault headroom (`600,130,136,000,000,001` wei = `maxPoolCap + 1`)                                                                                                              | `PoolCapAboveHeadroom(600130136000000001, 600130136000000000)`                                                                                                                                                                | none (preflight `eth_call`)                                                                                                                                                   | 34844433 |

**Quota and vault snapshots (`evidence/verify-v2.json`):**

| Snapshot         | Block    | Account A (`txUsed/limit`, `spent/budget`) | Account B (`txUsed/limit`, `spent/budget`) | Account C | Session key | `SessionCounter` pings (A / session key) | Vault locked        |
| ---------------- | -------- | ------------------------------------------ | ------------------------------------------ | --------- | ----------- | ---------------------------------------- | ------------------- |
| `initial`        | 34844186 | `0 / 0`, `0 / 0 PHRS`                      | `0 / 0`, `0 / 0 PHRS`                      | `0 / 0`   | `0 / 0`     | `0 / 0`                                  | `20.6 PHRS`         |
| `afterSetup`     | 34844211 | `0 / 1`, `0 / 0.00025 PHRS`                | `0 / 1`, `0 / 0.00025 PHRS`                | `0 / 0`   | `0 / 0`     | `0 / 0`                                  | `20.6 PHRS`         |
| `afterSponsored` | 34844272 | `1 / 1`, `0.00025 / 0.00025 PHRS`          | `1 / 1`, `0.0002 / 0.00025 PHRS`           | `0 / 0`   | `0 / 0`     | `1 / 0`                                  | `20.599680136 PHRS` |
| `final`          | 34844436 | `1 / 1`, `0.00025 / 0.00025 PHRS`          | `1 / 1`, `0.0002 / 0.00025 PHRS`           | `0 / 0`   | `0 / 0`     | `1 / 0`                                  | `20.599680136 PHRS` |

Recorded invariant: `boundariesMovedNoQuota: true` (`2/2 sponsored + 13/13 boundary cases behaved as expected; boundaries moved no quota: yes`). Between `afterSponsored` (block `34844272`) and `final` (block `34844436`), no account quota, `SessionCounter` ping count or vault balance moved (`20.6 - 0.000114132 - 0.000205732 = 20.599680136 PHRS`).

**Rerun v2 verification:** `pnpm gasless verify-v2 --dry-run` (read-only simulation; sends nothing) and `pnpm gasless verify-v2 --yes` (runs setup and broadcasts at 1 gwei).

## Step 2: re-proved on Atlantic v0.19.0 (16 December 2026)

Re-proved on 16 December 2026 against our own funded `QuotaGuardSponsor` (`0x394Ee3C6D02Be29b1557590cBF2f6870fc3D0dDa`; vault `20.049587054 PHRS` at block 34806660, max gas price 1 gwei, water level `1,000 × 20,000,000 × 1 gwei = 20 PHRS`) and Pharos's `ChallengeSponsor` (`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`). Every fee below is at an effective gas price of 1 gwei.

| Boundary                                                                         | Account | Evidence                                           | Result                                                                                                                                                                                                                                                               | Transaction                                                                                                                                                                   | Block    |
| -------------------------------------------------------------------------------- | ------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Boundary 1 (on-chain): identity and quota isolation (`ChallengeSponsor`)         | C       | `evidence/step2-c-declined-challenge-sponsor.json` | Preview `InsufficientBudget` (remaining `0`, reserve `0.0015 PROS` = `150,000 × 10 gwei`). Status 0; **C paid** `28,612` gas (`0.012692934 → 0.012664322` at blocks `34806605 → 34806610`); budget stayed `0`; the kit classifies it `SPONSOR_DECLINED_AT_EXECUTION` | [`0xc368f38fd6a22329d59515c84a7fe92a7baf6137d9c1b672aa04b737a8ebaa70`](https://atlantic.pharosscan.xyz/tx/0xc368f38fd6a22329d59515c84a7fe92a7baf6137d9c1b672aa04b737a8ebaa70) | 34806607 |
| Boundary 1 (on-chain): identity and quota isolation (`QuotaGuardSponsor`, A3)    | C       | `evidence/verify.json`                             | `12/12` cases passed (`A1–A8`, `B1–B4`; full table below). Here `A3`: C has no quota and reverts `Denied(NoQuota)`; A's and B's quotas do not move across `A1–A8`                                                                                                    | [`0x4ac09a622d02b34f297ae2c74cbe398dee93b35682f43ac78cd9dcaa7e99b7dc`](https://atlantic.pharosscan.xyz/tx/0x4ac09a622d02b34f297ae2c74cbe398dee93b35682f43ac78cd9dcaa7e99b7dc) | 34806721 |
| Boundary 2 (on-chain + preflight): approved call whose body reverts spends quota | A       | `evidence/step2-a-body-revert-quota-sponsor.json`  | `0x53` `ping(0)` status 0, `logs: 1`. Vault paid `78,433` gas (`20.049406128 → 20.049327695 PHRS`, settlement matches); A paid `0`. Quota reserved `120,000 × 1 gwei = 0.00012 PHRS` (`6/20, 0.001169717 → 7/20, 0.001289717`)                                       | [`0x430cd23b672514283e6b88b4915ad0480e6711420bca151d571d85853b1a695b`](https://atlantic.pharosscan.xyz/tx/0x430cd23b672514283e6b88b4915ad0480e6711420bca151d571d85853b1a695b) | 34806917 |
| Control: B through our own sponsor (`QuotaGuardSponsor`)                         | B       | `evidence/step2-b-control-quota-sponsor.json`      | `0x53` `ping(1)` success, `logs: 2`. B paid `0` (`0.012756674 → 0.012756674 PHRS`). Vault dropped `90,457` gas (`20.049496585 → 20.049406128 PHRS`), equal to the block's sponsored fees (`settlementMatches: true`)                                                 | [`0xeba5fc53f12aa3c3460bbd0c5dc12e1fa7ba346015e4c72fba47b84a58f947d8`](https://atlantic.pharosscan.xyz/tx/0xeba5fc53f12aa3c3460bbd0c5dc12e1fa7ba346015e4c72fba47b84a58f947d8) | 34806879 |

- **Boundary 1 (on-chain) — identity and quota isolation:** On `QuotaGuardSponsor`, `pnpm gasless verify` passed `12/12` (`A1–A8`, `B1–B4`); after all eight denials (`A1–A8`), quotas stayed at A `5 / 20` (`0.000969717 PHRS`), B `2 / 20` (`0.0004 PHRS`) and C `0 / 0`. On Pharos's `ChallengeSponsor`, C (never granted a budget) sent `ReferenceApp.run(1)` (`0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`, calldata `0xa444f5e9…01`) and hit the same rule as our `A3` (`NoQuota`): preview `InsufficientBudget`, included with status 0, C paid `0.012692934 - 0.012664322 = 0.000028612` (`28,612` gas × 1 gwei), and its budget stayed `0` across blocks `34806605 → 34806610`.
- **Boundary 2 (on-chain + preflight) — an approved call whose body reverts still spends quota:** `willPay` approved A's `ping(0)` (`logs: 1`) and the body reverted (status 0). The vault still settled `78,433` gas (`20.049406128 - 20.049327695 = 0.000078433 PHRS`, matching the block's single sponsored transaction) while A paid `0`. Because `willPay` reserves `gasLimit × maxFeePerGas` with no post-execution callback, A's quota moved from `verify.json`'s final snapshot (`6 / 20`, `0.001169717 PHRS` at block `34806786`) by `+1` tx and `120,000 × 1 gwei = 0.00012 PHRS` to `7 / 20` and `0.001169717 + 0.00012 = 0.001289717 PHRS`, as `pnpm gasless status` read after the send (`evidence/step2-a-body-revert-quota.txt`).
- **Reproducible preflight for Boundary 2:** `pnpm gasless preflight --as A --payer quota --call ping:0 --gas 120000`. Before broadcast it reported `willPay` returning `true` while the body check printed `FAIL body succeeds: body reverts: reverted with data 0x7c946ed7` (`GaslessCounter.ZeroValue()`).
- **Control — B through our own sponsor:** B's `0x53` `ping(1)` was paid by `QuotaGuardSponsor`'s vault (block `34806879`, `gasLimit 181,212`, `gasUsed 90,457`). B's balance stayed `0.012756674 PHRS`, and the vault dropped by `20.049496585 - 20.049406128 = 0.000090457 PHRS`, matching the block's sponsored fees (`1` tx).

### Fresh `pnpm gasless verify` run (16 December 2026)

From `evidence/verify.json` (blocks `34806660`–`34806786`). Initial quotas at block `34806660`: A `4 / 20` (`0.00078849 / 0.005 PHRS`), B `2 / 20` (`0.0004 / 0.005 PHRS`), C `0 / 0`; vault `20.049587054 PHRS`. Final quotas at block `34806786`: A `6 / 20` (`0.001169717 / 0.005 PHRS`), B `3 / 20` (`0.0006 / 0.005 PHRS`), C `0 / 0`; vault `20.049496585 PHRS`.

| Case                                 | Account | Result                                                                                                                                                                              | Transaction                                                                                                                                                                   | Block    |
| ------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| A via QuotaGuardSponsor (`0x53`)     | A       | success. A paid `0`; vault `20.049587054 → 20.049496585 PHRS` (`-90,469` gas, settlement matches). A's quota reserved `181,227` gas (`0.00078849 + 0.000181227 = 0.000969717 PHRS`) | [`0xe260c599b68b011f9d23ee487a6392f1d043de74207f476874597e9c690b3c86`](https://atlantic.pharosscan.xyz/tx/0xe260c599b68b011f9d23ee487a6392f1d043de74207f476874597e9c690b3c86) | 34806680 |
| B control via FaucetSponsor (`0x53`) | B       | success. B paid `0`; FaucetSponsor vault `999.948945389 → 999.948891221 PHRS` (`-54,168` gas, settlement matches). B's QuotaGuardSponsor quota stayed `2 / 20` (`0.0004 PHRS`)      | [`0xe250beedbd2f75aed1c1f2d734e6e6028d5cc47ac0a1441c34fe252ac9a31a43`](https://atlantic.pharosscan.xyz/tx/0xe250beedbd2f75aed1c1f2d734e6e6028d5cc47ac0a1441c34fe252ac9a31a43) | 34806693 |
| A1                                   | C       | `Denied(SenderMismatch)`                                                                                                                                                            | [`0xa71736797e4e0efe63a7643f0a0e806587305be48908e83427cbe0b6d8e5f40c`](https://atlantic.pharosscan.xyz/tx/0xa71736797e4e0efe63a7643f0a0e806587305be48908e83427cbe0b6d8e5f40c) | 34806705 |
| A2                                   | C       | `Denied(VoucherInvalid)`                                                                                                                                                            | [`0xd48b5588086b3024906a6ae96b36a2bf660e181ed4cf0a613b2de65c4b8b5e4c`](https://atlantic.pharosscan.xyz/tx/0xd48b5588086b3024906a6ae96b36a2bf660e181ed4cf0a613b2de65c4b8b5e4c) | 34806713 |
| A3                                   | C       | `Denied(NoQuota)`                                                                                                                                                                   | [`0x4ac09a622d02b34f297ae2c74cbe398dee93b35682f43ac78cd9dcaa7e99b7dc`](https://atlantic.pharosscan.xyz/tx/0x4ac09a622d02b34f297ae2c74cbe398dee93b35682f43ac78cd9dcaa7e99b7dc) | 34806721 |
| A4                                   | A       | `Denied(TargetNotAllowed)`                                                                                                                                                          | [`0x108ac9c3310b18eca7f9e2e59167dfc1fb0ea8561e14a36e688f9b35bf1f9a95`](https://atlantic.pharosscan.xyz/tx/0x108ac9c3310b18eca7f9e2e59167dfc1fb0ea8561e14a36e688f9b35bf1f9a95) | 34806729 |
| A5                                   | A       | `Denied(SelectorNotAllowed)`                                                                                                                                                        | [`0x150f95fbb8fe8745bcb3c2282d4629feaa20c845e7aa39d2cd14de6732b56583`](https://atlantic.pharosscan.xyz/tx/0x150f95fbb8fe8745bcb3c2282d4629feaa20c845e7aa39d2cd14de6732b56583) | 34806737 |
| A6                                   | A       | `Denied(ValueNotAllowed)`                                                                                                                                                           | [`0x593419f47f0830108db093eb9b43e3c033a8dad270da079e6d38b4ca328bbab0`](https://atlantic.pharosscan.xyz/tx/0x593419f47f0830108db093eb9b43e3c033a8dad270da079e6d38b4ca328bbab0) | 34806745 |
| A7                                   | A       | `Denied(GasLimitTooHigh)`                                                                                                                                                           | [`0xae6a8e60ad7c3c887ed1ea9b2dfe0b51c3c486ea2a2046af9611aeb38daa826e`](https://atlantic.pharosscan.xyz/tx/0xae6a8e60ad7c3c887ed1ea9b2dfe0b51c3c486ea2a2046af9611aeb38daa826e) | 34806753 |
| A8                                   | A       | `Denied(FeeTooHigh)`                                                                                                                                                                | [`0x8740441bdb6e71bb0f0b4c945eb75f01373406301820efa21be841f778c9bd91`](https://atlantic.pharosscan.xyz/tx/0x8740441bdb6e71bb0f0b4c945eb75f01373406301820efa21be841f778c9bd91) | 34806757 |
| B1                                   | A       | accepted. `Sponsored(reservedWei = 200,000,000,000,000, txUsed = 6, spentWei = 1,169,717,000,000,000)`                                                                              | [`0x8ae9111b73cba4cddee7a086f0f86e34397a27cfc9a46dda4d1bb452b644893b`](https://atlantic.pharosscan.xyz/tx/0x8ae9111b73cba4cddee7a086f0f86e34397a27cfc9a46dda4d1bb452b644893b) | 34806765 |
| B2                                   | A       | `Denied(VoucherUsed)`                                                                                                                                                               | [`0xb9811ff7f8d36eeec21a1cd6d9f36bec5845183b8b548050b1705bc3d05d82e4`](https://atlantic.pharosscan.xyz/tx/0xb9811ff7f8d36eeec21a1cd6d9f36bec5845183b8b548050b1705bc3d05d82e4) | 34806771 |
| B3                                   | A       | `Denied(CooldownActive)`                                                                                                                                                            | [`0xcc73c1ade9d8b2afdd0261460f628cd9349616da80d8d497c0212a7fad13928f`](https://atlantic.pharosscan.xyz/tx/0xcc73c1ade9d8b2afdd0261460f628cd9349616da80d8d497c0212a7fad13928f) | 34806776 |
| B4                                   | B       | accepted. `Sponsored(reservedWei = 200,000,000,000,000, txUsed = 3, spentWei = 600,000,000,000,000)`                                                                                | [`0xba3878c323c50ca3e2b2ed4df48a58c32ca06c8f49552235f21ee2e5aef98cc2`](https://atlantic.pharosscan.xyz/tx/0xba3878c323c50ca3e2b2ed4df48a58c32ca06c8f49552235f21ee2e5aef98cc2) | 34806783 |

The sections below are from Step 1 (7–9 December 2026).

## Deployment

| Step                                                                               | Transaction                                                          |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| GaslessCounter (allowlisted) `0x409cc749cD3797DCb7398D675F9DcD49a4422170`          | `0x3128b15ca085aba6db8099185ae6606535bdd0d5554453340906327c86006d6b` |
| GaslessCounter (not allowlisted) `0x51e6A9f5Ac56a4011A4F2BFc47E08ABe24e724db`      | `0x7b47b2f128a3bea29303c8d616d920d35b7467c301285f7644e00fc3edf21681` |
| QuotaGuardSponsor `0x394Ee3C6D02Be29b1557590cBF2f6870fc3D0dDa`                     | `0x2794c4a9da0de9f93c35a3a22bf5ef24e37d8aa729b1f878632de5160f8832ae` |
| Allow `ping(uint256)` on the first counter                                         | `0x4c6ea48f64088c5203d6283a81f66818228773ff0dd8e95cb3a331de012ab8f8` |
| Quota for A: 20 transactions, 0.005 PHRS                                           | `0x7ae6d89b2c09d28edd879d419a2256cf816635bccc289bc371014afd6596a8ef` |
| Quota for B: 20 transactions, 0.005 PHRS                                           | `0x296b2c5d71cee3b42ccb0635544878ed7f92a6d90a56b3aecb86dbf9dc260781` |
| Policy: cooldown 60 s, gas cap 250,000, fee cap 2 gwei, no value                   | `0xe4207de63288ee8442e94ccc2514e315640d1b8a71cedb56164a4727db46bf9f` |
| Lock 3.85 PHRS in the SponsorRegistry vault (passes the registry's ERC-165 probes) | `0x8b4fa328e2de64fada5f67c04e3d0a56387a9c50d96d00839129167c705420e9` |
| Set the vault's max gas price to 1 gwei                                            | `0x526de8ea20bedc27dc74d2d74098225e80d10bf892d14c7b2c0719bdcbb623b1` |
| 9 Dec: the owner locks 16.2 PHRS more, to 20.05 PHRS (`fundVault`, block 34240368) | `0xc8629efb86aa42a792c21a1d6a716b20eb77890bc19cf1f122f0c652e137346d` |

C has no quota. The voucher issuer is `0x571a72D73f421FF058138d9b745Fd021e414D10E`.

## Sponsored by QuotaGuardSponsor itself

Since 9 December 2026 the vault holds 20.05 PHRS at P = 1 gwei, above the 20 PHRS water level. Every amount below is at an effective gas price of 1 gwei.

| Step                                                                                                     | Transaction                                                                                                                                                                   | Block    | Result                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm gasless send --as A --payer quota`: `ping(1)` with A's voucher                                     | [`0xbae1d4457f6b9e80829dc5939ca7f2b2899cdc663a6a6dd1368e4ecacf32d503`](https://atlantic.pharosscan.xyz/tx/0xbae1d4457f6b9e80829dc5939ca7f2b2899cdc663a6a6dd1368e4ecacf32d503) | 34240386 | success. A paid 0. The vault dropped by 107,569,000,000,000 wei = 107,569 gas, the block's sponsored fees: settlement matches                                                                |
| `pnpm gasless verify`, first step "A via QuotaGuardSponsor"                                              | [`0xb901bf0ed4265ea38c87357228b553c4c885be4ff10cdec5d48dcaef6038b6b9`](https://atlantic.pharosscan.xyz/tx/0xb901bf0ed4265ea38c87357228b553c4c885be4ff10cdec5d48dcaef6038b6b9) | 34240470 | success. A paid 0. The vault went 20.049892431 → 20.049801974 PHRS, down 90,457 gas: settlement matches. A's quota reserved the gas limit, 181,212 gas (spent 0.000407278 → 0.00058849 PHRS) |
| `pnpm gasless send --as C --payer quota --force`: C has no quota, so `willPay` reverts `Denied(NoQuota)` | [`0xb3263ec5307182cfed7e5c95374133bfaea50a2d4fa46732813eef8f166c2916`](https://atlantic.pharosscan.xyz/tx/0xb3263ec5307182cfed7e5c95374133bfaea50a2d4fa46732813eef8f166c2916) | 34240784 | admitted and included with status 0. **C paid** 48,310 gas (0.012741244 → 0.012692934 PHRS). The vault did not move. C's quota (0 / 0) and its `ping` count (0) did not change               |

So a reverting `willPay` is treated like one that returns false: the request is included and the sender pays (compare the FaucetSponsor's "above the allowance" step below). The preflight predicted the refusal; `send` broadcast it only because of `--force`.

## Warmup on the FaucetSponsor

The warmup ran with `pnpm gasless warmup` on the fresh throwaway account `0x8398AAAF560864C487dC61f81AD14dd800582F83`. Every amount below is at an effective gas price of 1 gwei.

| Step                                      | Transaction                                                          | Result                                                                                                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x53` before activation                  | none (refused)                                                       | `errcode: 80004, errmsg: INVALID_ACCOUNT_ADDRESS`                                                                                                              |
| Activation: 0.001 PHRS from the funder    | `0x107fedf04f5c2f03ce294796e8253691b7876b1fd4a96ccf204c5fab767aad0b` | the account now exists, nonce 0                                                                                                                                |
| The same signed `0x53` again              | `0x2f3bd861d2fc9da8f9605808959f9c9c401e6c6392779944ce94bd4ae37b7f66` | success. The vault paid 105,468 gas; the sender paid 0; the allowance fell by 175,793 gas (the gas limit)                                                      |
| Body reverts (`ping(0)`)                  | `0x44cbdb16e3b2f389c4e5c38ec4609683ae98f61104e450a65186a85584175187` | status 0. The vault paid 42,497 gas; the sender paid 0                                                                                                         |
| Above the allowance (gasLimit 15,000,000) | `0x7e0c02b557cdfc4adcf79444e8dc0f8187f8556dd87fddfbe85a47a4e868f733` | status 0, **the sender paid** 31,216 gas; the vault did not move; the allowance did not change. The preflight predicted the refusal (`willPay` returned false) |

An earlier manual probe by account `0x72e01EF2de1e44aff77E2f7a8C0ad19E0301B17d` gave the same results:

| Step                | Transaction                                                          | Result                                       |
| ------------------- | -------------------------------------------------------------------- | -------------------------------------------- |
| Activation          | `0x2d228fd0f529ab3dcc72f8c5d7d056752f99c2af44cc72da40067d6bd2f366ad` | the account now exists                       |
| Accepted at nonce 0 | `0x0a8de4509bf86c3f62e23668287d95c62336f1812935018d70d73ff7bfbf8b27` | the vault paid 60,527 gas; the sender paid 0 |
| Above the allowance | `0x8f416069eeb4e46aaba316880df30a5713783a879d02f846c745046a40a790c8` | status 0; the sender paid 31,070 gas         |

## Water level

These probes ran while our own sponsor's vault held 3.85 PHRS (until 9 December). The water level is W = 1,000 × 20,000,000 × P.

| Vault max gas price P                                                              | W         | `maxFeePerGas` | Node answer                                                          |
| ---------------------------------------------------------------------------------- | --------- | -------------- | -------------------------------------------------------------------- |
| 1 gwei (`0xe01e21fe…`, `0x526de8ea…`)                                              | 20 PHRS   | 1 gwei         | `errcode: 164, TX_SPONSOR_BELOW_WATER_LEVEL`                         |
| 0.2 gwei (`0xd2b553df5c0d80d348af344c09201841ec0ec1c900f6771b79be209e5ddb5fb1`)    | 4 PHRS    | 0.2 gwei       | `INVALID_PARAMS: effective gas price less than base fee`             |
| 0.1925 gwei (`0xbcf83d42842a586c0dda6ed68e73c40794bc9c3131a992db896c24c9cec55888`) | 3.85 PHRS | 0.1925 gwei    | `effective gas price less than base fee`                             |
| 0.1925 gwei (`0xf1af38b7fe7683f8e4de71183bba0c0ea93539a8319a8718c9891ca231aeb59a`) | 3.85 PHRS | 1 gwei         | `errcode: 165, TX_SPONSOR_GASPRICE_TOO_HIGH`                         |
| 0.2 gwei (`0x2c5109bf7bde771e731d7a43ad603107e2ae33a6007a4e121593cd668743f2d4`)    | 4 PHRS    | 1 gwei         | `errcode: 164` (the water level is checked before the max gas price) |

So the vault needs **20 PHRS** at P = 1 gwei, the lowest usable P. With 3.85 PHRS it was 16.15 PHRS short, and the `verify` run of 7 December 2026 got the same 164 refusal for a `0x53` from A. On 9 December the owner locked 16.2 PHRS more (20.05 PHRS in total), and the node admitted that request (previous section).

## Verify runs

`pnpm gasless verify` ran twice, with the same 12/12 result:

- **7 December 2026**, vault at 3.85 PHRS: the real `0x53` through QuotaGuardSponsor was refused with `errcode: 164`. Its hashes are in the git history of `evidence/verify.json` (commit `9849f4a`).
- **9 December 2026**, vault at 20.05 PHRS: the real `0x53` was admitted and paid by the vault. `evidence/verify.json` holds this run, and the tables below are from it.

## Snapshot at the start of the 9 December run (block 34240464)

| Account | Address                                      | Balance          | Quota (tx used / limit, spent / budget) | FaucetSponsor allowance |
| ------- | -------------------------------------------- | ---------------- | --------------------------------------- | ----------------------- |
| A       | `0x6a8e94da7b873b181BE846f26DA6C94a3D14eb01` | 0.012641364 PHRS | 2 / 20, 0.000407278 / 0.005 PHRS        | 0.01 PHRS               |
| B       | `0x951Ecbfd6334B8f404Fa966Ede913FB165D198f4` | 0.012918956 PHRS | 1 / 20, 0.0002 / 0.005 PHRS             | 0.01 PHRS               |
| C       | `0x6479ec3C263F906e007808D9fE04cc2181128190` | 0.012870616 PHRS | 0 / 0 (no quota)                        | 0.01 PHRS               |

A's and B's earlier use comes from the 7 December run (B1, B4) and the 9 December `send` above.

All three accounts were activated by a plain transfer from the funder:

- A: `0xe922c06b4a7f7f9d9237127d926051f4fcba35ae63a3273941f4b5447efda33f`
- B: `0xd007f65207a1e81bbd586b371238a3599e2c075745ce82e7e811a6b8095dff66`
- C: `0x8d3c8930fa5841950af5d7cc575fe8bd2d2c23c4b1c4ce9f044f48e7a9ad3a7a`

## Account B control transaction

The control transaction is [`0x403623f1182f1c8002c8bf9787d3e1c22117c4bf558140c059dca9e607bae4c8`](https://atlantic.pharosscan.xyz/tx/0x403623f1182f1c8002c8bf9787d3e1c22117c4bf558140c059dca9e607bae4c8), a sponsored `0x53` from B to `GaslessCounter.ping(1)` through the FaucetSponsor (block 34240483).

- Status: success.
- B's balance: 0.012918956 → 0.012918956 PHRS. B paid nothing.
- FaucetSponsor vault: down 54,168,000,000,000 wei. That equals gasUsed 54,168 × 1 gwei, the only sponsored transaction of this payer in the block.
- B's QuotaGuardSponsor quota after the control: 1 / 20 transactions and 0.0002 / 0.005 PHRS, as before. **It was intact.**
- B's quota was still 1 / 20 after all eight boundary-A cases. In B4 it moved only by B's own request.

The 7 December control, [`0xf6a81340f29565fc07b23d895b650f7c0850787c3cffeceb1f5a32629f795fea`](https://atlantic.pharosscan.xyz/tx/0xf6a81340f29565fc07b23d895b650f7c0850787c3cffeceb1f5a32629f795fea) (block 34124155), gave the same result: B paid nothing and the vault paid 88,368 gas.

## Boundary A: identity and call isolation

Each case is a direct `willPay` transaction from the account named, with `msg.sender` equal to that account, exactly as the node calls it. The reason is replayed at block N−1.

| Case | Caller | Request                                        | Observed                     | Transaction                                                          | Block    |
| ---- | ------ | ---------------------------------------------- | ---------------------------- | -------------------------------------------------------------------- | -------- |
| A1   | C      | A context that names A as the sender           | `Denied(SenderMismatch)`     | `0x0a32f05844645f869af4c928e5df081938fcb3f72e8a5c61a9c5507bc018729b` | 34240500 |
| A2   | C      | Its own context with A's voucher               | `Denied(VoucherInvalid)`     | `0x4f57a6dcd5278a6850b9d665a3ca476815c25d8fa92ff76b1144ba62a4428555` | 34240508 |
| A3   | C      | Its own valid voucher, no quota                | `Denied(NoQuota)`            | `0x892460df53ef548926305816ca331f15f915920c8dbb4332fae20c16b3cdcbfe` | 34240515 |
| A4   | A      | `ping` on the contract that is not allowlisted | `Denied(TargetNotAllowed)`   | `0x99e7391b1109c0d5a67b8bd7caec2f68c4fbf37ff06d0e6d072f49fefa01c618` | 34240520 |
| A5   | A      | `pong`, not allowlisted                        | `Denied(SelectorNotAllowed)` | `0x8a4764fe83032ec2876bac30b9a29e96b383cee56429aa8b4ad68020f939df10` | 34240528 |
| A6   | A      | 1 wei of value                                 | `Denied(ValueNotAllowed)`    | `0x864cc3fc3c5202e307b329d9702bbf3b7813c3dd5ca922faab591d94fa968f8c` | 34240535 |
| A7   | A      | gasLimit 250,001                               | `Denied(GasLimitTooHigh)`    | `0x789f01984c7796cf4454dab0f5ebf30a0b1f6572c0eb1df7fbf5df9f9816b9e0` | 34240541 |
| A8   | A      | maxFeePerGas 2,000,000,001 wei                 | `Denied(FeeTooHigh)`         | `0x44cef4da9b917d81c40beea75b63563a6d5197de5d0aca34ec328a40ecbc90e9` | 34240588 |

Snapshot after A1–A8: A 3 / 20, B 1 / 20, C 0 / 0, the same as before them. No refusal moved any quota.

## Boundary B: fee attribution and quota accounting

| Case | Caller | Request                                 | Observed                                                                                             | Transaction                                                          | Block    |
| ---- | ------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------- |
| B1   | A      | Valid request                           | accepted. `Sponsored(reservedWei = 200,000,000,000,000, txUsed = 4, spentWei = 788,490,000,000,000)` | `0x4820efa8aeaa8aafe5f0c2d5062cce5005e3e09aae97de4c22dc721c9ec2456b` | 34240643 |
| B2   | A      | Replays B1's voucher                    | `Denied(VoucherUsed)`                                                                                | `0x894b0faeaeec73fe2e986c4ca9c0938c513eacec02dd5e4d09c1a4db4b07a240` | 34240650 |
| B3   | A      | Fresh voucher, inside the 60 s cooldown | `Denied(CooldownActive)`                                                                             | `0x076793b286829b95180b8f576294dbfa07d60bd1bc6498d0f3e4f3de8ca86ae8` | 34240658 |
| B4   | B      | Valid request                           | accepted. `Sponsored(reservedWei = 200,000,000,000,000, txUsed = 2, spentWei = 400,000,000,000,000)` | `0x1b1e9e4893a36422c18c5ba256632bd1e18398de86202981e7924982c496e8f9` | 34240666 |

Final quotas:

- A: 4 / 20, 0.00078849 / 0.005 PHRS
- B: 2 / 20, 0.0004 / 0.005 PHRS
- C: 0 / 0

The reservation is gasLimit 200,000 × maxFeePerGas 1 gwei.

Who paid for these direct transactions:

- Each one was paid by its own caller, in an ordinary transaction. For example, B1: gasUsed 81,147 × 1 gwei from A.
- The QuotaGuardSponsor vault did not move for them.
- In a real `0x53`, the same `willPay` decision runs, and the vault settles gasUsed × effectiveGasPrice (see "Sponsored by QuotaGuardSponsor itself").

## Fee attribution method

`pnpm gasless report <hash>` (`cli/lib/attribution.ts`) works like this:

1. It reads the sender's balance at blocks N−1 and N, and the payer's `lockedBalanceOf` at N−1 and N.
2. It adds up gasUsed × effectiveGasPrice over every `0x53` of the same payer in block N. It leaves out included refusals, which the sender paid, and counts writes to the SponsorRegistry in that block.
3. The fee is attributed to:
   - **the payer vault** when the sender's balance did not move (apart from value) and the vault's drop equals that sum;
   - **the sender** when the sender's drop equals its own gasUsed × price.

Every sponsored transaction in this file reconciled to the wei (`settlementMatches: true`).

## Gates

All run again on 9 December 2026, after the docs were updated, with these exit codes (the same as on 7 December):

| Gate                 | Exit code | Result                                                                                                                                      |
| -------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `forge fmt --check`  | 0         |                                                                                                                                             |
| `forge build`        | 0         |                                                                                                                                             |
| `forge test`         | 0         | 57 passed, 0 failed: 47 unit, 6 fuzz at 1,024 runs, 3 invariants at 128 runs × depth 64, a fixed mixed sequence, and the digest cross-check |
| `pnpm test`          | 0         | 19 passed                                                                                                                                   |
| `pnpm typecheck`     | 0         |                                                                                                                                             |
| `pnpm lint`          | 0         |                                                                                                                                             |
| `pnpm format:check`  | 0         |                                                                                                                                             |
| `pnpm check:secrets` | 0         | No `.env` tracked. None of the role keys appears in the tree or the history                                                                 |

## After the submission: demo and version 2 (branch `feat/watch-and-demo`)

### Web demo runs on v1 (localhost)

Each run made a new wallet in a 360 px browser. The page never sent its key; the server saw the address, the activation proof and the signed `0x53`.

| Run                                                        | Step                                      | Transaction                                                                                                                                                                   | Result                                                                                                          |
| ---------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 9 Dec, burner `0x04911A646EbdCFFE2E5E458A788Bd624C772A460` | sponsored `ping(1)`                       | [`0xf57d64fd37e98ffc0b2d7ec816c3c719ab405adac146edc19819cae7763143e0`](https://atlantic.pharosscan.xyz/tx/0xf57d64fd37e98ffc0b2d7ec816c3c719ab405adac146edc19819cae7763143e0) | block 34241527, success, 107,466 gas. Wallet paid 0; vault 20.049801974 → 20.049694508 PHRS; settlement matches |
| 9 Dec, burner `0x571C08f2225123975E8Ade64558C227B3E876967` | activation, 1 wei from `DEMO_FUNDER`      | [`0xd010beb372e9b7d0daa7359d420229eb2b644d52687de12ae881afede95e3a8b`](https://atlantic.pharosscan.xyz/tx/0xd010beb372e9b7d0daa7359d420229eb2b644d52687de12ae881afede95e3a8b) | success                                                                                                         |
|                                                            | quota (`setAccount`, owner, v1 localhost) | [`0x5d875bf6e9994895620c07f0ddc4342695483a188dffd4bce452d5228955a6b1`](https://atlantic.pharosscan.xyz/tx/0x5d875bf6e9994895620c07f0ddc4342695483a188dffd4bce452d5228955a6b1) | success                                                                                                         |
|                                                            | sponsored `ping(1)`                       | [`0xb1f97c8431e17d25a1ff322521bfa3608616f1df0eabd0d39816021ae8453ee2`](https://atlantic.pharosscan.xyz/tx/0xb1f97c8431e17d25a1ff322521bfa3608616f1df0eabd0d39816021ae8453ee2) | block 34244740, success, 107,454 gas. Wallet paid 0; vault 20.049694508 → 20.049587054 PHRS; settlement matches |

### Version 2 deployment (vault not funded)

Deployed by the owner, who paid the gas; the v1 vault did not move. Every transaction is listed in `deployments/atlantic.json` under `v2`. Redeployed on 9 December 2026 so that the SessionForwarder also refuses `renounceOwnership` (the last point of the security review). The first v2 set (sponsor `0x71E064915E924a8220D73afB65C813acd46633aF`) was never funded and is not used.

| Contract            | Address                                      | Deploy transaction                                                   |
| ------------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| SessionForwarder    | `0xEB2e6487a97b0781D0136294B9884b56EE1F9edf` | `0x3040edc09a50d3c53fd708560f2cec92b757f3217922cd33104cef1897933457` |
| SessionCounter      | `0x06701cFc806a3239AdD1815D53d7D0B5d0b116B1` | `0x8ff335a24079b214258042e029389bf450f30e462a4124be9d94e23fd91844f7` |
| QuotaGuardSponsorV2 | `0x501F837E92d1c62230E6393251C63f1f736CdB73` | `0xd708113761441aa7d932d8804fd5292828eec1443391c7203009754000a9ac9e` |

Configured: vault max gas price 1 gwei; allowlist `GaslessCounter.ping`, `SessionForwarder.execute` and `SessionCounter.ping`; quota manager `0x0175bF6799dC11BC4C2d78475aba2443cb8D7eFa` with 1 transaction and 0.00025 PHRS per wallet and a 0.0025 PHRS sub-cap; the forwarder allows `SessionCounter.ping`. No sponsored transaction has run through v2 yet, because its vault needs the full 20 PHRS water level.
