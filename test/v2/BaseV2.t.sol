// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

import {GaslessCounter} from "../../src/demo/GaslessCounter.sol";
import {Call, PaymentContext} from "../../src/interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../../src/interfaces/ISponsorRegistry.sol";
import {SessionCounter} from "../../src/session/SessionCounter.sol";
import {SessionForwarder} from "../../src/session/SessionForwarder.sol";
import {QuotaGuardSponsorV2} from "../../src/v2/QuotaGuardSponsorV2.sol";
import {MockSponsorRegistry} from "../mocks/MockSponsorRegistry.sol";

/// @notice Shared fixture for version 2: a funded vault 0.05 PHRS above the water level, a quota manager,
///         accounts A and B with quotas, C without, and a session forwarder with its counter.
abstract contract BaseV2Test is Test {
    uint256 internal constant CHAIN_ID = 688_689;
    uint64 internal constant MAX_GAS = 300_000;
    uint120 internal constant MAX_FEE = 2 gwei;
    uint256 internal constant VAULT_PRICE = 1 gwei;
    uint256 internal constant WATER = 1000 * 20_000_000 * VAULT_PRICE; // 20 PHRS
    uint256 internal constant HEADROOM = 0.05 ether;
    uint72 internal constant BUDGET = 0.01 ether;
    uint32 internal constant TX_LIMIT = 20;
    uint32 internal constant ACTIVATION_TXS = 1;
    uint72 internal constant ACTIVATION_BUDGET = 0.00025 ether;
    uint256 internal constant MANAGER_SUBCAP = 0.0025 ether; // ten activations

    MockSponsorRegistry internal registry;
    QuotaGuardSponsorV2 internal sponsor;
    SessionForwarder internal forwarder;
    GaslessCounter internal counter;
    SessionCounter internal sessionCounter;

    address internal owner = makeAddr("owner");
    address internal quotaManager = makeAddr("quotaManager");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    uint256 internal issuerKey;
    address internal issuer;

    function setUp() public virtual {
        vm.chainId(CHAIN_ID);
        vm.fee(1 gwei);
        vm.warp(1_796_000_000);
        (issuer, issuerKey) = makeAddrAndKey("issuer");

        registry = new MockSponsorRegistry();
        counter = new GaslessCounter();
        forwarder = new SessionForwarder(owner);
        sessionCounter = new SessionCounter(address(forwarder));
        sponsor =
            new QuotaGuardSponsorV2(owner, ISponsorRegistry(address(registry)), issuer, _policy(), forwarder);

        vm.deal(owner, 100 ether);
        vm.startPrank(owner);
        sponsor.setVaultMaxGasPrice(VAULT_PRICE);
        sponsor.fundVault{value: WATER + HEADROOM}();
        sponsor.setPoolCap(HEADROOM);
        sponsor.setCallPermission(address(counter), GaslessCounter.ping.selector, true);
        sponsor.setCallPermission(address(forwarder), SessionForwarder.execute.selector, true);
        sponsor.setCallPermission(address(sessionCounter), SessionCounter.ping.selector, true);
        sponsor.setQuotaManager(
            QuotaGuardSponsorV2.Manager({
                account: quotaManager,
                txLimit: ACTIVATION_TXS,
                budgetWei: ACTIVATION_BUDGET,
                subCapWei: MANAGER_SUBCAP
            })
        );
        sponsor.setAccount(alice, TX_LIMIT, BUDGET);
        sponsor.setAccount(bob, TX_LIMIT, BUDGET);
        forwarder.setCallPermission(address(sessionCounter), SessionCounter.ping.selector, true);
        vm.stopPrank();
    }

    function _policy() internal pure returns (QuotaGuardSponsorV2.Policy memory) {
        return QuotaGuardSponsorV2.Policy({
            maxGasPerCall: MAX_GAS, cooldownSeconds: 0, maxFeePerGas: MAX_FEE, allowValue: false
        });
    }

    /// @dev A context for `counter.ping(1)` with a valid voucher signed for `sender`.
    function _ctx(address sender, uint256 nonce) internal view returns (PaymentContext memory ctx) {
        ctx = _bareCtx(sender, address(counter), abi.encodeCall(GaslessCounter.ping, (1)));
        ctx.payerData = _voucherFor(ctx, issuerKey, nonce, _expiry());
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

    /// @dev A voucher for exactly this context (calldata, gas limit and fee).
    function _voucherFor(PaymentContext memory ctx, uint256 key, uint256 nonce, uint64 expiry)
        internal
        view
        returns (bytes memory)
    {
        bytes memory data = ctx.calls[0].data;
        bytes32 digest = sponsor.voucherDigest(
            QuotaGuardSponsorV2.Voucher({
                sender: ctx.sender,
                target: ctx.calls[0].to,
                selector: bytes4(data),
                callDataHash: keccak256(data),
                gasLimit: ctx.gasLimit,
                maxFeePerGas: ctx.maxFeePerGas,
                nonce: nonce,
                expiry: expiry
            })
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(nonce, expiry, r, s, v);
    }

    function _willPayAs(address caller, PaymentContext memory ctx) internal returns (bool) {
        vm.prank(caller, caller);
        return sponsor.willPay(ctx);
    }

    function _expectDenied(address caller, PaymentContext memory ctx, QuotaGuardSponsorV2.Reason reason)
        internal
    {
        vm.expectRevert(abi.encodeWithSelector(QuotaGuardSponsorV2.Denied.selector, reason));
        vm.prank(caller, caller);
        sponsor.willPay(ctx);
    }

    function _account(address who) internal view returns (QuotaGuardSponsorV2.Account memory) {
        return sponsor.accountOf(who);
    }
}
