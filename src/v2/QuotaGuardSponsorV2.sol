// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ERC165} from "@openzeppelin/contracts/utils/introspection/ERC165.sol";

import {Call, ISponsor, PaymentContext} from "../interfaces/ISponsor.sol";
import {ISponsorRegistry} from "../interfaces/ISponsorRegistry.sol";
import {SessionForwarder} from "../session/SessionForwarder.sol";

/// @title QuotaGuardSponsorV2
/// @author TriplePlay Labs
/// @notice A Pharos contract payer that sponsors gas only for allowlisted calls and only from an
///         account's own reserved quota. Built for native sponsored transactions (type 0x53).
///         Version 2 of QuotaGuardSponsor, with the fixes from the 9 December 2026 review:
///         - a quota manager that can only create quotas for new accounts, within its own sub-cap, so a
///           public server never needs the owner key and cannot cut or freeze an existing quota;
///         - vouchers bind the exact calldata, gas limit and fee, not only the selector;
///         - the pool cap can never promise more than the vault holds above the water level;
///         - ownership cannot be renounced (that would strand the vault);
///         - optional session keys: a call through the SessionForwarder is charged to the main account
///           that signed the grant.
/// @dev Every request is checked in this order: pause, caller binding, chain, call shape, value, target,
///      selector, gas cap, fee cap, voucher, session grant, quota (registration, cooldown, count, budget).
///      A rejection reverts with `Denied(reason)`. On Pharos Atlantic a 0x53 whose willPay reverts is
///      still included, with status 0, and the SENDER pays its gas; the policy's state is unchanged.
///      `preflight` returns the same decision without state changes, so check it before sending.
///      Acceptance writes the quota holder's counters, which persist even if the transaction body later
///      reverts: an accepted transaction always uses quota.
contract QuotaGuardSponsorV2 is ISponsor, ERC165, Ownable2Step, Pausable, EIP712 {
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
        BudgetExceeded,
        SessionInvalid
    }

    struct Policy {
        uint64 maxGasPerCall;
        uint64 cooldownSeconds;
        uint120 maxFeePerGas;
        bool allowValue;
    }

    struct Account {
        uint32 txLimit;
        uint32 txUsed;
        uint40 lastSponsoredAt;
        uint72 budgetWei;
        uint72 spentWei;
    }

    /// @notice What a voucher binds. All fields are static, so `abi.encode(TYPEHASH, v)` is its EIP-712
    ///         encoding.
    struct Voucher {
        address sender;
        address target;
        bytes4 selector;
        bytes32 callDataHash;
        uint64 gasLimit;
        uint256 maxFeePerGas;
        uint256 nonce;
        uint64 expiry;
    }

    /// @notice What the quota manager may do: create quotas of exactly this size, up to `subCapWei` in all.
    struct Manager {
        address account;
        uint32 txLimit;
        uint72 budgetWei;
        uint256 subCapWei;
    }

    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "SponsorVoucher(address sender,address target,bytes4 selector,bytes32 callDataHash,uint64 gasLimit,uint256 maxFeePerGas,uint256 nonce,uint64 expiry)"
    );
    /// @notice payerData layout when vouchers are on: nonce (32) ‖ expiry (8) ‖ signature r ‖ s ‖ v (65).
    uint256 public constant VOUCHER_LENGTH = 105;
    /// @notice SponsorRegistry water level: a vault must keep MAX_TXS_PER_BLOCK × MAX_GAS_PER_TX × P locked.
    uint256 public constant MAX_TXS_PER_BLOCK = 1000;
    uint256 public constant MAX_GAS_PER_TX = 20_000_000;

    ISponsorRegistry public immutable registry;
    /// @notice The session forwarder whose `execute` calls are charged to the grant's main account. Zero:
    ///         sessions off.
    SessionForwarder public immutable forwarder;

    Policy public policy;
    address public voucherIssuer;
    /// @notice Upper bound for the sum of all budgets. Never more than the vault holds above the water level
    ///         plus what was already reserved (see `maxPoolCap`).
    uint256 public poolCapWei;
    /// @notice Sum of all account budgets (reserved quota).
    uint256 public totalAllocatedWei;
    /// @notice Sum of every accepted request's reservation: an upper bound of what the vault has paid.
    uint256 public totalReservedWei;

    Manager public manager;
    /// @notice Sum of the budgets of accounts the quota manager created and that it still manages.
    uint256 public managerAllocatedWei;
    mapping(address account => bool) public managedAccount;

    mapping(address target => uint256 selectorCount) public allowedSelectorCount;
    mapping(address target => mapping(bytes4 selector => bool)) public isAllowedCall;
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
    /// @notice A session request, charged to `account` (the grant's main account), sent by `sessionKey`.
    event SessionCharged(address indexed account, address indexed sessionKey, uint256 reservedWei);
    event AccountConfigured(
        address indexed account, uint32 txLimit, uint72 budgetWei, uint256 totalAllocatedWei
    );
    event AccountActivated(address indexed account, address indexed by);
    event AccountExpired(address indexed account, uint72 releasedWei);
    event QuotaManagerUpdated(address indexed account, uint32 txLimit, uint72 budgetWei, uint256 subCapWei);
    event CallPermissionSet(address indexed target, bytes4 indexed selector, bool allowed);
    event PolicyUpdated(uint64 maxGasPerCall, uint64 cooldownSeconds, uint120 maxFeePerGas, bool allowValue);
    event PoolCapUpdated(uint256 poolCapWei);
    event VoucherIssuerUpdated(address indexed issuer);
    event VaultFunded(uint256 amount, uint256 lockedBalance);
    event VaultWithdrawalRequested(uint256 amount);
    event VaultWithdrawalClaimed(address indexed to, uint256 amount);

    error Denied(Reason reason);
    error AllocationExceedsPoolCap(uint256 totalAllocatedWei, uint256 poolCapWei);
    error PoolCapAboveHeadroom(uint256 poolCapWei, uint256 maxPoolCapWei);
    error ManagerSubCapReached(uint256 managerAllocatedWei, uint256 subCapWei);
    error BelowUsage();
    error ZeroAddress();
    error OnlyRegistry();
    error NothingLocked();
    error NotQuotaManager();
    error AccountNotNew();
    error NotExpirable();
    error RenounceDisabled();

    modifier onlyQuotaManager() {
        if (msg.sender != manager.account || msg.sender == address(0)) revert NotQuotaManager();
        _;
    }

    /// @dev The pool cap starts at zero: set it with `setPoolCap` once the vault is funded.
    constructor(
        address initialOwner,
        ISponsorRegistry registry_,
        address issuer,
        Policy memory policy_,
        SessionForwarder forwarder_
    ) Ownable(initialOwner) EIP712("QuotaGuardSponsor", "2") {
        if (address(registry_) == address(0)) revert ZeroAddress();
        registry = registry_;
        forwarder = forwarder_;
        _setPolicy(policy_);
        _setVoucherIssuer(issuer);
    }

    // ---------------------------------------------------------------- sponsorship

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external returns (bool willing) {
        (Reason reason, uint256 reservedWei, uint256 voucherNonce, address holder) =
            _evaluate(ctx, msg.sender);
        if (reason != Reason.None) revert Denied(reason);

        // Effects only; the one external call in _evaluate is a view into the immutable forwarder.
        // _evaluate guarantees txUsed < txLimit and spentWei + reservedWei <= budgetWei.
        Account memory account = _accounts[holder];
        uint32 txUsed = account.txUsed + 1;
        uint72 spentWei = account.spentWei + uint72(reservedWei);
        _accounts[holder] = Account({
            txLimit: account.txLimit,
            txUsed: txUsed,
            lastSponsoredAt: uint40(block.timestamp),
            budgetWei: account.budgetWei,
            spentWei: spentWei
        });
        totalReservedWei += reservedWei;
        if (voucherIssuer != address(0)) {
            _usedVoucherBits[ctx.sender][voucherNonce >> 8] |= uint256(1) << (voucherNonce & 0xff);
        }

        Call calldata call = ctx.calls[0];
        emit Sponsored(ctx.sender, call.to, _selectorOf(call.data), ctx.nonce, reservedWei, txUsed, spentWei);
        if (holder != ctx.sender) emit SessionCharged(holder, ctx.sender, reservedWei);
        return true;
    }

    /// @notice The decision `willPay` would take for this context if the node called it now, and whose
    ///         quota it would use.
    function preflight(PaymentContext calldata ctx)
        external
        view
        returns (Reason reason, uint256 reservedWei, address quotaHolder)
    {
        (reason, reservedWei,, quotaHolder) = _evaluate(ctx, ctx.sender);
    }

    /// @notice What a request reserves from the holder's budget: gasLimit × maxFeePerGas.
    function reservationOf(PaymentContext calldata ctx) public pure returns (uint256) {
        return uint256(ctx.gasLimit) * ctx.maxFeePerGas;
    }

    function accountOf(address who) external view returns (Account memory) {
        return _accounts[who];
    }

    function remainingOf(address who) external view returns (uint32 txLeft, uint72 weiLeft) {
        Account memory a = _accounts[who];
        txLeft = a.txLimit - a.txUsed;
        weiLeft = a.budgetWei - a.spentWei;
    }

    function voucherUsed(address sender, uint256 nonce) public view returns (bool) {
        return _usedVoucherBits[sender][nonce >> 8] & (uint256(1) << (nonce & 0xff)) != 0;
    }

    /// @notice EIP-712 digest of a voucher, for off-chain signers and tests.
    function voucherDigest(Voucher memory v) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(VOUCHER_TYPEHASH, v)));
    }

    /// @notice The highest pool cap the vault can back now: locked − water level + already reserved.
    /// @dev Budgets are lifetime, so what the policy can still cost the vault is poolCap − totalReserved.
    ///      That must stay within what is locked above the water level, or honest quota holders could
    ///      push the vault below it and stop all sponsorship (errcode 164).
    function maxPoolCap() public view returns (uint256) {
        uint256 locked = registry.lockedBalanceOf(address(this));
        uint256 water = MAX_TXS_PER_BLOCK * MAX_GAS_PER_TX * registry.maxGasPriceOf(address(this));
        return (locked > water ? locked - water : 0) + totalReservedWei;
    }

    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == type(ISponsor).interfaceId || super.supportsInterface(interfaceId);
    }

    /// @notice Disabled: without an owner the vault could never be withdrawn. Use the two-step transfer.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    // ---------------------------------------------------------------- quota manager

    /// @notice Give the standard quota to an account that has never had one. Cannot touch an existing
    ///         account, and draws from the manager's own sub-cap within the pool cap.
    function activate(address who) external onlyQuotaManager {
        if (who == address(0)) revert ZeroAddress();
        Account memory a = _accounts[who];
        if (a.txLimit != 0 || a.txUsed != 0 || a.budgetWei != 0 || a.spentWei != 0 || a.lastSponsoredAt != 0)
        {
            revert AccountNotNew();
        }
        Manager memory m = manager;
        uint256 managed = managerAllocatedWei + m.budgetWei;
        if (managed > m.subCapWei) revert ManagerSubCapReached(managed, m.subCapWei);
        uint256 newTotal = totalAllocatedWei + m.budgetWei;
        if (newTotal > poolCapWei) revert AllocationExceedsPoolCap(newTotal, poolCapWei);
        managerAllocatedWei = managed;
        totalAllocatedWei = newTotal;
        managedAccount[who] = true;
        _accounts[who] =
            Account({txLimit: m.txLimit, txUsed: 0, lastSponsoredAt: 0, budgetWei: m.budgetWei, spentWei: 0});
        emit AccountActivated(who, msg.sender);
        emit AccountConfigured(who, m.txLimit, m.budgetWei, newTotal);
    }

    /// @notice Release the quota of an account the manager activated and that never sent, so wallets that
    ///         walk away do not fill the pool for good.
    function expireAccount(address who) external onlyQuotaManager {
        Account memory a = _accounts[who];
        if (!managedAccount[who] || a.txUsed != 0 || a.spentWei != 0) revert NotExpirable();
        managerAllocatedWei -= a.budgetWei;
        totalAllocatedWei -= a.budgetWei;
        managedAccount[who] = false;
        delete _accounts[who];
        emit AccountExpired(who, a.budgetWei);
        emit AccountConfigured(who, 0, 0, totalAllocatedWei);
    }

    // ---------------------------------------------------------------- owner: policy

    /// @notice Appoint the quota manager, the quota it gives each new account and its sub-cap. A zero
    ///         account removes the role. Lowering the sub-cap below what it already gave is allowed: it
    ///         only stops further activations.
    function setQuotaManager(Manager calldata m) external onlyOwner {
        manager = m;
        emit QuotaManagerUpdated(m.account, m.txLimit, m.budgetWei, m.subCapWei);
    }

    function setCallPermission(address target, bytes4 selector, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        if (isAllowedCall[target][selector] == allowed) return;
        isAllowedCall[target][selector] = allowed;
        if (allowed) allowedSelectorCount[target] += 1;
        else allowedSelectorCount[target] -= 1;
        emit CallPermissionSet(target, selector, allowed);
    }

    /// @notice Set any account's quota. Budgets of all accounts together stay within `poolCapWei`. An
    ///         account the manager activated becomes owner-managed and leaves the manager's sub-cap.
    function setAccount(address who, uint32 txLimit, uint72 budgetWei) external onlyOwner {
        if (who == address(0)) revert ZeroAddress();
        Account storage account = _accounts[who];
        if (txLimit < account.txUsed || budgetWei < account.spentWei) revert BelowUsage();
        uint256 newTotal = totalAllocatedWei - account.budgetWei + budgetWei;
        if (newTotal > poolCapWei) revert AllocationExceedsPoolCap(newTotal, poolCapWei);
        if (managedAccount[who]) {
            managedAccount[who] = false;
            managerAllocatedWei -= account.budgetWei;
        }
        totalAllocatedWei = newTotal;
        account.txLimit = txLimit;
        account.budgetWei = budgetWei;
        emit AccountConfigured(who, txLimit, budgetWei, newTotal);
    }

    function setPolicy(Policy calldata policy_) external onlyOwner {
        _setPolicy(policy_);
    }

    /// @notice Lowering is always allowed (not below what is allocated); raising only up to `maxPoolCap`.
    function setPoolCap(uint256 poolCap) external onlyOwner {
        if (poolCap < totalAllocatedWei) revert AllocationExceedsPoolCap(totalAllocatedWei, poolCap);
        if (poolCap > poolCapWei) _requireBacked(poolCap);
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

    function fundVault() external payable onlyOwner {
        registry.lock{value: msg.value}();
        emit VaultFunded(msg.value, registry.lockedBalanceOf(address(this)));
    }

    /// @notice Highest effective gas price the vault will pay. It also sets the water level M × G × P, so
    ///         a raise must keep the pool cap backed.
    function setVaultMaxGasPrice(uint256 maxGasPrice) external onlyOwner {
        registry.setMaxGasPrice(maxGasPrice);
        _requireBacked(poolCapWei);
    }

    function requestVaultWithdrawal() external onlyOwner {
        uint256 locked = registry.lockedBalanceOf(address(this));
        if (locked == 0) revert NothingLocked();
        registry.withdraw(locked);
        emit VaultWithdrawalRequested(locked);
    }

    function claimVaultWithdrawal(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        registry.claim();
        uint256 amount = address(this).balance;
        emit VaultWithdrawalClaimed(to, amount);
        Address.sendValue(to, amount);
    }

    receive() external payable {
        if (msg.sender != address(registry)) revert OnlyRegistry();
    }

    // ---------------------------------------------------------------- internals

    function _evaluate(PaymentContext calldata ctx, address caller)
        internal
        view
        returns (Reason reason, uint256 reservedWei, uint256 voucherNonce, address holder)
    {
        reason = _checkCall(ctx, caller);
        if (reason != Reason.None) return (reason, 0, 0, address(0));

        if (voucherIssuer != address(0)) {
            (reason, voucherNonce) = _checkVoucher(ctx);
            if (reason != Reason.None) return (reason, 0, 0, address(0));
        }

        reservedWei = reservationOf(ctx);
        (holder, reason) = _quotaHolder(ctx, reservedWei);
        if (reason != Reason.None) return (reason, 0, 0, address(0));
        reason = _checkQuota(_accounts[holder], reservedWei);
        if (reason != Reason.None) return (reason, 0, 0, address(0));
    }

    function _checkCall(PaymentContext calldata ctx, address caller) internal view returns (Reason) {
        if (paused()) return Reason.Paused;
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
        bytes32 digest = voucherDigest(
            Voucher({
                sender: ctx.sender,
                target: call.to,
                selector: bytes4(call.data[:4]),
                callDataHash: keccak256(call.data),
                gasLimit: ctx.gasLimit,
                maxFeePerGas: ctx.maxFeePerGas,
                nonce: nonce,
                expiry: expiry
            })
        );
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, data[40:105]);
        if (err != ECDSA.RecoverError.NoError || signer != voucherIssuer) return (Reason.VoucherInvalid, 0);
        if (block.timestamp > expiry) return (Reason.VoucherExpired, 0);
        if (voucherUsed(ctx.sender, nonce)) return (Reason.VoucherUsed, 0);
        return (Reason.None, nonce);
    }

    /// @dev A call to `forwarder.execute` is charged to the grant's main account when the inner call is
    ///      allowlisted here too and the forwarder accepts the grant for this sender and this request's full
    ///      reservation. Calldata that does not decode reverts.
    function _quotaHolder(PaymentContext calldata ctx, uint256 reservedWei)
        internal
        view
        returns (address holder, Reason reason)
    {
        Call calldata call = ctx.calls[0];
        if (address(forwarder) == address(0) || call.to != address(forwarder)) {
            return (ctx.sender, Reason.None);
        }
        if (bytes4(call.data[:4]) != SessionForwarder.execute.selector) {
            return (address(0), Reason.SessionInvalid);
        }
        (SessionForwarder.Grant memory grant, bytes memory signature, bytes memory inner) =
            abi.decode(call.data[4:], (SessionForwarder.Grant, bytes, bytes));
        if (inner.length < 4 || !isAllowedCall[grant.target][bytes4(inner)]) {
            return (address(0), Reason.SessionInvalid);
        }
        if (forwarder.check(grant, signature, ctx.sender, inner, reservedWei) != SessionForwarder.Check.Ok) {
            return (address(0), Reason.SessionInvalid);
        }
        return (grant.account, Reason.None);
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

    function _requireBacked(uint256 poolCap) internal view {
        uint256 limit = maxPoolCap();
        if (poolCap > limit) revert PoolCapAboveHeadroom(poolCap, limit);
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
