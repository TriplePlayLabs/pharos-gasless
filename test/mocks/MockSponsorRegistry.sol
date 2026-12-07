// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ISponsorRegistry} from "../../src/interfaces/ISponsorRegistry.sol";

/// @notice Test double of the Atlantic SponsorRegistry: the proposal's three ERC-165 probes on deposit,
///         full-balance withdrawals and a 256-block claim delay, as observed on Atlantic.
contract MockSponsorRegistry is ISponsorRegistry {
    uint256 public constant WITHDRAW_DELAY_BLOCKS = 256;
    uint256 internal constant PROBE_GAS = 30_000;

    mapping(address => uint256) public override lockedBalanceOf;
    mapping(address => uint256) public override maxGasPriceOf;
    mapping(address => uint256) internal _pendingAmount;
    mapping(address => uint256) internal _readyBlock;

    error ProbeFailed(bytes4 interfaceId);

    function lock() external payable override {
        _lock(msg.sender);
    }

    function lockFor(address payer) external payable override {
        _lock(payer);
    }

    function setMaxGasPrice(uint256 maxGasPrice) external override {
        maxGasPriceOf[msg.sender] = maxGasPrice;
        emit MaxGasPriceSet(msg.sender, maxGasPrice);
    }

    function withdraw(uint256 amount) external override {
        require(amount == lockedBalanceOf[msg.sender], "Withdrawal must be the full balance");
        _pendingAmount[msg.sender] = amount;
        _readyBlock[msg.sender] = block.number + WITHDRAW_DELAY_BLOCKS;
    }

    function claim() external override {
        uint256 amount = _pendingAmount[msg.sender];
        require(amount != 0, "No withdrawal pending");
        require(block.number >= _readyBlock[msg.sender], "Withdrawal not ready");
        _pendingAmount[msg.sender] = 0;
        lockedBalanceOf[msg.sender] -= amount;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
    }

    function withdrawalOf(address payer) external view override returns (uint256 amount, uint256 readyBlock) {
        return (_pendingAmount[payer], _readyBlock[payer]);
    }

    /// @dev Test hook: what block-level settlement does to a payer's locked balance.
    function settle(address payer, uint256 owed) external {
        uint256 locked = lockedBalanceOf[payer];
        lockedBalanceOf[payer] = locked - (owed < locked ? owed : locked);
    }

    function _lock(address payer) internal {
        if (payer.code.length != 0) {
            _probe(payer, 0x01ffc9a7, true);
            _probe(payer, 0xffffffff, false);
            _probe(payer, 0x1e0cf379, true);
        }
        lockedBalanceOf[payer] += msg.value;
        emit Locked(payer, msg.value, lockedBalanceOf[payer]);
    }

    function _probe(address payer, bytes4 interfaceId, bool expected) internal view {
        (bool ok, bytes memory ret) =
            payer.staticcall{gas: PROBE_GAS}(abi.encodeWithSelector(0x01ffc9a7, interfaceId));
        if (!ok || ret.length != 32 || abi.decode(ret, (uint256)) != (expected ? 1 : 0)) {
            revert ProbeFailed(interfaceId);
        }
    }
}
