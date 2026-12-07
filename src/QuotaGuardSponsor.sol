// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ERC165} from "@openzeppelin/contracts/utils/introspection/ERC165.sol";

import {Call, ISponsor, PaymentContext} from "./interfaces/ISponsor.sol";
import {ISponsorRegistry} from "./interfaces/ISponsorRegistry.sol";

/// @title QuotaGuardSponsor
/// @author TriplePlay Labs
/// @notice A Pharos contract payer that sponsors gas only for allowlisted calls and only from each
///         account's own reserved quota. Built for native sponsored transactions (type 0x53).
/// @dev Every request is checked in this order: pause, caller binding, chain, call shape, value,
///      target, selector, gas cap, fee cap, voucher, quota (registration, cooldown, count, budget).
///      A rejection reverts with `Denied(reason)`; the node then treats the transaction as invalid and
///      rolls the frame back, so a rejection leaves no state behind. `preflight` returns the same
///      decision without state changes. Acceptance writes the account's counters, which persist even
///      if the transaction body later reverts: an accepted transaction always uses quota.
contract QuotaGuardSponsor is ISponsor, ERC165, Ownable2Step, Pausable, EIP712 {
    /// @notice Why a request was rejected. `None` means accepted.
    enum Reason {
        None,
        Paused,
        SenderMismatch,
        WrongChain,
        NotSingleCall,
        ValueNotAllowed,
        TargetNotAllowed,
        SelectorNotAllowed,
        GasLimitTooHigh,
        FeeTooHigh,
        VoucherMissing,
        VoucherInvalid,
        VoucherExpired,
        VoucherUsed,
        NoQuota,
        CooldownActive,
        TxLimitReached,
        BudgetExceeded
    }

    /// @notice Limits that apply to every sponsored call. Packed in one storage slot.
    struct Policy {
        uint64 maxGasPerCall;
        uint64 cooldownSeconds;
        uint120 maxFeePerGas;
        bool allowValue;
    }

    /// @notice One account's reserved quota and what it has used. Packed in one storage slot, so an
    ///         accepted request costs a single storage write; budgets are capped at 2^72 wei (~4,722 PHRS).
    struct Account {
        uint32 txLimit;
        uint32 txUsed;
        uint40 lastSponsoredAt;
        uint72 budgetWei;
        uint72 spentWei;
    }

    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "SponsorVoucher(address sender,address target,bytes4 selector,uint256 nonce,uint64 expiry)"
    );

    /// @notice payerData layout when vouchers are on: nonce (32) ‖ expiry (8) ‖ signature r ‖ s ‖ v (65).
    uint256 public constant VOUCHER_LENGTH = 105;

    ISponsorRegistry public immutable registry;

    Policy public policy;
    /// @notice Signer of off-chain vouchers. Zero turns vouchers off.
    address public voucherIssuer;
    /// @notice Upper bound for the sum of all account budgets.
    uint256 public poolCapWei;
    /// @notice Sum of all account budgets (reserved quota).
    uint256 public totalAllocatedWei;

    mapping(address target => uint256 selectorCount) public allowedSelectorCount;
    mapping(address target => mapping(bytes4 selector => bool)) public isAllowedCall;
    /// @dev Used voucher nonces as a bitmap: 256 nonces per storage word.
    mapping(address sender => mapping(uint256 word => uint256 bits)) private _usedVoucherBits;
    mapping(address account => Account) private _accounts;

    event Sponsored(
        address indexed sender,
        address indexed target,
        bytes4 indexed selector,
        uint64 txNonce,
        uint256 reservedWei,
        uint32 txUsed,
        uint72 spentWei
    );
    event AccountConfigured(
        address indexed account, uint32 txLimit, uint72 budgetWei, uint256 totalAllocatedWei
    );
    event CallPermissionSet(address indexed target, bytes4 indexed selector, bool allowed);
    event PolicyUpdated(uint64 maxGasPerCall, uint64 cooldownSeconds, uint120 maxFeePerGas, bool allowValue);
    event PoolCapUpdated(uint256 poolCapWei);
    event VoucherIssuerUpdated(address indexed issuer);
    event VaultFunded(uint256 amount, uint256 lockedBalance);
    event VaultWithdrawalRequested(uint256 amount);
    event VaultWithdrawalClaimed(address indexed to, uint256 amount);

    error Denied(Reason reason);
    error AllocationExceedsPoolCap(uint256 totalAllocatedWei, uint256 poolCapWei);
    error BelowUsage();
    error ZeroAddress();
    error OnlyRegistry();
    error NothingLocked();

    constructor(
        address initialOwner,
        ISponsorRegistry registry_,
        address issuer,
        Policy memory policy_,
        uint256 poolCap
    ) Ownable(initialOwner) EIP712("QuotaGuardSponsor", "1") {
        if (address(registry_) == address(0)) revert ZeroAddress();
        registry = registry_;
        _setPolicy(policy_);
        _setVoucherIssuer(issuer);
        _setPoolCap(poolCap);
    }

    // ---------------------------------------------------------------- sponsorship

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external returns (bool willing) {
        (Reason reason, uint256 reservedWei, uint256 voucherNonce) = _evaluate(ctx, msg.sender);
        if (reason != Reason.None) revert Denied(reason);

        // Effects only: willPay makes no external calls. _evaluate guarantees txUsed < txLimit and
        // spentWei + reservedWei <= budgetWei, so neither narrowing below can overflow.
        Account memory account = _accounts[ctx.sender];
        uint32 txUsed = account.txUsed + 1;
        uint72 spentWei = account.spentWei + uint72(reservedWei);
        _accounts[ctx.sender] = Account({
            txLimit: account.txLimit,
            txUsed: txUsed,
            lastSponsoredAt: uint40(block.timestamp),
            budgetWei: account.budgetWei,
            spentWei: spentWei
        });
        if (voucherIssuer != address(0)) {
            _usedVoucherBits[ctx.sender][voucherNonce >> 8] |= uint256(1) << (voucherNonce & 0xff);
        }

        Call calldata call = ctx.calls[0];
        emit Sponsored(ctx.sender, call.to, _selectorOf(call.data), ctx.nonce, reservedWei, txUsed, spentWei);
        return true;
    }

    /// @notice The decision `willPay` would take for this context if the node called it now.
    /// @dev Assumes the protocol's caller binding (caller == ctx.sender). For an exact simulation of a
    ///      specific caller, `eth_call` `willPay` from that address instead.
    function preflight(PaymentContext calldata ctx)
        external
        view
        returns (Reason reason, uint256 reservedWei)
    {
        (reason, reservedWei,) = _evaluate(ctx, ctx.sender);
    }

    /// @notice What a request reserves from the sender's budget: gasLimit × maxFeePerGas.
    /// @dev The worst case the payer can owe, since gasUsed ≤ gasLimit and the effective gas price is at
    ///      most maxFeePerGas. It deliberately ignores block.basefee: nodes run eth_call with a zero base
    ///      fee, so a basefee-dependent reservation would make every off-chain preflight under-reserve.
    ///      The settled fee (gasUsed × effective price) is never above the reservation.
    function reservationOf(PaymentContext calldata ctx) public pure returns (uint256) {
        return uint256(ctx.gasLimit) * ctx.maxFeePerGas;
    }

    function accountOf(address who) external view returns (Account memory) {
        return _accounts[who];
    }

    /// @notice Quota still available to `who`: transactions and wei.
    function remainingOf(address who) external view returns (uint32 txLeft, uint72 weiLeft) {
        Account memory a = _accounts[who];
        txLeft = a.txLimit - a.txUsed;
        weiLeft = a.budgetWei - a.spentWei;
    }

    function voucherUsed(address sender, uint256 nonce) public view returns (bool) {
        return _usedVoucherBits[sender][nonce >> 8] & (uint256(1) << (nonce & 0xff)) != 0;
    }

    /// @notice EIP-712 digest of a voucher, for off-chain signers and tests.
    function voucherDigest(address sender, address target, bytes4 selector, uint256 nonce, uint64 expiry)
        public
        view
        returns (bytes32)
    {
        return
            _hashTypedDataV4(keccak256(abi.encode(VOUCHER_TYPEHASH, sender, target, selector, nonce, expiry)));
    }

    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(ISponsor).interfaceId || super.supportsInterface(interfaceId);
    }

    // ---------------------------------------------------------------- owner: policy

    function setCallPermission(address target, bytes4 selector, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        if (isAllowedCall[target][selector] == allowed) return;
        isAllowedCall[target][selector] = allowed;
        if (allowed) allowedSelectorCount[target] += 1;
        else allowedSelectorCount[target] -= 1;
        emit CallPermissionSet(target, selector, allowed);
    }

    /// @notice Reserve a quota for `who`. Budgets of all accounts together stay within `poolCapWei`.
    /// @dev A limit can be lowered to what is already used (freezing the account) but not below it.
    function setAccount(address who, uint32 txLimit, uint72 budgetWei) external onlyOwner {
        if (who == address(0)) revert ZeroAddress();
        Account storage account = _accounts[who];
        if (txLimit < account.txUsed || budgetWei < account.spentWei) revert BelowUsage();
        uint256 newTotal = totalAllocatedWei - account.budgetWei + budgetWei;
        if (newTotal > poolCapWei) revert AllocationExceedsPoolCap(newTotal, poolCapWei);
        totalAllocatedWei = newTotal;
        account.txLimit = txLimit;
        account.budgetWei = budgetWei;
        emit AccountConfigured(who, txLimit, budgetWei, newTotal);
    }

    function setPolicy(Policy calldata policy_) external onlyOwner {
        _setPolicy(policy_);
    }

    function setPoolCap(uint256 poolCap) external onlyOwner {
        if (poolCap < totalAllocatedWei) revert AllocationExceedsPoolCap(totalAllocatedWei, poolCap);
        _setPoolCap(poolCap);
    }

    function setVoucherIssuer(address issuer) external onlyOwner {
        _setVoucherIssuer(issuer);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------- owner: vault

    /// @notice Lock the attached value in this payer's SponsorRegistry vault.
    function fundVault() external payable onlyOwner {
        registry.lock{value: msg.value}();
        emit VaultFunded(msg.value, registry.lockedBalanceOf(address(this)));
    }

    /// @notice Highest effective gas price the vault will pay. Also sets the water level M × G × P.
    function setVaultMaxGasPrice(uint256 maxGasPrice) external onlyOwner {
        registry.setMaxGasPrice(maxGasPrice);
    }

    /// @notice Start withdrawing the whole vault. Sponsorship stops while a withdrawal is pending.
    function requestVaultWithdrawal() external onlyOwner {
        uint256 locked = registry.lockedBalanceOf(address(this));
        if (locked == 0) revert NothingLocked();
        registry.withdraw(locked);
        emit VaultWithdrawalRequested(locked);
    }

    /// @notice Claim a ready withdrawal and forward it to `to`.
    function claimVaultWithdrawal(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        registry.claim();
        uint256 amount = address(this).balance;
        emit VaultWithdrawalClaimed(to, amount);
        Address.sendValue(to, amount);
    }

    /// @dev Only the registry pays out to this contract (claimed withdrawals).
    receive() external payable {
        if (msg.sender != address(registry)) revert OnlyRegistry();
    }

    // ---------------------------------------------------------------- internals

    function _evaluate(PaymentContext calldata ctx, address caller)
        internal
        view
        returns (Reason reason, uint256 reservedWei, uint256 voucherNonce)
    {
        reason = _checkCall(ctx, caller);
        if (reason != Reason.None) return (reason, 0, 0);

        if (voucherIssuer != address(0)) {
            (reason, voucherNonce) = _checkVoucher(ctx);
            if (reason != Reason.None) return (reason, 0, 0);
        }

        reservedWei = reservationOf(ctx);
        reason = _checkQuota(_accounts[ctx.sender], reservedWei);
        if (reason != Reason.None) return (reason, 0, 0);
    }

    function _checkCall(PaymentContext calldata ctx, address caller) internal view returns (Reason) {
        if (paused()) return Reason.Paused;
        // The node calls willPay with the sender as caller. Anyone else is a direct call made on
        // behalf of someone else, which must never touch that account's quota.
        if (caller != ctx.sender) return Reason.SenderMismatch;
        if (ctx.chainId != block.chainid) return Reason.WrongChain;
        if (ctx.calls.length != 1) return Reason.NotSingleCall;

        Policy memory p = policy;
        Call calldata call = ctx.calls[0];
        if (call.value != 0 && !p.allowValue) return Reason.ValueNotAllowed;
        if (allowedSelectorCount[call.to] == 0) return Reason.TargetNotAllowed;
        if (call.data.length < 4 || !isAllowedCall[call.to][bytes4(call.data[:4])]) {
            return Reason.SelectorNotAllowed;
        }
        if (ctx.gasLimit > p.maxGasPerCall) return Reason.GasLimitTooHigh;
        if (ctx.maxFeePerGas > p.maxFeePerGas) return Reason.FeeTooHigh;
        return Reason.None;
    }

    function _checkVoucher(PaymentContext calldata ctx) internal view returns (Reason, uint256 nonce) {
        bytes calldata data = ctx.payerData;
        if (data.length == 0) return (Reason.VoucherMissing, 0);
        if (data.length != VOUCHER_LENGTH) return (Reason.VoucherInvalid, 0);

        nonce = uint256(bytes32(data[0:32]));
        uint64 expiry = uint64(bytes8(data[32:40]));
        Call calldata call = ctx.calls[0];
        bytes32 digest = voucherDigest(ctx.sender, call.to, bytes4(call.data[:4]), nonce, expiry);
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, data[40:105]);
        if (err != ECDSA.RecoverError.NoError || signer != voucherIssuer) return (Reason.VoucherInvalid, 0);
        if (block.timestamp > expiry) return (Reason.VoucherExpired, 0);
        if (voucherUsed(ctx.sender, nonce)) return (Reason.VoucherUsed, 0);
        return (Reason.None, nonce);
    }

    function _checkQuota(Account memory a, uint256 reservedWei) internal view returns (Reason) {
        if (a.txLimit == 0) return Reason.NoQuota;
        uint256 cooldown = policy.cooldownSeconds;
        if (a.lastSponsoredAt != 0 && block.timestamp < uint256(a.lastSponsoredAt) + cooldown) {
            return Reason.CooldownActive;
        }
        if (a.txUsed >= a.txLimit) return Reason.TxLimitReached;
        if (uint256(a.spentWei) + reservedWei > a.budgetWei) return Reason.BudgetExceeded;
        return Reason.None;
    }

    function _selectorOf(bytes calldata data) internal pure returns (bytes4) {
        return data.length < 4 ? bytes4(0) : bytes4(data[:4]);
    }

    function _setPolicy(Policy memory p) internal {
        policy = p;
        emit PolicyUpdated(p.maxGasPerCall, p.cooldownSeconds, p.maxFeePerGas, p.allowValue);
    }

    function _setPoolCap(uint256 poolCap) internal {
        poolCapWei = poolCap;
        emit PoolCapUpdated(poolCap);
    }

    function _setVoucherIssuer(address issuer) internal {
        voucherIssuer = issuer;
        emit VoucherIssuerUpdated(issuer);
    }
}
