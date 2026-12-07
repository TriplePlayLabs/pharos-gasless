// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

import {QuotaGuardSponsor} from "../../src/QuotaGuardSponsor.sol";
import {GaslessCounter} from "../../src/demo/GaslessCounter.sol";
import {Call, PaymentContext} from "../../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../../src/interfaces/ISponsorRegistry.sol";
import {MockSponsorRegistry} from "../mocks/MockSponsorRegistry.sol";

/// @notice Drives the sponsor with legitimate requests, impersonation attempts, tampered calls,
///         replayed vouchers, time jumps and owner re-allocations. Ghost variables record what each
///         account's own accepted requests should have used.
contract QuotaHandler is Test {
    QuotaGuardSponsor public immutable sponsor;
    GaslessCounter public immutable counter;
    address public immutable owner;
    uint256 internal immutable issuerKey;
    address[3] public actors; // A, B, C

    mapping(address => uint256) public ghostSpent;
    mapping(address => uint256) public ghostUsed;
    uint256 public acceptedByOthersForB;
    uint256 public accepted;
    uint256 public nextNonce = 1;

    constructor(
        QuotaGuardSponsor sponsor_,
        GaslessCounter counter_,
        address owner_,
        uint256 issuerKey_,
        address[3] memory actors_
    ) {
        sponsor = sponsor_;
        counter = counter_;
        owner = owner_;
        issuerKey = issuerKey_;
        actors = actors_;
    }

    /// A, or B, sends a well-formed request for itself (it may still hit a cap, cooldown or limit).
    function request(uint256 actorSeed, uint64 gasLimit, uint120 maxFee) external {
        gasLimit = uint64(bound(gasLimit, 21_000, 300_000));
        maxFee = uint120(bound(maxFee, 1 gwei, 2 gwei));
        _send(actors[actorSeed % 2], gasLimit, maxFee, 0);
    }

    /// Any actor, including C, sends a tampered request for itself: other selector, other target,
    /// nonzero value or a replayed voucher (tamper 1..4), or an untampered one (0).
    function tamperedRequest(uint256 actorSeed, uint64 gasLimit, uint120 maxFee, uint8 tamper) external {
        _send(actors[actorSeed % 3], gasLimit, maxFee, tamper % 5);
    }

    function _send(address sender, uint64 gasLimit, uint120 maxFee, uint8 tamper) internal {
        PaymentContext memory ctx = _ctx(sender, sender, gasLimit, maxFee, tamper);
        uint256 reservation = sponsor.reservationOf(ctx);
        vm.prank(sender, sender);
        try sponsor.willPay(ctx) returns (bool ok) {
            assertTrue(ok);
            ghostSpent[sender] += reservation;
            ghostUsed[sender] += 1;
            accepted += 1;
        } catch {}
    }

    /// An attacker tries to spend a victim's quota: calling willPay for them, or reusing their voucher.
    function attack(uint256 attackerSeed, uint256 victimSeed, uint64 gasLimit, bool reuseVoucher) external {
        address attacker = actors[attackerSeed % 3];
        address victim = actors[victimSeed % 3];
        if (attacker == victim) return;
        PaymentContext memory ctx = reuseVoucher
            ? _ctx(attacker, victim, gasLimit, 1 gwei, 0)  // attacker's own tx, victim's voucher
            : _ctx(victim, victim, gasLimit, 1 gwei, 0); // victim named as sender, attacker calls
        vm.prank(attacker, attacker);
        try sponsor.willPay(ctx) {
            if (victim == actors[1]) acceptedByOthersForB += 1;
            if (!reuseVoucher) revert("impersonation accepted");
        } catch {}
    }

    function reallocate(uint256 actorSeed, uint32 txLimit, uint72 budget) external {
        address who = actors[actorSeed % 3];
        vm.prank(owner);
        try sponsor.setAccount(who, txLimit, budget) {} catch {}
    }

    function wait(uint32 seconds_) external {
        vm.warp(block.timestamp + bound(seconds_, 0, 2 days));
    }

    function _ctx(address sender, address voucherFor, uint64 gasLimit, uint120 maxFee, uint8 tamper)
        internal
        returns (PaymentContext memory ctx)
    {
        Call[] memory calls = _calls(tamper);
        uint256 nonce = tamper % 5 == 4 ? 1 : nextNonce++; // nonce 1 is replayed
        ctx = PaymentContext({
            chainId: block.chainid,
            sender: sender,
            nonce: 0,
            gasLimit: uint64(bound(gasLimit, 21_000, 330_000)),
            maxFeePerGas: bound(maxFee, 1 gwei, 2.2 gwei),
            maxPriorityFeePerGas: 0,
            calls: calls,
            payerData: _voucher(voucherFor, calls[0], nonce)
        });
    }

    function _calls(uint8 tamper) internal view returns (Call[] memory calls) {
        bytes4 selector = tamper % 5 == 1 ? GaslessCounter.pong.selector : GaslessCounter.ping.selector;
        address target = tamper % 5 == 2 ? address(0xBEEF) : address(counter);
        calls = new Call[](1);
        calls[0] =
            Call({to: target, value: tamper % 5 == 3 ? 1 : 0, data: abi.encodePacked(selector, uint256(1))});
    }

    function _voucher(address voucherFor, Call memory call, uint256 nonce)
        internal
        view
        returns (bytes memory)
    {
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes32 digest = sponsor.voucherDigest(voucherFor, call.to, bytes4(call.data), nonce, expiry);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(issuerKey, digest);
        return abi.encodePacked(nonce, expiry, r, s, v);
    }
}

