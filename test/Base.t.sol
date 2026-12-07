// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

import {QuotaGuardSponsor} from "../src/QuotaGuardSponsor.sol";
import {GaslessCounter} from "../src/demo/GaslessCounter.sol";
import {Call, PaymentContext} from "../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../src/interfaces/ISponsorRegistry.sol";
import {MockSponsorRegistry} from "./mocks/MockSponsorRegistry.sol";

/// @notice Shared fixture: a sponsor with accounts A and B (reserved quota) and C (none).
abstract contract BaseTest is Test {
    uint256 internal constant CHAIN_ID = 688_689;
    uint64 internal constant MAX_GAS = 300_000;
    uint120 internal constant MAX_FEE = 2 gwei;
    uint64 internal constant COOLDOWN = 0;
    uint256 internal constant POOL_CAP = 1 ether;
    uint72 internal constant BUDGET = 0.01 ether;
    uint32 internal constant TX_LIMIT = 20;
    uint256 internal constant BASE_FEE = 1 gwei;

    MockSponsorRegistry internal registry;
    QuotaGuardSponsor internal sponsor;
    GaslessCounter internal counter;
    GaslessCounter internal otherApp;

    address internal owner = makeAddr("owner");
    address internal alice; // Account A
    address internal bob; // Account B
    address internal carol; // Account C
    uint256 internal issuerKey;
    address internal issuer;

    function setUp() public virtual {
        vm.chainId(CHAIN_ID);
        vm.fee(BASE_FEE);
        vm.warp(1_796_000_000);
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        carol = makeAddr("carol");
        (issuer, issuerKey) = makeAddrAndKey("issuer");

        registry = new MockSponsorRegistry();
        counter = new GaslessCounter();
        otherApp = new GaslessCounter();
        sponsor =
            new QuotaGuardSponsor(owner, ISponsorRegistry(address(registry)), issuer, _policy(), POOL_CAP);

        vm.startPrank(owner);
        sponsor.setCallPermission(address(counter), GaslessCounter.ping.selector, true);
        sponsor.setAccount(alice, TX_LIMIT, BUDGET);
        sponsor.setAccount(bob, TX_LIMIT, BUDGET);
        vm.stopPrank();
    }

    function _policy() internal pure returns (QuotaGuardSponsor.Policy memory) {
        return QuotaGuardSponsor.Policy({
            maxGasPerCall: MAX_GAS, cooldownSeconds: COOLDOWN, maxFeePerGas: MAX_FEE, allowValue: false
        });
    }

    /// @dev A context for `counter.ping(1)` with a valid voucher signed for `sender`.
    function _ctx(address sender, uint256 voucherNonce) internal view returns (PaymentContext memory ctx) {
        ctx = _bareCtx(sender, address(counter), abi.encodeCall(GaslessCounter.ping, (1)));
        ctx.payerData =
            _voucher(sender, address(counter), GaslessCounter.ping.selector, voucherNonce, _expiry());
    }

    function _bareCtx(address sender, address target, bytes memory data)
        internal
        pure
        returns (PaymentContext memory ctx)
    {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({to: target, value: 0, data: data});
        ctx = PaymentContext({
            chainId: CHAIN_ID,
            sender: sender,
            nonce: 0,
            gasLimit: 100_000,
            maxFeePerGas: 1 gwei,
            maxPriorityFeePerGas: 0,
            calls: calls,
            payerData: ""
        });
    }

    function _expiry() internal view returns (uint64) {
        return uint64(block.timestamp + 1 hours);
    }

    function _voucher(address sender, address target, bytes4 selector, uint256 nonce, uint64 expiry)
        internal
        view
        returns (bytes memory)
    {
        return _voucherSignedBy(issuerKey, sender, target, selector, nonce, expiry);
    }

    function _voucherSignedBy(
        uint256 key,
        address sender,
        address target,
        bytes4 selector,
        uint256 nonce,
        uint64 expiry
    ) internal view returns (bytes memory) {
        bytes32 digest = sponsor.voucherDigest(sender, target, selector, nonce, expiry);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(nonce, expiry, r, s, v);
    }

    /// @dev Calls willPay the way the node does: the sender is msg.sender and tx.origin.
    function _willPayAs(address caller, PaymentContext memory ctx) internal returns (bool) {
        vm.prank(caller, caller);
        return sponsor.willPay(ctx);
    }

    function _expectDenied(address caller, PaymentContext memory ctx, QuotaGuardSponsor.Reason reason)
        internal
    {
        vm.expectRevert(abi.encodeWithSelector(QuotaGuardSponsor.Denied.selector, reason));
        vm.prank(caller, caller);
        sponsor.willPay(ctx);
    }

    function _spent(address who) internal view returns (uint72) {
        return sponsor.accountOf(who).spentWei;
    }

    function _used(address who) internal view returns (uint32) {
        return sponsor.accountOf(who).txUsed;
    }
}
