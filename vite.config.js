import {bitcoinNetworkPlugin} from './bitcoin-network-server.mjs';
import {futuresEntryCandlesPlugin} from './futures-entry-candles-server.mjs';
import {bitcoinEtfFlowPlugin} from './bitcoin-etf-flow-server.mjs';
import {positionClustersPlugin} from './position-clusters-server.mjs';
import {liquidationComparisonPlugin} from './liquidation-comparison-server.mjs';
import {liquidationMapPlugin} from './liquidation-map-server.mjs';
import {spotCatalogPlugin} from './spot-catalog-server.mjs';
import {liquidityDepthPlugin} from './liquidity-depth-server.mjs';
import {dailyMoversPlugin} from './daily-movers-server.mjs';
import {marketContextPlugin} from './market-context-server.mjs';
import {marketNewsPlugin} from './market-news-server.mjs';
import {liveRestPlugin} from './spot-live-rest-server.mjs';
import { spotNetflowPlugin } from './spot-netflow-server.mjs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { marketApiPlugin } from './market-api.mjs';
import { createIexFlowPlugin } from './alpaca-flow-server.mjs';

export default defineConfig({
  plugins: [positionClustersPlugin(), bitcoinNetworkPlugin(), futuresEntryCandlesPlugin(), spotCatalogPlugin(), bitcoinEtfFlowPlugin(), liquidityDepthPlugin(), liquidationMapPlugin(), liquidationComparisonPlugin(), dailyMoversPlugin(), marketContextPlugin(), marketNewsPlugin(), liveRestPlugin(), spotNetflowPlugin(), react(), marketApiPlugin(), createIexFlowPlugin()],
});
