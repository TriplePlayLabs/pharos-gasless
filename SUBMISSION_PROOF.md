# Submission proof: QuotaGuardSponsor on Pharos Atlantic

- **Built by:** TriplePlay Labs
- **Track:** 1, Custom willPay Policy Contract
- **Network:** Pharos Atlantic Testnet (chain 688689)
- **Explorer:** https://atlantic.pharosscan.xyz
- **Raw records:** [`evidence/warmup.json`](evidence/warmup.json), [`evidence/verify.json`](evidence/verify.json) and [`deployments/atlantic.json`](deployments/atlantic.json). They hold the receipts, balance and vault snapshots, and fee reports behind every row below.
- **Rerun:** `pnpm gasless report <hash>` recomputes any fee report from the chain.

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

C has no quota. The voucher issuer is `0x571a72D73f421FF058138d9b745Fd021e414D10E`.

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

Our own sponsor's vault holds 3.85 PHRS. The water level is W = 1,000 × 20,000,000 × P.

| Vault max gas price P                                                              | W         | `maxFeePerGas` | Node answer                                                          |
| ---------------------------------------------------------------------------------- | --------- | -------------- | -------------------------------------------------------------------- |
| 1 gwei (`0xe01e21fe…`, `0x526de8ea…`)                                              | 20 PHRS   | 1 gwei         | `errcode: 164, TX_SPONSOR_BELOW_WATER_LEVEL`                         |
| 0.2 gwei (`0xd2b553df5c0d80d348af344c09201841ec0ec1c900f6771b79be209e5ddb5fb1`)    | 4 PHRS    | 0.2 gwei       | `INVALID_PARAMS: effective gas price less than base fee`             |
| 0.1925 gwei (`0xbcf83d42842a586c0dda6ed68e73c40794bc9c3131a992db896c24c9cec55888`) | 3.85 PHRS | 0.1925 gwei    | `effective gas price less than base fee`                             |
| 0.1925 gwei (`0xf1af38b7fe7683f8e4de71183bba0c0ea93539a8319a8718c9891ca231aeb59a`) | 3.85 PHRS | 1 gwei         | `errcode: 165, TX_SPONSOR_GASPRICE_TOO_HIGH`                         |
| 0.2 gwei (`0x2c5109bf7bde771e731d7a43ad603107e2ae33a6007a4e121593cd668743f2d4`)    | 4 PHRS    | 1 gwei         | `errcode: 164` (the water level is checked before the max gas price) |

So the vault needs **20 PHRS** at P = 1 gwei, the lowest usable P. It is **16.15 PHRS short**. The `verify` run of 7 December 2026 got the same 164 refusal for a `0x53` from A.

## Initial snapshot (block 34124147)

| Account | Address                                      | Balance    | Quota (tx used / limit, spent / budget) | FaucetSponsor allowance |
| ------- | -------------------------------------------- | ---------- | --------------------------------------- | ----------------------- |
| A       | `0x6a8e94da7b873b181BE846f26DA6C94a3D14eb01` | 0.003 PHRS | 0 / 20, 0 / 0.005 PHRS                  | 0.01 PHRS               |
| B       | `0x951Ecbfd6334B8f404Fa966Ede913FB165D198f4` | 0.003 PHRS | 0 / 20, 0 / 0.005 PHRS                  | 0.01 PHRS               |
| C       | `0x6479ec3C263F906e007808D9fE04cc2181128190` | 0.003 PHRS | 0 / 0 (no quota)                        | 0.01 PHRS               |

All three accounts were activated by a plain transfer from the funder:

- A: `0xe922c06b4a7f7f9d9237127d926051f4fcba35ae63a3273941f4b5447efda33f`
- B: `0xd007f65207a1e81bbd586b371238a3599e2c075745ce82e7e811a6b8095dff66`
- C: `0x8d3c8930fa5841950af5d7cc575fe8bd2d2c23c4b1c4ce9f044f48e7a9ad3a7a`

## Account B control transaction