contract QuotaInvariantTest is Test {
    QuotaGuardSponsor internal sponsor;
    QuotaHandler internal handler;
    address[3] internal actors;

    function setUp() public {
        vm.fee(1 gwei);
        vm.warp(1_796_000_000);
        address owner = makeAddr("owner");
        (address issuer, uint256 issuerKey) = makeAddrAndKey("issuer");
        actors = [makeAddr("A"), makeAddr("B"), makeAddr("C")];

        MockSponsorRegistry registry = new MockSponsorRegistry();
        GaslessCounter counter = new GaslessCounter();
        QuotaGuardSponsor.Policy memory policy = QuotaGuardSponsor.Policy({
            maxGasPerCall: 300_000, cooldownSeconds: 60, maxFeePerGas: 2 gwei, allowValue: false
        });
        sponsor =
            new QuotaGuardSponsor(owner, ISponsorRegistry(address(registry)), issuer, policy, 0.05 ether);

        vm.startPrank(owner);
        sponsor.setCallPermission(address(counter), GaslessCounter.ping.selector, true);
        sponsor.setAccount(actors[0], 10, 0.002 ether);
        sponsor.setAccount(actors[1], 10, 0.002 ether);
        vm.stopPrank();

        handler = new QuotaHandler(sponsor, counter, owner, issuerKey, actors);
        targetContract(address(handler));
    }

    /// Usage never exceeds the allocation, for any account.
    function invariant_UsageWithinAllocation() public view {
        for (uint256 i; i < 3; ++i) {
            QuotaGuardSponsor.Account memory a = sponsor.accountOf(actors[i]);
            assertLe(a.spentWei, a.budgetWei);
            assertLe(a.txUsed, a.txLimit);
        }
    }

    /// Each account's usage is exactly the sum of its own accepted requests: nobody else's activity
    /// (impersonation, voucher reuse, tampered calls) moves it. B's reserved quota is never consumed
    /// by others.
    function invariant_QuotaOnlyMovesByOwnAcceptedRequests() public view {
        for (uint256 i; i < 3; ++i) {
            QuotaGuardSponsor.Account memory a = sponsor.accountOf(actors[i]);
            assertEq(a.spentWei, handler.ghostSpent(actors[i]));
            assertEq(a.txUsed, handler.ghostUsed(actors[i]));
        }
        assertEq(handler.acceptedByOthersForB(), 0);
    }

    /// Reserved quota together never exceeds the pool cap, and the running total is exact.
    function invariant_ReservedTotalWithinPoolCap() public view {
        uint256 sum;
        for (uint256 i; i < 3; ++i) {
            sum += sponsor.accountOf(actors[i]).budgetWei;
        }
        assertEq(sponsor.totalAllocatedWei(), sum);
        assertLe(sum, sponsor.poolCapWei());
    }
}

/// @notice A fixed mixed sequence through the same handler, so the invariants are also checked on a
///         run that is known to contain accepted requests, rejections and attacks.
contract QuotaSequenceTest is QuotaInvariantTest {
    function test_MixedSequenceKeepsInvariants() public {
        handler.request(0, 100_000, 1 gwei); // A accepted
        handler.request(1, 120_000, 1 gwei); // B accepted
        handler.attack(2, 1, 100_000, false); // C calls willPay naming B
        handler.attack(2, 0, 100_000, true); // C reuses A's voucher
        handler.tamperedRequest(0, 100_000, 1 gwei, 1); // A, other selector
        handler.tamperedRequest(0, 100_000, 1 gwei, 4); // A, replayed voucher
        handler.request(0, 100_000, 1 gwei); // A within cooldown: rejected
        handler.wait(61);
        handler.request(0, 100_000, 1 gwei); // A accepted again
        handler.reallocate(0, 2, 0.001 ether); // A frozen at its usage
        handler.wait(61);
        handler.request(0, 100_000, 1 gwei); // A over its tx limit: rejected

        assertEq(handler.accepted(), 3);
        assertEq(sponsor.accountOf(actors[0]).txUsed, 2);
        assertEq(sponsor.accountOf(actors[1]).txUsed, 1);
        assertEq(sponsor.accountOf(actors[2]).txUsed, 0);
        invariant_UsageWithinAllocation();
        invariant_QuotaOnlyMovesByOwnAcceptedRequests();
        invariant_ReservedTotalWithinPoolCap();
    }
}
