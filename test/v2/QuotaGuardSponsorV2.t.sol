// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {GaslessCounter} from "../../src/demo/GaslessCounter.sol";
import {PaymentContext} from "../../src/interfaces/ISponsor.sol";
import {QuotaGuardSponsorV2} from "../../src/v2/QuotaGuardSponsorV2.sol";
import {BaseV2Test} from "./BaseV2.t.sol";

/// @notice Version 2 closes the pentest findings of 9 December 2026: each `test_exploit_*` of the v1
///         suites in test/pentest/ has a `test_defence_*` counterpart here.
contract QuotaGuardSponsorV2Test is BaseV2Test {
    // ------------------------------------------------------------ plain sponsorship still works

    function test_acceptsAnAllowlistedCallWithAnExactVoucher() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        (QuotaGuardSponsorV2.Reason reason, uint256 reserved, address holder) = sponsor.preflight(ctx);
        assertEq(uint8(reason), uint8(QuotaGuardSponsorV2.Reason.None));
        assertEq(holder, alice);
        assertTrue(_willPayAs(alice, ctx));
        assertEq(_account(alice).txUsed, 1);
        assertEq(_account(alice).spentWei, reserved);
        assertEq(sponsor.totalReservedWei(), reserved);
        _expectDenied(alice, ctx, QuotaGuardSponsorV2.Reason.VoucherUsed);
    }

    // ------------------------------------------------------------ F1: activation cannot touch existing quotas

    /// v1: test_exploit_activateCutsAnUnusedQuota
    function test_defence_activateRefusesAnUnusedQuota() public {
        vm.expectRevert(QuotaGuardSponsorV2.AccountNotNew.selector);
        vm.prank(quotaManager);
        sponsor.activate(alice);
        assertEq(_account(alice).txLimit, TX_LIMIT);
        assertEq(_account(alice).budgetWei, BUDGET);
    }

    /// v1: test_exploit_activateFreezesAPartlyUsedQuota
    function test_defence_activateRefusesAPartlyUsedQuota() public {
        _willPayAs(alice, _ctx(alice, 1));
        vm.expectRevert(QuotaGuardSponsorV2.AccountNotNew.selector);
        vm.prank(quotaManager);
        sponsor.activate(alice);
        assertEq(_account(alice).txLimit, TX_LIMIT);
    }

    /// An account the owner emptied (limit 0) but that has history is not new either.
    function test_defence_activateRefusesAnAccountWithHistory() public {
        _willPayAs(alice, _ctx(alice, 1));
        uint72 spent = _account(alice).spentWei;
        vm.prank(owner);
        sponsor.setAccount(alice, 1, spent);
        vm.expectRevert(QuotaGuardSponsorV2.AccountNotNew.selector);
        vm.prank(quotaManager);
        sponsor.activate(alice);
    }

    function test_defence_onlyTheQuotaManagerActivates() public {
        address[3] memory callers = [owner, alice, makeAddr("stranger")];
        for (uint256 i = 0; i < callers.length; i++) {
            vm.expectRevert(QuotaGuardSponsorV2.NotQuotaManager.selector);
            vm.prank(callers[i]);
            sponsor.activate(carol);
        }
        vm.prank(quotaManager);
        sponsor.activate(carol);
        assertEq(_account(carol).txLimit, ACTIVATION_TXS);
        assertEq(_account(carol).budgetWei, ACTIVATION_BUDGET);
        assertTrue(sponsor.managedAccount(carol));
    }

    function test_defence_removedManagerCannotActivate() public {
        vm.prank(owner);
        sponsor.setQuotaManager(QuotaGuardSponsorV2.Manager(address(0), 0, 0, 0));
        vm.expectRevert(QuotaGuardSponsorV2.NotQuotaManager.selector);
        vm.prank(quotaManager);
        sponsor.activate(carol);
        vm.expectRevert(QuotaGuardSponsorV2.NotQuotaManager.selector);
        vm.prank(address(0));
        sponsor.activate(carol);
    }

    /// v1: test_exploit_activationSpamExhaustsThePoolCap. The manager stops at its sub-cap and leaves the
    /// rest of the pool to the owner.
    function test_defence_activationSpamStopsAtTheManagerSubCap() public {
        uint256 n = MANAGER_SUBCAP / ACTIVATION_BUDGET;
        for (uint256 i = 0; i < n; i++) {
            vm.prank(quotaManager);
            sponsor.activate(address(uint160(0x1000 + i)));
        }
        vm.expectRevert(
            abi.encodeWithSelector(
                QuotaGuardSponsorV2.ManagerSubCapReached.selector,
                MANAGER_SUBCAP + ACTIVATION_BUDGET,
                MANAGER_SUBCAP
            )
        );
        vm.prank(quotaManager);
        sponsor.activate(address(uint160(0x2000)));

        // The owner can still raise a real user's budget.
        vm.prank(owner);
        sponsor.setAccount(alice, TX_LIMIT, BUDGET * 2);
        assertEq(sponsor.managerAllocatedWei(), MANAGER_SUBCAP);
    }

    /// M5: an activation never used goes back to the pool; a used one cannot be expired.
    function test_defence_expireReleasesOnlyUnusedManagedAccounts() public {
        vm.prank(quotaManager);
        sponsor.activate(carol);
        uint256 allocated = sponsor.totalAllocatedWei();

        vm.prank(quotaManager);
        sponsor.expireAccount(carol);
        assertEq(sponsor.totalAllocatedWei(), allocated - ACTIVATION_BUDGET);
        assertEq(sponsor.managerAllocatedWei(), 0);
        assertEq(_account(carol).txLimit, 0);
        assertFalse(sponsor.managedAccount(carol));

        vm.expectRevert(QuotaGuardSponsorV2.NotExpirable.selector);
        vm.prank(quotaManager);
        sponsor.expireAccount(alice); // owner-managed

        address dave = makeAddr("dave");
        vm.prank(quotaManager);
        sponsor.activate(dave);
        PaymentContext memory ctx = _ctx(dave, 1);
        ctx.gasLimit = 100_000;
        ctx.payerData = _voucherFor(ctx, issuerKey, 1, _expiry());
        _willPayAs(dave, ctx);
        vm.expectRevert(QuotaGuardSponsorV2.NotExpirable.selector);
        vm.prank(quotaManager);
        sponsor.expireAccount(dave);
    }

    function test_defence_ownerTakingOverAManagedAccountLeavesTheSubCap() public {
        vm.prank(quotaManager);
        sponsor.activate(carol);
        vm.prank(owner);
        sponsor.setAccount(carol, 5, 0.001 ether);
        assertFalse(sponsor.managedAccount(carol));
        assertEq(sponsor.managerAllocatedWei(), 0);
        vm.expectRevert(QuotaGuardSponsorV2.NotExpirable.selector);
        vm.prank(quotaManager);
        sponsor.expireAccount(carol);
    }

    /// M6: everything a stolen manager key can do is bounded by the sub-cap and new accounts.
    function test_defence_stolenManagerKeyCannotTouchPolicyVaultOrQuotas() public {
        vm.startPrank(quotaManager);
        bytes4 unauthorized = Ownable.OwnableUnauthorizedAccount.selector;
        vm.expectRevert(abi.encodeWithSelector(unauthorized, quotaManager));
        sponsor.setAccount(alice, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(unauthorized, quotaManager));
        sponsor.setPoolCap(1 ether);
        vm.expectRevert(abi.encodeWithSelector(unauthorized, quotaManager));
        sponsor.requestVaultWithdrawal();
        vm.expectRevert(abi.encodeWithSelector(unauthorized, quotaManager));
        sponsor.setCallPermission(address(counter), GaslessCounter.pong.selector, true);
        vm.expectRevert(abi.encodeWithSelector(unauthorized, quotaManager));
        sponsor.setQuotaManager(QuotaGuardSponsorV2.Manager(quotaManager, 100, 1 ether, 1 ether));
        vm.expectRevert(QuotaGuardSponsorV2.NotExpirable.selector);
        sponsor.expireAccount(bob);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ F2: no renounce

    /// v1: test_exploit_renounceOwnershipStrandsTheVault
    function test_defence_renounceOwnershipReverts() public {
        vm.expectRevert(QuotaGuardSponsorV2.RenounceDisabled.selector);
        vm.prank(owner);
        sponsor.renounceOwnership();
        assertEq(sponsor.owner(), owner);

        vm.prank(owner);
        sponsor.requestVaultWithdrawal();
        vm.roll(block.number + 256);
        uint256 before = owner.balance;
        vm.prank(owner);
        sponsor.claimVaultWithdrawal(payable(owner));
        assertEq(owner.balance, before + WATER + HEADROOM);
    }

    // ------------------------------------------------------------ F3: vouchers bind the exact action

    /// v1: test_exploit_voucherDoesNotBindArgumentsGasOrFee
    function test_defence_voucherBindsCalldataGasAndFee() public {
        PaymentContext memory ctx = _ctx(alice, 7);

        PaymentContext memory otherArgs = _ctx(alice, 7);
        otherArgs.calls[0].data = abi.encodeCall(GaslessCounter.ping, (999_999));
        otherArgs.payerData = ctx.payerData;
        _expectDenied(alice, otherArgs, QuotaGuardSponsorV2.Reason.VoucherInvalid);

        PaymentContext memory moreGas = _ctx(alice, 7);
        moreGas.gasLimit = MAX_GAS;
        moreGas.payerData = ctx.payerData;
        _expectDenied(alice, moreGas, QuotaGuardSponsorV2.Reason.VoucherInvalid);

        PaymentContext memory higherFee = _ctx(alice, 7);
        higherFee.maxFeePerGas = MAX_FEE;
        higherFee.payerData = ctx.payerData;
        _expectDenied(alice, higherFee, QuotaGuardSponsorV2.Reason.VoucherInvalid);

        assertTrue(_willPayAs(alice, ctx));
        assertEq(_account(alice).spentWei, 100_000 * 1 gwei);
    }

    function testFuzz_defence_voucherRefusesAnyOtherArgument(uint256 value) public {
        vm.assume(value != 1);
        PaymentContext memory ctx = _ctx(alice, 3);
        bytes memory voucher = ctx.payerData;
        ctx.calls[0].data = abi.encodeCall(GaslessCounter.ping, (value));
        ctx.payerData = voucher;
        _expectDenied(alice, ctx, QuotaGuardSponsorV2.Reason.VoucherInvalid);
    }

    /// A voucher signed under the v1 domain (version "1") is refused by v2, even for identical fields.
    function test_defence_voucherDoesNotReplayAcrossVersions() public {
        PaymentContext memory ctx = _ctx(alice, 9);
        bytes memory data = ctx.calls[0].data;
        bytes32 structHash = keccak256(
            abi.encode(
                sponsor.VOUCHER_TYPEHASH(),
                QuotaGuardSponsorV2.Voucher(
                    alice, address(counter), bytes4(data), keccak256(data), 100_000, 1 gwei, 9, _expiry()
                )
            )
        );
        bytes32 v1Domain = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256("QuotaGuardSponsor"),
                keccak256("1"),
                block.chainid,
                address(sponsor)
            )
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(issuerKey, keccak256(abi.encodePacked("\x19\x01", v1Domain, structHash)));
        ctx.payerData = abi.encodePacked(uint256(9), _expiry(), r, s, v);
        _expectDenied(alice, ctx, QuotaGuardSponsorV2.Reason.VoucherInvalid);
    }

    // ------------------------------------------------------------ F5: pool cap within the headroom

    function test_defence_poolCapCannotExceedTheHeadroom() public {
        assertEq(sponsor.maxPoolCap(), HEADROOM);
        vm.expectRevert(
            abi.encodeWithSelector(QuotaGuardSponsorV2.PoolCapAboveHeadroom.selector, HEADROOM + 1, HEADROOM)
        );
        vm.prank(owner);
        sponsor.setPoolCap(HEADROOM + 1);
        vm.prank(owner);
        sponsor.setPoolCap(HEADROOM);
    }

    function test_defence_raisingTheVaultPriceMustKeepThePoolCapBacked() public {
        vm.expectRevert(
            abi.encodeWithSelector(QuotaGuardSponsorV2.PoolCapAboveHeadroom.selector, HEADROOM, 0)
        );
        vm.prank(owner);
        sponsor.setVaultMaxGasPrice(2 gwei); // W doubles to 40 PHRS, above the 20.05 locked
    }

    function test_defence_lowerPoolCapIsAlwaysAllowed() public {
        registryDrain(HEADROOM);
        uint256 allocated = sponsor.totalAllocatedWei();
        vm.prank(owner);
        sponsor.setPoolCap(allocated);
        assertEq(sponsor.poolCapWei(), allocated);
    }

    /// What was already reserved has left (or may leave) the vault, so it counts as headroom used.
    function test_defence_settledFeesDoNotOpenNewHeadroom() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        _willPayAs(alice, ctx);
        uint256 reserved = sponsor.totalReservedWei();
        registryDrain(reserved); // the protocol settles at most the reservation
        assertEq(sponsor.maxPoolCap(), HEADROOM);
        vm.expectRevert();
        vm.prank(owner);
        sponsor.setPoolCap(HEADROOM + reserved);
    }

    /// Whatever the accounts do within their quotas, the vault stays at or above the water level.
    function testFuzz_defence_quotaHoldersCannotSinkTheVault(uint64 gasLimit, uint120 fee, uint8 rounds)
        public
    {
        gasLimit = uint64(bound(gasLimit, 21_000, MAX_GAS));
        fee = uint120(bound(fee, 1, MAX_FEE));
        vm.startPrank(owner);
        sponsor.setPoolCap(HEADROOM);
        sponsor.setAccount(alice, 1000, uint72(HEADROOM - BUDGET));
        vm.stopPrank();
        for (uint256 i = 0; i < bound(rounds, 1, 60); i++) {
            PaymentContext memory ctx =
                _bareCtx(alice, address(counter), abi.encodeCall(GaslessCounter.ping, (1)));
            ctx.gasLimit = gasLimit;
            ctx.maxFeePerGas = fee;
            ctx.payerData = _voucherFor(ctx, issuerKey, i, _expiry());
            (QuotaGuardSponsorV2.Reason reason, uint256 reserved,) = sponsor.preflight(ctx);
            if (reason != QuotaGuardSponsorV2.Reason.None) break;
            _willPayAs(alice, ctx);
            registryDrain(reserved);
        }
        assertGe(registry.lockedBalanceOf(address(sponsor)), WATER);
    }

    function registryDrain(uint256 amount) internal {
        registry.settle(address(sponsor), amount);
    }
}
