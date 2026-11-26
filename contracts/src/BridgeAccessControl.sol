// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract BridgeAccessControl {
    bytes32 public constant DEFAULT_ADMIN_ROLE = 0x00;

    address public owner;
    mapping(bytes32 => mapping(address => bool)) public hasRole;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender);
    event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender);

    error NotAuthorized(bytes32 role, address account);
    error ZeroAddress();

    constructor(address initialOwner) {
        if (initialOwner == address(0)) revert ZeroAddress();
        owner = initialOwner;
        hasRole[DEFAULT_ADMIN_ROLE][initialOwner] = true;
        emit OwnershipTransferred(address(0), initialOwner);
        emit RoleGranted(DEFAULT_ADMIN_ROLE, initialOwner, msg.sender);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotAuthorized(DEFAULT_ADMIN_ROLE, msg.sender);
        _;
    }

    modifier onlyRole(bytes32 role) {
        if (msg.sender != owner && !hasRole[role][msg.sender]) revert NotAuthorized(role, msg.sender);
        _;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        address previousOwner = owner;
        owner = newOwner;
        hasRole[DEFAULT_ADMIN_ROLE][newOwner] = true;
        emit OwnershipTransferred(previousOwner, newOwner);
        emit RoleGranted(DEFAULT_ADMIN_ROLE, newOwner, msg.sender);
    }

    function grantRole(bytes32 role, address account) external onlyOwner {
        if (account == address(0)) revert ZeroAddress();
        hasRole[role][account] = true;
        emit RoleGranted(role, account, msg.sender);
    }

    function revokeRole(bytes32 role, address account) external onlyOwner {
        hasRole[role][account] = false;
        emit RoleRevoked(role, account, msg.sender);
    }
}
