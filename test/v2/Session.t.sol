// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {GaslessCounter} from "../../src/demo/GaslessCounter.sol";
import {PaymentContext} from "../../src/interfaces/ISponsor.sol";
import {SessionCounter} from "../../src/session/SessionCounter.sol";
import {SessionForwarder} from "../../src/session/SessionForwarder.sol";
import {QuotaGuardSponsorV2} from "../../src/v2/QuotaGuardSponsorV2.sol";
import {BaseV2Test} from "./BaseV2.t.sol";

/// @notice Session keys: the main account signs one grant; the session key sends; the forwarder checks
///         and calls the target with the main account appended; the sponsor charges the main account.
contract SessionTest is BaseV2Test {
    uint256 internal mainKey;
    address internal main;
    uint256 internal sessionKeyPk;
    address internal sessionKey;

    function setUp() public override {
        super.setUp();
        (main, mainKey) = makeAddrAndKey("main");
        (sessionKey, sessionKeyPk) = makeAddrAndKey("session");
        vm.prank(owner);
        sponsor.setAccount(main, TX_LIMIT, BUDGET);
    }

    // ------------------------------------------------------------ helpers

    function _grant() internal view returns (SessionForwarder.Grant memory g) {
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = SessionCounter.ping.selector;
        g = SessionForwarder.Grant({
            account: main,
            sessionKey: sessionKey,
            target: address(sessionCounter),
            selectors: selectors,
            validUntil: uint64(block.timestamp + 1 hours),
            maxTxs: 3,
            maxFeeWei: 0.001 ether,
            nonce: 1
        });
    }

    function _sign(SessionForwarder.Grant memory g, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, forwarder.grantDigest(g));
        return abi.encodePacked(r, s, v);
    }

    function _ping(uint256 value) internal pure returns (bytes memory) {
        return abi.encodeCall(SessionCounter.ping, (value));
    }

    function _exec(SessionForwarder.Grant memory g, bytes memory sig, bytes memory data) internal {
        vm.prank(sessionKey, sessionKey);
        forwarder.execute(g, sig, data);
    }

    function _expectSessionDenied(
        SessionForwarder.Grant memory g,
        bytes memory sig,
        bytes memory data,
        SessionForwarder.Check c
    ) internal {
        vm.expectRevert(abi.encodeWithSelector(SessionForwarder.SessionDenied.selector, c));
        _exec(g, sig, data);
    }

    function _sessionCtx(SessionForwarder.Grant memory g, bytes memory sig, uint256 voucherNonce)
        internal
        view
        returns (PaymentContext memory ctx)
    {
        ctx = _bareCtx(
            sessionKey, address(forwarder), abi.encodeCall(SessionForwarder.execute, (g, sig, _ping(1)))
        );
        ctx.gasLimit = 200_000;
        ctx.payerData = _voucherFor(ctx, issuerKey, voucherNonce, _expiry());
    }

    // ------------------------------------------------------------ forwarder

    function test_sessionCallCreditsTheMainAccount() public {
        SessionForwarder.Grant memory g = _grant();
        _exec(g, _sign(g, mainKey), _ping(5));
        assertEq(sessionCounter.pings(main), 1);
        assertEq(sessionCounter.pings(sessionKey), 0);
        (uint32 txs,) = forwarder.usageOf(forwarder.grantDigest(g));
        assertEq(txs, 1);
    }

    function test_directCallCreditsTheCaller() public {
        vm.prank(carol);
        sessionCounter.ping(1);
        assertEq(sessionCounter.pings(carol), 1);
    }

    function test_defence_replayStopsAtTheTxCap() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        for (uint256 i = 0; i < g.maxTxs; i++) {
            _exec(g, sig, _ping(1));
        }
        _expectSessionDenied(g, sig, _ping(1), SessionForwarder.Check.TxLimitReached);
        assertEq(sessionCounter.pings(main), g.maxTxs);
    }

    function test_defence_feeCapIsReservedUpFront() public {
        SessionForwarder.Grant memory g = _grant();
        g.maxFeeWei = 1;
        bytes memory sig = _sign(g, mainKey);
        vm.txGasPrice(1 gwei);
        _expectSessionDenied(g, sig, _ping(1), SessionForwarder.Check.FeeLimitReached);
    }

    function test_defence_expiredGrant() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        vm.warp(g.validUntil);
        _exec(g, sig, _ping(1)); // inclusive
        vm.warp(g.validUntil + 1);
        _expectSessionDenied(g, sig, _ping(1), SessionForwarder.Check.Expired);
    }

    function test_defence_wrongSelectorOrTarget() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        _expectSessionDenied(
            g, sig, abi.encodeCall(GaslessCounter.pong, (1)), SessionForwarder.Check.TargetNotAllowed
        );
        _expectSessionDenied(g, sig, hex"0102", SessionForwarder.Check.DataTooShort);

        // A selector the forwarder allows but the grant does not name.
        vm.prank(owner);
        forwarder.setCallPermission(address(sessionCounter), bytes4(0xdeadbeef), true);
        _expectSessionDenied(
            g, sig, abi.encodePacked(bytes4(0xdeadbeef)), SessionForwarder.Check.SelectorNotGranted
        );

        // A target the owner never allowed, even if the grant names it.
        g.target = address(counter);
        g.selectors[0] = GaslessCounter.ping.selector;
        _expectSessionDenied(
            g,
            _sign(g, mainKey),
            abi.encodeCall(GaslessCounter.ping, (1)),
            SessionForwarder.Check.TargetNotAllowed
        );
    }

    function test_defence_revokeOneNonce() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        vm.prank(main);
        forwarder.revoke(g.nonce);
        _expectSessionDenied(g, sig, _ping(1), SessionForwarder.Check.Revoked);

        SessionForwarder.Grant memory g2 = _grant();
        g2.nonce = 2;
        _exec(g2, _sign(g2, mainKey), _ping(1));
    }

    function test_defence_revokeAllBelow() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        vm.prank(main);
        forwarder.revokeBelow(10);
        _expectSessionDenied(g, sig, _ping(1), SessionForwarder.Check.Revoked);
        vm.expectRevert(SessionForwarder.NonceNotHigher.selector);
        vm.prank(main);
        forwarder.revokeBelow(10);

        g.nonce = 10;
        _exec(g, _sign(g, mainKey), _ping(1));
    }

    function test_defence_onlyTheAccountRevokesItsGrants() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        vm.prank(sessionKey);
        forwarder.revoke(g.nonce); // revokes the session key's own nonce space, not main's
        _exec(g, sig, _ping(1));
    }

    function test_defence_renounceOwnershipReverts() public {
        vm.expectRevert(SessionForwarder.RenounceDisabled.selector);
        vm.prank(owner);
        forwarder.renounceOwnership();
        assertEq(forwarder.owner(), owner);
    }

    function test_defence_wrongSessionKey() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        vm.expectRevert(
            abi.encodeWithSelector(
                SessionForwarder.SessionDenied.selector, SessionForwarder.Check.WrongSessionKey
            )
        );
        vm.prank(carol);
        forwarder.execute(g, sig, _ping(1));
    }

    function test_defence_signatureFromAnotherKey() public {
        SessionForwarder.Grant memory g = _grant();
        _expectSessionDenied(g, _sign(g, sessionKeyPk), _ping(1), SessionForwarder.Check.BadSignature);
    }

    function test_defence_signatureForAnotherChain() public {
        SessionForwarder.Grant memory g = _grant();
        vm.chainId(1672);
        bytes memory sig = _sign(g, mainKey);
        vm.chainId(CHAIN_ID);
        _expectSessionDenied(g, sig, _ping(1), SessionForwarder.Check.BadSignature);
    }

    function test_defence_signatureForAnotherForwarder() public {
        SessionForwarder other = new SessionForwarder(owner);
        SessionForwarder.Grant memory g = _grant();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(mainKey, other.grantDigest(g));
        _expectSessionDenied(g, abi.encodePacked(r, s, v), _ping(1), SessionForwarder.Check.BadSignature);
    }

    function test_defence_tamperedGrantFieldsBreakTheSignature() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        g.maxTxs = 100;
        _expectSessionDenied(g, sig, _ping(1), SessionForwarder.Check.BadSignature);
    }

    function test_defence_badGrantShape() public {
        SessionForwarder.Grant memory g = _grant();
        g.selectors = new bytes4[](0);
        _expectSessionDenied(g, _sign(g, mainKey), _ping(1), SessionForwarder.Check.BadGrant);
        g.selectors = new bytes4[](9);
        _expectSessionDenied(g, _sign(g, mainKey), _ping(1), SessionForwarder.Check.BadGrant);
    }

    /// A failing target call still counts, so a session key cannot retry for free past the caps.
    function test_failingTargetStillCounts() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        vm.prank(sessionKey, sessionKey);
        (bool ok,) = forwarder.execute(g, sig, _ping(0)); // ZeroValue revert inside
        assertFalse(ok);
        (uint32 txs,) = forwarder.usageOf(forwarder.grantDigest(g));
        assertEq(txs, 1);
    }

    function testFuzz_defence_onlyTheAccountKeySigns(uint256 key) public {
        key = bound(key, 1, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364140);
        vm.assume(key != mainKey);
        SessionForwarder.Grant memory g = _grant();
        _expectSessionDenied(g, _sign(g, key), _ping(1), SessionForwarder.Check.BadSignature);
    }

    function testFuzz_defence_expiryIsExact(uint64 validUntil, uint64 now_) public {
        validUntil = uint64(bound(validUntil, 1_796_000_000, type(uint40).max));
        now_ = uint64(bound(now_, 1_796_000_000, type(uint40).max));
        SessionForwarder.Grant memory g = _grant();
        g.validUntil = validUntil;
        bytes memory sig = _sign(g, mainKey);
        vm.warp(now_);
        SessionForwarder.Check c = forwarder.check(g, sig, sessionKey, _ping(1), 0);
        assertEq(
            uint8(c), uint8(now_ > validUntil ? SessionForwarder.Check.Expired : SessionForwarder.Check.Ok)
        );
    }

    // ------------------------------------------------------------ sponsor policy

    function test_policyChargesTheMainAccount() public {
        SessionForwarder.Grant memory g = _grant();
        PaymentContext memory ctx = _sessionCtx(g, _sign(g, mainKey), 1);
        (QuotaGuardSponsorV2.Reason reason, uint256 reserved, address holder) = sponsor.preflight(ctx);
        assertEq(uint8(reason), 0);
        assertEq(holder, main);

        vm.expectEmit(address(sponsor));
        emit QuotaGuardSponsorV2.SessionCharged(main, sessionKey, reserved);
        assertTrue(_willPayAs(sessionKey, ctx));
        assertEq(_account(main).txUsed, 1);
        assertEq(_account(main).spentWei, reserved);
        assertEq(_account(sessionKey).txUsed, 0);
    }

    function test_defence_policyRefusesAnInvalidGrant() public {
        SessionForwarder.Grant memory g = _grant();
        PaymentContext memory ctx = _sessionCtx(g, _sign(g, sessionKeyPk), 1);
        _expectDenied(sessionKey, ctx, QuotaGuardSponsorV2.Reason.SessionInvalid);
    }

    function test_defence_policyRefusesWhenTheGrantFeeCapIsBelowTheReservation() public {
        SessionForwarder.Grant memory g = _grant();
        g.maxFeeWei = 200_000 * 1 gwei - 1;
        PaymentContext memory ctx = _sessionCtx(g, _sign(g, mainKey), 1);
        _expectDenied(sessionKey, ctx, QuotaGuardSponsorV2.Reason.SessionInvalid);
    }

    function test_defence_policyRefusesAnInnerCallItDoesNotAllow() public {
        vm.prank(owner);
        sponsor.setCallPermission(address(sessionCounter), SessionCounter.ping.selector, false);
        SessionForwarder.Grant memory g = _grant();
        PaymentContext memory ctx = _sessionCtx(g, _sign(g, mainKey), 1);
        _expectDenied(sessionKey, ctx, QuotaGuardSponsorV2.Reason.SessionInvalid);
    }

    function test_defence_policyRefusesOtherForwarderFunctions() public {
        vm.prank(owner);
        sponsor.setCallPermission(address(forwarder), SessionForwarder.revoke.selector, true);
        PaymentContext memory ctx =
            _bareCtx(sessionKey, address(forwarder), abi.encodeCall(SessionForwarder.revoke, (1)));
        ctx.payerData = _voucherFor(ctx, issuerKey, 1, _expiry());
        _expectDenied(sessionKey, ctx, QuotaGuardSponsorV2.Reason.SessionInvalid);
    }

    function test_defence_mainAccountWithoutQuotaIsRefused() public {
        (address nobody, uint256 nobodyKey) = makeAddrAndKey("nobody");
        SessionForwarder.Grant memory g = _grant();
        g.account = nobody;
        PaymentContext memory ctx = _sessionCtx(g, _sign(g, nobodyKey), 1);
        _expectDenied(sessionKey, ctx, QuotaGuardSponsorV2.Reason.NoQuota);
    }

    function test_defence_sessionVoucherIsBoundToTheSessionKey() public {
        SessionForwarder.Grant memory g = _grant();
        PaymentContext memory ctx = _sessionCtx(g, _sign(g, mainKey), 1);
        ctx.sender = carol;
        _expectDenied(carol, ctx, QuotaGuardSponsorV2.Reason.VoucherInvalid);
    }

    /// End to end: sponsor accepts, then the forwarder executes in the same transaction.
    function test_sponsoredSessionCallEndToEnd() public {
        SessionForwarder.Grant memory g = _grant();
        bytes memory sig = _sign(g, mainKey);
        PaymentContext memory ctx = _sessionCtx(g, sig, 1);
        _willPayAs(sessionKey, ctx);
        vm.txGasPrice(1 gwei);
        vm.prank(sessionKey, sessionKey);
        (bool ok,) = address(forwarder).call{gas: ctx.gasLimit}(ctx.calls[0].data);
        assertTrue(ok);
        assertEq(sessionCounter.pings(main), 1);
    }
}
