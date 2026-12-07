// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The subset of the Atlantic SponsorRegistry (0x6971878d08a820dcd2ac83a879752788ade4f6c5) a payer uses.
/// @dev Reconstructed from the deployed implementation's selectors and observed behaviour (README, "Findings").
///      `withdraw` must be called with the full locked balance; `claim` succeeds once the block in
///      `withdrawalOf` is reached (256 blocks after the request on Atlantic).
interface ISponsorRegistry {
    event Locked(address indexed payer, uint256 amount, uint256 newBalance);
    event MaxGasPriceSet(address indexed payer, uint256 maxGasPrice);

    function lock() external payable;
    function lockFor(address payer) external payable;
    function setMaxGasPrice(uint256 maxGasPrice) external;
    function withdraw(uint256 amount) external;
    function claim() external;
    function lockedBalanceOf(address payer) external view returns (uint256);
    function maxGasPriceOf(address payer) external view returns (uint256);
    function withdrawalOf(address payer) external view returns (uint256 amount, uint256 readyBlock);
}
