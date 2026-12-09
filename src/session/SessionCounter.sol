// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";

/// @title SessionCounter
/// @author TriplePlay Labs
/// @notice GaslessCounter for session keys: it trusts one SessionForwarder (ERC-2771) and credits
///         `_msgSender()`, which is the main account named in the grant when the call comes through the
///         forwarder, and the caller otherwise.
contract SessionCounter is ERC2771Context {
    mapping(address caller => uint256 count) public pings;
    uint256 public total;

    event Pinged(address indexed caller, uint256 value, uint256 count);

    error ZeroValue();

    constructor(address trustedForwarder_) ERC2771Context(trustedForwarder_) {}

    function ping(uint256 value) external {
        if (value == 0) revert ZeroValue();
        address caller = _msgSender();
        uint256 count = pings[caller] + 1;
        pings[caller] = count;
        total += 1;
        emit Pinged(caller, value, count);
    }
}
