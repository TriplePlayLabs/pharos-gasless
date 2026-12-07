// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

import {QuotaGuardSponsor} from "../src/QuotaGuardSponsor.sol";
import {GaslessCounter} from "../src/demo/GaslessCounter.sol";
import {Call, ISponsor, PaymentContext} from "../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../src/interfaces/ISponsorRegistry.sol";
import {BaseTest} from "./Base.t.sol";
import {MockSponsorRegistry} from "./mocks/MockSponsorRegistry.sol";

contract QuotaGuardSponsorTest is BaseTest {
    // ------------------------------------------------------------ interface and registry

    function test_InterfaceIdIsWillPaySelector() public pure {
        assertEq(type(ISponsor).interfaceId, bytes4(0x1e0cf379));
        assertEq(ISponsor.willPay.selector, bytes4(0x1e0cf379));
    }

    function test_PassesTheThreeRegistryProbes() public view {
        assertTrue(sponsor.supportsInterface(0x01ffc9a7));
        assertFalse(sponsor.supportsInterface(0xffffffff));
        assertTrue(sponsor.supportsInterface(0x1e0cf379));
        assertTrue(sponsor.supportsInterface(type(IERC165).interfaceId));
    }

    function test_FundVaultLocksThroughTheProbingRegistry() public {
        vm.deal(owner, 5 ether);
        vm.prank(owner);
        sponsor.fundVault{value: 3 ether}();
        assertEq(registry.lockedBalanceOf(address(sponsor)), 3 ether);
    }

    function test_FundVaultIsOwnerOnly() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        sponsor.fundVault{value: 1 ether}();
    }

    function test_VaultMaxGasPriceWithdrawalAndClaim() public {
        vm.deal(owner, 2 ether);
        address payable treasury = payable(makeAddr("treasury"));
        vm.startPrank(owner);
        sponsor.setVaultMaxGasPrice(1 gwei);
        sponsor.fundVault{value: 2 ether}();
        sponsor.requestVaultWithdrawal();
        vm.expectRevert("Withdrawal not ready");
        sponsor.claimVaultWithdrawal(treasury);
        vm.roll(block.number + 256);
        sponsor.claimVaultWithdrawal(treasury);
        vm.stopPrank();
        assertEq(registry.maxGasPriceOf(address(sponsor)), 1 gwei);
        assertEq(treasury.balance, 2 ether);
        assertEq(registry.lockedBalanceOf(address(sponsor)), 0);
    }

    function test_RequestWithdrawalRevertsWhenNothingLocked() public {
        vm.prank(owner);
        vm.expectRevert(QuotaGuardSponsor.NothingLocked.selector);
        sponsor.requestVaultWithdrawal();
    }

    function test_ClaimToZeroAddressReverts() public {
        vm.prank(owner);
        vm.expectRevert(QuotaGuardSponsor.ZeroAddress.selector);
        sponsor.claimVaultWithdrawal(payable(address(0)));
    }

    function test_ReceiveOnlyAcceptsTheRegistry() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(sponsor).call{value: 1}("");
        assertFalse(ok);
    }

    function test_ConstructorRejectsZeroRegistry() public {
        vm.expectRevert(QuotaGuardSponsor.ZeroAddress.selector);
        new QuotaGuardSponsor(owner, ISponsorRegistry(address(0)), issuer, _policy(), POOL_CAP);
    }

    // ------------------------------------------------------------ the accepted path

    function test_AcceptsAllowlistedCallAndChargesOwnQuota() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        uint256 reserved = 100_000 * 1 gwei;

        vm.expectEmit(address(sponsor));
        emit QuotaGuardSponsor.Sponsored(
            alice, address(counter), GaslessCounter.ping.selector, 0, reserved, 1, uint72(reserved)
        );
        assertTrue(_willPayAs(alice, ctx));

        assertEq(_used(alice), 1);
        assertEq(_spent(alice), reserved);
        assertEq(sponsor.accountOf(alice).lastSponsoredAt, block.timestamp);
        assertTrue(sponsor.voucherUsed(alice, 1));
        assertEq(_spent(bob), 0);
        (uint32 txLeft, uint72 weiLeft) = sponsor.remainingOf(alice);
        assertEq(txLeft, TX_LIMIT - 1);
        assertEq(weiLeft, BUDGET - reserved);
    }

    function test_ReturnsCanonicalTrue() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        vm.prank(alice, alice);
        (bool ok, bytes memory ret) = address(sponsor).call(abi.encodeCall(ISponsor.willPay, (ctx)));
        assertTrue(ok);
        assertEq(ret, abi.encode(uint256(1)));
    }

    function test_ReservationIsGasLimitTimesMaxFee() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.maxFeePerGas = 2 gwei;
        ctx.maxPriorityFeePerGas = 0.25 gwei;
        // Independent of the block base fee, so off-chain eth_call preflights see the same number.
        assertEq(sponsor.reservationOf(ctx), 100_000 * 2 gwei);
        vm.fee(0);
        assertEq(sponsor.reservationOf(ctx), 100_000 * 2 gwei);
    }

    function test_ApplicationRevertStillConsumesQuota() public {
        // The node runs willPay, keeps its writes, then runs the body. A reverting body
        // does not undo the accepted authorization.
        PaymentContext memory ctx = _ctx(alice, 7);
        ctx.calls[0].data = abi.encodeCall(GaslessCounter.ping, (0));
        ctx.payerData = _voucher(alice, address(counter), GaslessCounter.ping.selector, 7, _expiry());
        assertTrue(_willPayAs(alice, ctx));

        vm.prank(alice, alice);
        vm.expectRevert(GaslessCounter.ZeroValue.selector);
        counter.ping(0);

        assertEq(_used(alice), 1);
        assertEq(_spent(alice), 100_000 * 1 gwei);
    }

    function test_PreflightMatchesWillPayWithoutWriting() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        (QuotaGuardSponsor.Reason reason, uint256 reserved) = sponsor.preflight(ctx);
        assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.None));
        assertEq(reserved, 100_000 * 1 gwei);
        assertEq(_used(alice), 0);

        (reason,) = sponsor.preflight(_ctx(carol, 1));
        assertEq(uint8(reason), uint8(QuotaGuardSponsor.Reason.NoQuota));
    }

    function test_VouchersCanBeTurnedOff() public {
        vm.prank(owner);
        sponsor.setVoucherIssuer(address(0));
        PaymentContext memory ctx =
            _bareCtx(alice, address(counter), abi.encodeCall(GaslessCounter.ping, (1)));
        assertTrue(_willPayAs(alice, ctx));
        assertTrue(_willPayAs(alice, ctx));
        assertEq(_used(alice), 2);
    }

    function test_ValueAllowedWhenPolicySaysSo() public {
        QuotaGuardSponsor.Policy memory p = _policy();
        p.allowValue = true;
        vm.prank(owner);
        sponsor.setPolicy(p);
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.calls[0].value = 1;
        assertTrue(_willPayAs(alice, ctx));
    }

    // ------------------------------------------------------------ boundary A: identity and call isolation

    function test_RejectsDirectCallOnBehalfOfAnotherSender() public {
        // C calls willPay directly, naming A as sender, with A's own valid voucher.
        _expectDenied(carol, _ctx(alice, 1), QuotaGuardSponsor.Reason.SenderMismatch);
        assertEq(_spent(alice), 0);
    }

    function test_RejectsCReusingAVoucher() public {
        // C copies A's payerData into its own transaction: the voucher is bound to A.
        PaymentContext memory ctx =
            _bareCtx(carol, address(counter), abi.encodeCall(GaslessCounter.ping, (1)));
        ctx.payerData = _voucher(alice, address(counter), GaslessCounter.ping.selector, 1, _expiry());
        _expectDenied(carol, ctx, QuotaGuardSponsor.Reason.VoucherInvalid);
        assertEq(_spent(alice), 0);
        assertFalse(sponsor.voucherUsed(alice, 1));
    }

    function test_RejectsCWithOwnValidVoucherButNoQuota() public {
        _expectDenied(carol, _ctx(carol, 1), QuotaGuardSponsor.Reason.NoQuota);
    }

    function test_RejectsChangedTarget() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.calls[0].to = address(otherApp);
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.TargetNotAllowed);
    }

    function test_RejectsChangedSelector() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.calls[0].data = abi.encodeCall(GaslessCounter.pong, (1));
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.SelectorNotAllowed);
    }

    function test_RejectsVoucherForAnotherSelector() public {
        // Selector allowlisted, but the voucher was issued for ping only.
        vm.prank(owner);
        sponsor.setCallPermission(address(counter), GaslessCounter.pong.selector, true);
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.calls[0].data = abi.encodeCall(GaslessCounter.pong, (1));
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.VoucherInvalid);
    }

    function test_RejectsShortCalldata() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.calls[0].data = hex"aabb";
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.SelectorNotAllowed);
    }

    function test_RejectsNonzeroValue() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.calls[0].value = 1;
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.ValueNotAllowed);
    }

    function test_RejectsGasLimitAboveCap() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.gasLimit = MAX_GAS + 1;
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.GasLimitTooHigh);
    }

    function test_RejectsFeeAboveCap() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.maxFeePerGas = uint256(MAX_FEE) + 1;
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.FeeTooHigh);
    }

    function test_RejectsWrongChain() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.chainId = 1;
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.WrongChain);
    }

    function test_RejectsBatchesAndEmptyCalls() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.calls = new Call[](2);
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.NotSingleCall);
        ctx.calls = new Call[](0);
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.NotSingleCall);
    }

    function test_RejectsWhenPaused() public {
        vm.prank(owner);
        sponsor.pause();
        _expectDenied(alice, _ctx(alice, 1), QuotaGuardSponsor.Reason.Paused);
        vm.prank(owner);
        sponsor.unpause();
        assertTrue(_willPayAs(alice, _ctx(alice, 1)));
    }

    // ------------------------------------------------------------ vouchers

    function test_RejectsMissingVoucher() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.payerData = "";
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.VoucherMissing);
    }

    function test_RejectsMalformedVoucher() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.payerData = hex"01";
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.VoucherInvalid);
    }

    function test_RejectsVoucherFromAnotherSigner() public {
        (, uint256 mallory) = makeAddrAndKey("mallory");
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.payerData =
            _voucherSignedBy(mallory, alice, address(counter), GaslessCounter.ping.selector, 1, _expiry());
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.VoucherInvalid);
    }

    function test_RejectsExpiredVoucher() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        ctx.payerData =
            _voucher(alice, address(counter), GaslessCounter.ping.selector, 1, uint64(block.timestamp));
        vm.warp(block.timestamp + 1);
        _expectDenied(alice, ctx, QuotaGuardSponsor.Reason.VoucherExpired);
    }

    function test_RejectsReplayedVoucher() public {
        assertTrue(_willPayAs(alice, _ctx(alice, 1)));
        _expectDenied(alice, _ctx(alice, 1), QuotaGuardSponsor.Reason.VoucherUsed);
        assertEq(_used(alice), 1);
    }

    // ------------------------------------------------------------ boundary B: quota accounting

    function test_RejectsAfterTxLimit() public {
        vm.prank(owner);
        sponsor.setAccount(alice, 2, BUDGET);
        assertTrue(_willPayAs(alice, _ctx(alice, 1)));
        assertTrue(_willPayAs(alice, _ctx(alice, 2)));
        _expectDenied(alice, _ctx(alice, 3), QuotaGuardSponsor.Reason.TxLimitReached);
    }

    function test_RejectsWhenBudgetWouldBeExceeded() public {
        vm.prank(owner);
        sponsor.setAccount(alice, TX_LIMIT, 150_000 gwei);
        assertTrue(_willPayAs(alice, _ctx(alice, 1))); // 100_000 gwei
        _expectDenied(alice, _ctx(alice, 2), QuotaGuardSponsor.Reason.BudgetExceeded);
        assertEq(_spent(alice), 100_000 gwei);
    }

    function test_CooldownBlocksRapidRequests() public {
        QuotaGuardSponsor.Policy memory p = _policy();
        p.cooldownSeconds = 30;
        vm.prank(owner);
        sponsor.setPolicy(p);
        assertTrue(_willPayAs(alice, _ctx(alice, 1)));
        _expectDenied(alice, _ctx(alice, 2), QuotaGuardSponsor.Reason.CooldownActive);
        vm.warp(block.timestamp + 30);
        assertTrue(_willPayAs(alice, _ctx(alice, 2)));
    }

    function test_AExhaustingItsQuotaLeavesBIntact() public {
        vm.prank(owner);
        sponsor.setAccount(alice, 3, BUDGET);
        for (uint256 i = 1; i <= 3; ++i) {
            assertTrue(_willPayAs(alice, _ctx(alice, i)));
        }
        _expectDenied(alice, _ctx(alice, 4), QuotaGuardSponsor.Reason.TxLimitReached);
        _expectDenied(carol, _ctx(bob, 1), QuotaGuardSponsor.Reason.SenderMismatch);

        assertEq(_used(bob), 0);
        assertTrue(_willPayAs(bob, _ctx(bob, 1)));
        assertEq(_used(bob), 1);
    }

    // ------------------------------------------------------------ owner configuration

    function test_SetAccountTracksReservedTotalWithinPoolCap() public {
        assertEq(sponsor.totalAllocatedWei(), 2 * uint256(BUDGET));
        vm.startPrank(owner);
        sponsor.setAccount(alice, TX_LIMIT, 0.5 ether);
        assertEq(sponsor.totalAllocatedWei(), 0.5 ether + BUDGET);
        vm.expectRevert(
            abi.encodeWithSelector(
                QuotaGuardSponsor.AllocationExceedsPoolCap.selector, 0.5 ether + BUDGET + 0.6 ether, POOL_CAP
            )
        );
        sponsor.setAccount(carol, 1, 0.6 ether);
        vm.stopPrank();
    }

    function test_SetAccountCannotGoBelowUsage() public {
        assertTrue(_willPayAs(alice, _ctx(alice, 1)));
        vm.startPrank(owner);
        vm.expectRevert(QuotaGuardSponsor.BelowUsage.selector);
        sponsor.setAccount(alice, 0, BUDGET);
        vm.expectRevert(QuotaGuardSponsor.BelowUsage.selector);
        sponsor.setAccount(alice, TX_LIMIT, 1);
        // Freezing at current usage is allowed.
        sponsor.setAccount(alice, 1, 100_000 gwei);
        vm.stopPrank();
        _expectDenied(alice, _ctx(alice, 2), QuotaGuardSponsor.Reason.TxLimitReached);
    }

    function test_SetAccountRejectsZeroAddress() public {
        vm.prank(owner);
        vm.expectRevert(QuotaGuardSponsor.ZeroAddress.selector);
        sponsor.setAccount(address(0), 1, 1);
    }

    function test_PoolCapCannotDropBelowAllocations() public {
        vm.startPrank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(
                QuotaGuardSponsor.AllocationExceedsPoolCap.selector, 2 * uint256(BUDGET), 1
            )
        );
        sponsor.setPoolCap(1);
        sponsor.setPoolCap(2 * uint256(BUDGET));
        vm.stopPrank();
        assertEq(sponsor.poolCapWei(), 2 * uint256(BUDGET));
    }

    function test_CallPermissionCountsSelectorsPerTarget() public {
        vm.startPrank(owner);
        sponsor.setCallPermission(address(counter), GaslessCounter.pong.selector, true);
        sponsor.setCallPermission(address(counter), GaslessCounter.pong.selector, true);
        assertEq(sponsor.allowedSelectorCount(address(counter)), 2);
        sponsor.setCallPermission(address(counter), GaslessCounter.pong.selector, false);
        sponsor.setCallPermission(address(counter), GaslessCounter.ping.selector, false);
        assertEq(sponsor.allowedSelectorCount(address(counter)), 0);
        vm.expectRevert(QuotaGuardSponsor.ZeroAddress.selector);
        sponsor.setCallPermission(address(0), GaslessCounter.ping.selector, true);
        vm.stopPrank();
        _expectDenied(alice, _ctx(alice, 1), QuotaGuardSponsor.Reason.TargetNotAllowed);
    }

    function test_ConfigurationIsOwnerOnly() public {
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, carol);
        vm.startPrank(carol);
        vm.expectRevert(unauthorized);
        sponsor.setAccount(carol, 1, 1);
        vm.expectRevert(unauthorized);
        sponsor.setCallPermission(address(counter), GaslessCounter.pong.selector, true);
        vm.expectRevert(unauthorized);
        sponsor.setPolicy(_policy());
        vm.expectRevert(unauthorized);
        sponsor.setPoolCap(0);
        vm.expectRevert(unauthorized);
        sponsor.setVoucherIssuer(carol);
        vm.expectRevert(unauthorized);
        sponsor.pause();
        vm.expectRevert(unauthorized);
        sponsor.setVaultMaxGasPrice(1);
        vm.expectRevert(unauthorized);
        sponsor.requestVaultWithdrawal();
        vm.expectRevert(unauthorized);
        sponsor.claimVaultWithdrawal(payable(carol));
        vm.stopPrank();
    }

    function test_OwnershipTransferIsTwoStep() public {
        vm.prank(owner);
        sponsor.transferOwnership(bob);
        assertEq(sponsor.owner(), owner);
        vm.prank(bob);
        sponsor.acceptOwnership();
        assertEq(sponsor.owner(), bob);
    }

    function test_WillPayGasIsSmallAndBounded() public {
        PaymentContext memory ctx = _ctx(alice, 1);
        vm.prank(alice, alice);
        sponsor.willPay(ctx);
        uint256 cold = vm.lastFrameGas().gasTotalUsed;
        PaymentContext memory next = _ctx(alice, 2);
        vm.prank(alice, alice);
        sponsor.willPay(next);
        uint256 warm = vm.lastFrameGas().gasTotalUsed;
        emit log_named_uint("willPay frame gas, first request", cold);
        emit log_named_uint("willPay frame gas, later request", warm);
        assertLt(cold, 90_000);
        assertLt(warm, 70_000);
    }

    function test_MockRegistryRejectsContractsWithoutTheInterface() public {
        MockSponsorRegistry other = new MockSponsorRegistry();
        vm.deal(address(this), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(MockSponsorRegistry.ProbeFailed.selector, bytes4(0x01ffc9a7)));
        other.lockFor{value: 1}(address(counter));
    }
}
