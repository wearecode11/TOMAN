// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

library TomanTimelockConfig {
    function noInitialProposers() internal pure returns (address[] memory accounts) {
        accounts = new address[](0);
    }

    function openExecutors() internal pure returns (address[] memory accounts) {
        accounts = new address[](1);
        accounts[0] = address(0);
    }
}

/// @title TomanTimelock
/// @notice TOMAN governance execution delay. Governance actions cannot execute sooner than 72 hours.
contract TomanTimelock is TimelockController {
    uint256 public constant MINIMUM_DELAY = 72 hours;

    error DelayBelowMinimum(uint256 requested, uint256 minimum);

    constructor(address bootstrapAdmin)
        TimelockController(
            MINIMUM_DELAY,
            TomanTimelockConfig.noInitialProposers(),
            TomanTimelockConfig.openExecutors(),
            bootstrapAdmin
        )
    {
        require(bootstrapAdmin != address(0), "ZERO_BOOTSTRAP_ADMIN");
    }

    function updateDelay(uint256 newDelay) public override {
        if (newDelay < MINIMUM_DELAY) revert DelayBelowMinimum(newDelay, MINIMUM_DELAY);
        super.updateDelay(newDelay);
    }
}