The control transaction is [`0xf6a81340f29565fc07b23d895b650f7c0850787c3cffeceb1f5a32629f795fea`](https://atlantic.pharosscan.xyz/tx/0xf6a81340f29565fc07b23d895b650f7c0850787c3cffeceb1f5a32629f795fea), a sponsored `0x53` from B to `GaslessCounter.ping(1)` through the FaucetSponsor (block 34124155).

- Status: success.
- B's balance: 0.003 → 0.003 PHRS. B paid nothing.
- FaucetSponsor vault: down 88,368,000,000,000 wei. That equals gasUsed 88,368 × 1 gwei, the only sponsored transaction of this payer in the block.
- B's QuotaGuardSponsor quota after the control: 0 / 20 transactions and 0 / 0.005 PHRS. **It was intact.**
- B's quota was still 0 / 20 after all eight boundary-A cases. In B4 it moved only by B's own request.

## Boundary A: identity and call isolation

Each case is a direct `willPay` transaction from the account named, with `msg.sender` equal to that account, exactly as the node calls it. The reason is replayed at block N−1.

| Case | Caller | Request                                        | Observed                     | Transaction                                                          | Block    |
| ---- | ------ | ---------------------------------------------- | ---------------------------- | -------------------------------------------------------------------- | -------- |
| A1   | C      | A context that names A as the sender           | `Denied(SenderMismatch)`     | `0xd900ce254ae121b0e72121c9876e7eb2b290714378d1a1d98fc1bdb5c1843aca` | 34124173 |
| A2   | C      | Its own context with A's voucher               | `Denied(VoucherInvalid)`     | `0x1be2550f5ebb88b8342034891eda68f667404a0313f40fb0eb973fb4722deba4` | 34124178 |
| A3   | C      | Its own valid voucher, no quota                | `Denied(NoQuota)`            | `0xcfcbf554848dae149efdc70e64c306ba68d41980db111390f6c5623d4572502e` | 34124186 |
| A4   | A      | `ping` on the contract that is not allowlisted | `Denied(TargetNotAllowed)`   | `0x21b1f682519fe448a5edfa65ddbfba5a079a55508da0de3ff10e203a8488914f` | 34124194 |
| A5   | A      | `pong`, not allowlisted                        | `Denied(SelectorNotAllowed)` | `0x08b4eccd4fa940578a096abe7faaf22ed633ed04ac541f84a8bc6f77ea898f42` | 34124201 |
| A6   | A      | 1 wei of value                                 | `Denied(ValueNotAllowed)`    | `0x593a4e85420a0d973e83219447b198066650b23653deac164f55fcf68158bae0` | 34124208 |
| A7   | A      | gasLimit 250,001                               | `Denied(GasLimitTooHigh)`    | `0x7880f2e37f8559c333c16389a0706f3d1fd39a4e3e93564a6571eb5c880a6ddc` | 34124245 |
| A8   | A      | maxFeePerGas 2,000,000,001 wei                 | `Denied(FeeTooHigh)`         | `0x724c2e49be2d925f6bce737e8d27d77b8b3671f46d3bd41dd88effa13d132590` | 34124281 |

Snapshot after A1–A8: A 0 / 20, B 0 / 20, C 0 / 0. No refusal moved any quota.

## Boundary B: fee attribution and quota accounting

| Case | Caller | Request                                 | Observed                                                                                             | Transaction                                                          | Block    |
| ---- | ------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------- |
| B1   | A      | Valid request                           | accepted. `Sponsored(reservedWei = 200,000,000,000,000, txUsed = 1, spentWei = 200,000,000,000,000)` | `0x7a1a8307d92c296bc6f5dabb528cead99c30ec5042c2e7d4d14764e43ad8ccce` | 34124291 |
| B2   | A      | Replays B1's voucher                    | `Denied(VoucherUsed)`                                                                                | `0x037bf48aa9997b33e81a6cc3a726149434cb0be8d6888d97902ec768018840ae` | 34124297 |
| B3   | A      | Fresh voucher, inside the 60 s cooldown | `Denied(CooldownActive)`                                                                             | `0x7dd63aa5bcd939ea3069879fe8ea901d72c059768e3aa384be071f9ca86b3785` | 34124305 |
| B4   | B      | Valid request                           | accepted. `Sponsored(reservedWei = 200,000,000,000,000, txUsed = 1, spentWei = 200,000,000,000,000)` | `0xdf65ec05cf77b2b9c587fb5cfcc9e2170796b8709ca4f7fc297cf27cf1af27ad` | 34124333 |

Final quotas:

- A: 1 / 20, 0.0002 / 0.005 PHRS
- B: 1 / 20, 0.0002 / 0.005 PHRS
- C: 0 / 0

The reservation is gasLimit 200,000 × maxFeePerGas 1 gwei.

Who paid for these direct transactions:

- Each one was paid by its own caller, in an ordinary transaction. For example, B1: gasUsed 81,044 × 1 gwei from A.
- The QuotaGuardSponsor vault stayed at 3.85 PHRS.
- In a real `0x53`, the same `willPay` decision runs, and the vault settles gasUsed × effectiveGasPrice.

## Fee attribution method

`pnpm gasless report <hash>` (`cli/lib/attribution.ts`) works like this:

1. It reads the sender's balance at blocks N−1 and N, and the payer's `lockedBalanceOf` at N−1 and N.
2. It adds up gasUsed × effectiveGasPrice over every `0x53` of the same payer in block N. It leaves out included refusals, which the sender paid, and counts writes to the SponsorRegistry in that block.
3. The fee is attributed to:
   - **the payer vault** when the sender's balance did not move (apart from value) and the vault's drop equals that sum;
   - **the sender** when the sender's drop equals its own gasUsed × price.

Every sponsored transaction in this file reconciled to the wei (`settlementMatches: true`).

## Gates

All run on 7 December 2026, with these exit codes:

| Gate                 | Exit code | Result                                                                          |
| -------------------- | --------- | ------------------------------------------------------------------------------- |
| `forge fmt --check`  | 0         |                                                                                 |
| `forge build`        | 0         |                                                                                 |
| `forge test` | 0 | 57 passed, 0 failed: 47 unit, 6 fuzz at 1,024 runs, 3 invariants at 128 runs × depth 64, a fixed mixed sequence, and the digest cross-check |
| `pnpm test`          | 0         | 19 passed                                                                       |
| `pnpm typecheck`     | 0         |                                                                                 |
| `pnpm lint`          | 0         |                                                                                 |
| `pnpm format:check`  | 0         |                                                                                 |
| `pnpm check:secrets` | 0         | No `.env` tracked. None of the role keys appears in the tree or the history     |
