import type { Address } from 'viem';
import { FUEL_CHAIN_NAME, type FuelChainName } from '../constants/chainName';
import { getFallbackEndpoints } from './ethereumRPCUrl';

type O2BridgeContracts = {
  fastBridge: string;
  assetRegistry: string;
  evm: { messenger: Address; outpost: Address; rpcUrls: string[] }[];
};

// Copied from o2's web app. The mainnet Messenger and Outpost have the same
// address on every chain.
const MAINNET_EVM = {
  messenger: '0x2B1c1E133F832EFB1e168dE6102304B03C4ba653',
  outpost: '0x4D70851bC1C59a27af4a14342cb4CCC96c0ae563',
} as const;

const CONTRACTS: Partial<Record<FuelChainName, () => O2BridgeContracts>> = {
  fuelMainnet: () => ({
    fastBridge:
      '0x12a1cf2d5b5b4eb7ece675b9d84f450fd49dfb969b46687627841a81c4ffb91f',
    assetRegistry:
      '0x91cfcbef2caad02996cdcb5b897222170e85a91cd2db8f23f07ea7d9ca030c19',
    evm: [
      // Ethereum
      { ...MAINNET_EVM, rpcUrls: getFallbackEndpoints() },
      // Base
      {
        ...MAINNET_EVM,
        rpcUrls: [
          'https://mainnet.base.org',
          'https://base-rpc.publicnode.com',
        ],
      },
      // BNB Smart Chain
      {
        ...MAINNET_EVM,
        rpcUrls: [
          'https://bsc-dataseed.bnbchain.org',
          'https://bsc-rpc.publicnode.com',
        ],
      },
      // HyperEVM
      {
        ...MAINNET_EVM,
        rpcUrls: [
          'https://rpc.hyperliquid.xyz/evm',
          'https://hyperliquid.drpc.org',
        ],
      },
    ],
  }),
  fuelTestnet: () => ({
    fastBridge:
      '0xb6dc90cef846b3519a40ffd7bd1d3aec6865aff1214fd4258f96b81bc86f749d',
    assetRegistry:
      '0xabc551b1ada359b1b0769f9af9f7d24b347109085635bee4d8a59d4f3de90e63',
    evm: [
      // Sepolia
      {
        messenger: '0xd297B8f3FA86147314Cb0e95c8A2a21d37e213De',
        outpost: '0x9dD85956653c47Ad645f6d94599f9D8A3E2Ce554',
        rpcUrls: getFallbackEndpoints(),
      },
      // Base Sepolia
      {
        messenger: '0xBCf5723F047efA4a81a002ea10b248f6C2906922',
        outpost: '0xD8543E283412F0C5ff67dBeb1fc4630255158f28',
        rpcUrls: [
          'https://sepolia.base.org',
          'https://base-sepolia-rpc.publicnode.com',
        ],
      },
    ],
  }),
};

/** Undefined on networks where o2 has no bridge. */
export const O2_BRIDGE_CONTRACTS = CONTRACTS[FUEL_CHAIN_NAME]?.();
