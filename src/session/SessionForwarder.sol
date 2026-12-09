// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title SessionForwarder
/// @author TriplePlay Labs
/// @notice Lets a short-lived session key act for a main account within limits the main account signed
///         once, off chain (EIP-712, no gas). The session key sends the transaction (for example a
///         sponsored 0x53); the forwarder checks the grant and calls the target with the main account
///         appended to the calldata (ERC-2771), so a target that trusts this forwarder credits the main
///         account. The owner keeps an allowlist of targets and functions a grant may reach.
/// @dev A grant binds: the main account, the session key, one target, up to 8 function selectors, an
///      expiry, a transaction cap, a fee cap and a nonce. The EIP-712 domain binds the chain and this
///      contract, so a grant cannot be replayed on another chain or forwarder. Usage is keyed by the
///      grant's digest. The fee cap reserves gasleft() × tx.gasprice when a call starts: the most the
///      rest of the transaction can still cost. A failing target call still counts against the caps.
contract SessionForwarder is EIP712, Ownable2Step {
    struct Grant {
        address account;
        address sessionKey;
        address target;
        bytes4[] selectors;
        uint64 validUntil;
        uint32 maxTxs;
        uint128 maxFeeWei;
        uint256 nonce;
    }

    struct Usage {
        uint32 txs;
        uint128 feeWei;
    }

    enum Check {
        Ok,
        WrongSessionKey,
        Expired,
        Revoked,
        BadGrant,
        DataTooShort,
        TargetNotAllowed,
        SelectorNotGranted,
        TxLimitReached,
        FeeLimitReached,
        BadSignature
    }

    bytes32 public constant GRANT_TYPEHASH = keccak256(
        "Grant(address account,address sessionKey,address target,bytes4[] selectors,uint64 validUntil,uint32 maxTxs,uint128 maxFeeWei,uint256 nonce)"
    );
    uint256 public constant MAX_SELECTORS = 8;

    mapping(bytes32 grantDigest => Usage) public usageOf;
    mapping(address account => mapping(uint256 nonce => bool)) public revokedNonce;
    /// @notice Grants with a nonce below this are revoked ("revoke all").
    mapping(address account => uint256) public minNonce;
    mapping(address target => mapping(bytes4 selector => bool)) public isAllowedCall;

    event Executed(
        bytes32 indexed grantDigest,
        address indexed account,
        address indexed sessionKey,
        address target,
        bytes4 selector,
        bool success,
        uint32 txsUsed,
        uint128 feeWeiUsed
    );
    event Revoked(address indexed account, uint256 nonce);
    event RevokedBelow(address indexed account, uint256 minNonce);
    event CallPermissionSet(address indexed target, bytes4 indexed selector, bool allowed);

    error SessionDenied(Check reason);
    error ZeroAddress();
    error NonceNotHigher();
    error RenounceDisabled();

    constructor(address initialOwner) EIP712("SessionForwarder", "1") Ownable(initialOwner) {}

    // ---------------------------------------------------------------- session calls

    /// @notice Calls `grant.target` with `data ‖ grant.account` if the grant allows it for msg.sender.
    function execute(Grant calldata grant, bytes calldata signature, bytes calldata data)
        external
        returns (bool success, bytes memory result)
    {
        uint256 reserveWei = gasleft() * tx.gasprice;
        bytes32 digest = grantDigest(grant);
        Check c = _check(grant, digest, signature, msg.sender, data, reserveWei);
        if (c != Check.Ok) revert SessionDenied(c);
        Usage memory used = _use(digest, reserveWei);
        (success, result) = grant.target.call(abi.encodePacked(data, grant.account));
        emit Executed(
            digest, grant.account, msg.sender, grant.target, bytes4(data[:4]), success, used.txs, used.feeWei
        );
    }

    /// @notice The decision `execute` would take, for wallets, servers and sponsors (no state change).
    function check(
        Grant calldata grant,
        bytes calldata signature,
        address sessionKey,
        bytes calldata data,
        uint256 reserveWei
    ) external view returns (Check) {
        return _check(grant, grantDigest(grant), signature, sessionKey, data, reserveWei);
    }

    function grantDigest(Grant calldata g) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    GRANT_TYPEHASH,
                    g.account,
                    g.sessionKey,
                    g.target,
                    keccak256(abi.encodePacked(g.selectors)),
                    g.validUntil,
                    g.maxTxs,
                    g.maxFeeWei,
                    g.nonce
                )
            )
        );
    }

    // ---------------------------------------------------------------- revocation (by the main account)

    function revoke(uint256 nonce) external {
        revokedNonce[msg.sender][nonce] = true;
        emit Revoked(msg.sender, nonce);
    }

    /// @notice Revokes every grant of msg.sender with a nonce below `nonce`.
    function revokeBelow(uint256 nonce) external {
        if (nonce <= minNonce[msg.sender]) revert NonceNotHigher();
        minNonce[msg.sender] = nonce;
        emit RevokedBelow(msg.sender, nonce);
    }

    // ---------------------------------------------------------------- owner: reachable calls

    function setCallPermission(address target, bytes4 selector, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        isAllowedCall[target][selector] = allowed;
        emit CallPermissionSet(target, selector, allowed);
    }

    /// @notice Disabled: without an owner nobody could change which calls a grant may reach. Ownership
    ///         moves only with the two-step transfer.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    // ---------------------------------------------------------------- internals

    function _check(
        Grant calldata g,
        bytes32 digest,
        bytes calldata signature,
        address sessionKey,
        bytes calldata data,
        uint256 reserveWei
    ) internal view returns (Check) {
        if (sessionKey != g.sessionKey || sessionKey == address(0)) {
            return Check.WrongSessionKey;
        }
        if (block.timestamp > g.validUntil) return Check.Expired;
        if (g.nonce < minNonce[g.account] || revokedNonce[g.account][g.nonce]) return Check.Revoked;
        if (g.account == address(0) || g.selectors.length == 0 || g.selectors.length > MAX_SELECTORS) {
            return Check.BadGrant;
        }
        if (data.length < 4) return Check.DataTooShort;
        bytes4 selector = bytes4(data[:4]);
        if (!isAllowedCall[g.target][selector]) return Check.TargetNotAllowed;
        if (!_granted(g.selectors, selector)) return Check.SelectorNotGranted;
        Usage memory u = usageOf[digest];
        if (u.txs >= g.maxTxs) return Check.TxLimitReached;
        if (uint256(u.feeWei) + reserveWei > g.maxFeeWei) return Check.FeeLimitReached;
        if (!SignatureChecker.isValidSignatureNowCalldata(g.account, digest, signature)) {
            return Check.BadSignature;
        }
        return Check.Ok;
    }

    /// @dev _check guarantees txs < maxTxs and feeWei + reserveWei <= maxFeeWei (a uint128).
    function _use(bytes32 digest, uint256 reserveWei) private returns (Usage memory used) {
        Usage memory u = usageOf[digest];
        used = Usage({txs: u.txs + 1, feeWei: u.feeWei + uint128(reserveWei)});
        usageOf[digest] = used;
    }

    function _granted(bytes4[] calldata selectors, bytes4 selector) private pure returns (bool) {
        for (uint256 i = 0; i < selectors.length; i++) {
            if (selectors[i] == selector) return true;
        }
        return false;
    }
}
