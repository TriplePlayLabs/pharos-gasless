// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

import {ISponsorRegistry} from "../../src/interfaces/ISponsorRegistry.sol";
import {SessionForwarder} from "../../src/session/SessionForwarder.sol";
import {QuotaGuardSponsorV2} from "../../src/v2/QuotaGuardSponsorV2.sol";

/// @notice The grant and v2 voucher digests match what the TypeScript signers produce (cli/lib/v2.test.ts
///         asserts the same constants with viem), so a signature made off chain verifies on chain.
contract DigestsTest is Test {
    function test_grantDigestMatchesViem() public {
        vm.chainId(688_689);
        SessionForwarder f = new SessionForwarder(address(this));
        address at = address(uint160(0xf0f0));
        vm.etch(at, address(f).code);
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = 0x773acdef; // ping(uint256)
        SessionForwarder.Grant memory g = SessionForwarder.Grant({
            account: address(uint160(0xa11ce)),
            sessionKey: address(uint160(0x5e55)),
            target: address(uint160(0xc0)),
            selectors: selectors,
            validUntil: 1_796_000_000,
            maxTxs: 3,
            maxFeeWei: 1e15,
            nonce: 7
        });
        assertEq(SessionForwarder(at).grantDigest(g), GRANT_DIGEST);
    }

    function test_voucherV2DigestMatchesViem() public {
        vm.chainId(688_689);
        QuotaGuardSponsorV2 s = new QuotaGuardSponsorV2(
            address(this),
            ISponsorRegistry(address(1)),
            address(0),
            QuotaGuardSponsorV2.Policy(0, 0, 0, false),
            SessionForwarder(address(0))
        );
        address at = address(uint160(0xa0a0));
        vm.etch(at, address(s).code);
        bytes memory data = abi.encodeWithSelector(bytes4(0x773acdef), uint256(1));
        QuotaGuardSponsorV2.Voucher memory v = QuotaGuardSponsorV2.Voucher({
            sender: address(uint160(0xa11ce)),
            target: address(uint160(0xc0)),
            selector: bytes4(data),
            callDataHash: keccak256(data),
            gasLimit: 100_000,
            maxFeePerGas: 1 gwei,
            nonce: 42,
            expiry: 1_796_003_600
        });
        assertEq(QuotaGuardSponsorV2(payable(at)).voucherDigest(v), VOUCHER_DIGEST);
    }

    bytes32 internal constant GRANT_DIGEST =
        0x1874c45c2ee49dabfe60d73b1910f56074e8751ed42f5b5f1882ff10ce894501;
    bytes32 internal constant VOUCHER_DIGEST =
        0xcb1354c0a92bacf66d4b4485800b22978cf0fa58022e8915e1204be8419d39a9;
}
