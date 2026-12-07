// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title GaslessCounter
/// @author TriplePlay Labs
/// @notice Demo target for sponsored transactions. Like the challenge's reference application,
///         `ping` accepts a positive integer and reverts on zero (an application-level revert).
contract GaslessCounter {
    mapping(address caller => uint256 count) public pings;
    uint256 public total;

    event Pinged(address indexed caller, uint256 value, uint256 count);

    error ZeroValue();

    /// @notice Allowlisted in the demo policy.
    function ping(uint256 value) external {
        if (value == 0) revert ZeroValue();
        uint256 count = pings[msg.sender] + 1;
        pings[msg.sender] = count;
        total += 1;
        emit Pinged(msg.sender, value, count);
    }

    /// @notice Same effect as `ping`, but not allowlisted: used to test selector isolation.
    function pong(uint256 value) external {
        if (value == 0) revert ZeroValue();
        total += 1;
        emit Pinged(msg.sender, value, total);
    }
}
