// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BaseTest} from "./Base.t.sol";
import {QuotaGuardSponsor} from "../src/QuotaGuardSponsor.sol";
import {ISponsorRegistry} from "../src/interfaces/ISponsorRegistry.sol";

/// The CLI signs vouchers with viem; this pins the Solidity digest to the value cli/lib/sponsorship.test.ts
/// computes for the same inputs, so the two sides cannot drift apart.
contract VoucherDigestTest is BaseTest {
    address internal constant FIXED_SPONSOR = 0x00000000000000000000000000000000C0FfeE00;
    bytes32 internal constant TYPESCRIPT_DIGEST =
        0x810f5d3e874967fa5389ed446633e9ab28e2ddb1126a0705b409f6481e866780;

    function test_VoucherDigestMatchesTypeScript() public {
        deployCodeTo(
            "QuotaGuardSponsor.sol:QuotaGuardSponsor",
            abi.encode(owner, ISponsorRegistry(address(registry)), issuer, _policy(), POOL_CAP),
            FIXED_SPONSOR
        );
        bytes32 digest = QuotaGuardSponsor(payable(FIXED_SPONSOR))
            .voucherDigest(
                0x6a8e94da7b873b181BE846f26DA6C94a3D14eb01,
                0x409cc749cD3797DCb7398D675F9DcD49a4422170,
                bytes4(0x773acdef),
                42,
                1_800_000_000
            );
        assertEq(digest, TYPESCRIPT_DIGEST);
    }
}
