// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {QuotaGuardSponsor} from "../src/QuotaGuardSponsor.sol";
import {GaslessCounter} from "../src/demo/GaslessCounter.sol";
import {PaymentContext} from "../src/interfaces/ISponsor.sol";
import {BaseTest} from "./Base.t.sol";

contract QuotaGuardSponsorFuzzTest is BaseTest {
    /// Any gas limit and fee pair is accepted exactly when it is within the caps and the budget,
    /// and the reservation is gasLimit × maxFeePerGas whatever the base fee.
    function testFuzz_GasAndFeeCaps(uint64 gasLimit, uint120 maxFee, uint120 tip, uint64 baseFee) public {
        vm.fee(bound(baseFee, 0, 5 gwei));
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.gasLimit = gasLimit;
        ctx.maxFeePerGas = maxFee;
        ctx.maxPriorityFeePerGas = tip;

        uint256 reservation = uint256(gasLimit) * maxFee;
        assertEq(sponsor.reservationOf(ctx), reservation);

        QuotaGuardSponsor.Reason expected = QuotaGuardSponsor.Reason.None;
        if (gasLimit > MAX_GAS) expected = QuotaGuardSponsor.Reason.GasLimitTooHigh;
        else if (maxFee > MAX_FEE) expected = QuotaGuardSponsor.Reason.FeeTooHigh;
        else if (reservation > BUDGET) expected = QuotaGuardSponsor.Reason.BudgetExceeded;

        (QuotaGuardSponsor.Reason reason,) = sponsor.preflight(ctx);
        assertEq(uint8(reason), uint8(expected));

        if (expected == QuotaGuardSponsor.Reason.None) {
            assertTrue(_willPayAs(alice, ctx));
            assertEq(_spent(alice), reservation);
        } else {
            _expectDenied(alice, ctx, expected);
            assertEq(_spent(alice), 0);
        }
        assertLe(_spent(alice), BUDGET);
    }

    /// Only the allowlisted (target, selector) pair is ever accepted.
    function testFuzz_OnlyAllowlistedCalls(address target, bytes4 selector, uint256 arg) public {
        vm.prank(owner);
        sponsor.setVoucherIssuer(address(0));
        PaymentContext memory ctx = _bareCtx(alice, target, abi.encodePacked(selector, arg));
        bool allowed = target == address(counter) && selector == GaslessCounter.ping.selector;
        (QuotaGuardSponsor.Reason reason,) = sponsor.preflight(ctx);
        if (allowed) {
            assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.None));
        } else if (target != address(counter)) {
            assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.TargetNotAllowed));
        } else {
            assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.SelectorNotAllowed));
        }
    }

    /// A voucher only works for the sender it was issued to and only when the issuer signed it.
    function testFuzz_VoucherBindsSenderAndIssuer(uint256 signerKey, address sender, uint256 nonce) public {
        signerKey = bound(signerKey, 1, SECP256K1_ORDER - 1);
        vm.assume(sender != alice && sender != address(0));
        bytes memory forA = _voucherSignedBy(
            signerKey, alice, address(counter), GaslessCounter.ping.selector, nonce, _expiry()
        );

        PaymentContext memory ctx = _ctx(alice, nonce);
        ctx.payerData = forA;
        (QuotaGuardSponsor.Reason reason,) = sponsor.preflight(ctx);
        if (signerKey == issuerKey) assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.None));
        else assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.VoucherInvalid));

        // Any other sender presenting A's voucher is rejected, even with its own quota.
        vm.prank(owner);
        sponsor.setAccount(sender, TX_LIMIT, 0);
        ctx.sender = sender;
        (reason,) = sponsor.preflight(ctx);
        assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.VoucherInvalid));
    }

    /// Whoever calls willPay naming someone else as sender is rejected and changes nothing.
    function testFuzz_NoDirectCallOnBehalfOfOthers(address caller, uint8 victimSeed) public {
        address victim = victimSeed % 2 == 0 ? alice : bob;
        vm.assume(caller != victim);
        PaymentContext memory ctx = _ctx(victim, 1);
        _expectDenied(caller, ctx, QuotaGuardSponsor.Reason.SenderMismatch);
        assertEq(_used(victim), 0);
        assertFalse(sponsor.voucherUsed(victim, 1));
    }

    /// Voucher nonces are tracked per sender and per bit: using one never marks another.
    function testFuzz_VoucherBitmapIsExact(uint256 used, uint256 other) public {
        vm.assume(used != other);
        PaymentContext memory ctx = _ctx(alice, used);
        assertTrue(_willPayAs(alice, ctx));
        assertTrue(sponsor.voucherUsed(alice, used));
        assertFalse(sponsor.voucherUsed(alice, other));
        assertFalse(sponsor.voucherUsed(bob, used));
    }

    /// Re-allocating quota never lets the reserved total exceed the pool cap.
    function testFuzz_AllocationsStayWithinPoolCap(uint72 a, uint72 b, uint72 c) public {
        vm.startPrank(owner);
        _tryAllocate(alice, a);
        _tryAllocate(bob, b);
        _tryAllocate(carol, c);
        vm.stopPrank();
        uint256 sum = uint256(sponsor.accountOf(alice).budgetWei) + sponsor.accountOf(bob).budgetWei
            + sponsor.accountOf(carol).budgetWei;
        assertEq(sponsor.totalAllocatedWei(), sum);
        assertLe(sum, sponsor.poolCapWei());
    }

    function _tryAllocate(address who, uint72 budget) internal {
        try sponsor.setAccount(who, TX_LIMIT, budget) {} catch {}
    }
}
