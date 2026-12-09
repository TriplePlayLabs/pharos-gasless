// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

import {ISponsorRegistry} from "../../src/interfaces/ISponsorRegistry.sol";
import {SessionForwarder} from "../../src/session/SessionForwarder.sol";
import {QuotaGuardSponsorV2} from "../../src/v2/QuotaGuardSponsorV2.sol";

/// @notice Version 2 against the real Atlantic SponsorRegistry, on a local fork (see test/pentest/ for
///         the proxy). Skipped without ATLANTIC_FORK_URL. Nothing is broadcast.
contract V2ForkTest is Test {
    uint256 internal constant FORK_BLOCK = 34_241_332;
    ISponsorRegistry internal constant REGISTRY =
        ISponsorRegistry(0x6971878D08a820dCd2ac83a879752788aDE4F6C5);
    address internal owner = makeAddr("owner");
    bool internal forked;
    QuotaGuardSponsorV2 internal sponsor;

    function setUp() public {
        string memory url = vm.envOr("ATLANTIC_FORK_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url, FORK_BLOCK);
        forked = true;
        sponsor = new QuotaGuardSponsorV2(
            owner,
            REGISTRY,
            address(0),
            QuotaGuardSponsorV2.Policy({
                maxGasPerCall: 250_000, cooldownSeconds: 60, maxFeePerGas: 2 gwei, allowValue: false
            }),
            SessionForwarder(address(0))
        );
        vm.deal(owner, 30 ether);
    }

    modifier onFork() {
        if (!forked) vm.skip(true);
        _;
    }

    /// F5 on the real registry: the pool cap is bounded by locked − M × G × P as the registry reports it.
    function test_defence_poolCapIsBoundedByTheRealRegistryHeadroom() public onFork {
        vm.startPrank(owner);
        sponsor.setVaultMaxGasPrice(1 gwei);
        assertEq(REGISTRY.maxGasPriceOf(address(sponsor)), 1 gwei);
        sponsor.fundVault{value: 20.05 ether}();
        assertEq(sponsor.maxPoolCap(), 0.05 ether);
        vm.expectRevert(
            abi.encodeWithSelector(
                QuotaGuardSponsorV2.PoolCapAboveHeadroom.selector, 0.05 ether + 1, 0.05 ether
            )
        );
        sponsor.setPoolCap(0.05 ether + 1);
        sponsor.setPoolCap(0.05 ether);
        vm.expectRevert();
        sponsor.setVaultMaxGasPrice(2 gwei);
        vm.stopPrank();
    }

    /// F2 on the real registry: renounce is refused and the owner can still get the vault back.
    function test_defence_renounceRefusedAndVaultRecoverable() public onFork {
        vm.startPrank(owner);
        sponsor.setVaultMaxGasPrice(1 gwei);
        sponsor.fundVault{value: 20.05 ether}();
        vm.expectRevert(QuotaGuardSponsorV2.RenounceDisabled.selector);
        sponsor.renounceOwnership();
        sponsor.requestVaultWithdrawal();
        vm.roll(block.number + 257);
        uint256 before = owner.balance;
        sponsor.claimVaultWithdrawal(payable(owner));
        assertEq(owner.balance, before + 20.05 ether);
        vm.stopPrank();
    }
}
