// The calls the demo prepares for a wallet.
import { encodeFunctionData, type Hex } from 'viem';

import { counterAbi } from '../../cli/lib/abi.ts';

/** GaslessCounter.ping(1), the call the plain demo sponsors. */
export const pingCall = (): Hex => encodeFunctionData({ abi: counterAbi, functionName: 'ping', args: [1n] });
