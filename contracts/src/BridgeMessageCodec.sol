// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

library BridgeMessageCodec {
    bytes32 internal constant BRIDGE_DOMAIN = keccak256("MINERVA_BRIDGE_MESSAGE_V1");
    address internal constant NATIVE_MRV_ASSET = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    struct BridgeMessage {
        uint256 sourceChainId;
        uint256 destinationChainId;
        address sourceAsset;
        address destinationAsset;
        address sender;
        address recipient;
        uint256 amount;
        uint256 fee;
        uint256 nonce;
        uint256 deadline;
        bytes32 sourceTxHash;
    }

    function hash(BridgeMessage memory message) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                BRIDGE_DOMAIN,
                message.sourceChainId,
                message.destinationChainId,
                message.sourceAsset,
                message.destinationAsset,
                message.sender,
                message.recipient,
                message.amount,
                message.fee,
                message.nonce,
                message.deadline,
                message.sourceTxHash
            )
        );
    }
}
