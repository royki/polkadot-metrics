const express = require('express');
const MetricsManager = require('../metrics/metricsManager');
const ConfigLoader = require('../config/configLoader');
const logger = require('../utils/logger');
const polkadotApi = require('../api/apiInstance');

const router = express.Router();

const CACHE_TTL_MS = 30 * 1000;
let metricsCache = { output: null, timestamp: 0 };

function isPrometheusNumeric(v) {
    if (v === null || v === undefined) return false;
    if (typeof v === 'boolean') return true;
    if (typeof v === 'number') return isFinite(v);
    if (typeof v === 'string') return v.trim() !== '' && isFinite(Number(v));
    return false;
}
const configLoader = new ConfigLoader(process.env.CONFIG_PATH || 'config/config.yaml');
const metricsConfig = configLoader.getMetrics();
const backendType = configLoader.getMetricsBackendType();
const influxConfig = configLoader.getInfluxDbConfig();

const metricsManager = new MetricsManager(backendType, influxConfig);

// Metric name mappings for better clarity
const METRIC_NAME_MAPPINGS = {
    'currentIndex': 'session_current_index',
    'number': 'current_block_number',
};

// Metric descriptions
const METRIC_DESCRIPTIONS = {
    'session_current_index': 'Current session index',
    'current_block_number': 'Current block number of the chain',
    'chain_info': 'Information about the blockchain',
};

// Validate metrics configuration on startup
(async () => {
    try {
        await polkadotApi.connect();
        await polkadotApi.validateMetrics(metricsConfig);
    } catch (error) {
        logger.error(`Failed to validate metrics: ${error.message}`);
    }
})();

// Define metrics dynamically
metricsConfig.forEach(palletConfig => {
    palletConfig.storage_items.forEach(storageItem => {
        const metricName = METRIC_NAME_MAPPINGS[storageItem.name] || storageItem.name;
        metricsManager.defineMetric(metricName, `${palletConfig.pallet}.${storageItem.name}`, ['chain', 'block_number']);
    });
});

router.get('/metrics', async (req, res) => {
    logger.debug('Metrics endpoint hit');

    const now = Date.now();
    if (metricsCache.output && (now - metricsCache.timestamp) < CACHE_TTL_MS) {
        logger.debug('Serving metrics from cache');
        res.set('Content-Type', 'text/plain');
        return res.send(metricsCache.output);
    }

    try {
        const chainName = await polkadotApi.fetchChainName();
        const blockNumber = await polkadotApi.fetchBlockNumber();

        let metricsOutput = '';

        // Node up gauge — emitted first so Prometheus always sees it
        metricsOutput += `# HELP polkadot_node_up Whether the Polkadot node is reachable (1 = up, 0 = down)\n`;
        metricsOutput += `# TYPE polkadot_node_up gauge\n`;
        metricsOutput += `polkadot_node_up{chain="${chainName}"} 1\n\n`;

        // Add chain info metric
        metricsOutput += `# HELP chain_info ${METRIC_DESCRIPTIONS.chain_info}\n`;
        metricsOutput += `# TYPE chain_info gauge\n`;
        metricsOutput += `chain_info{chain="${chainName}"} 1\n\n`;

        for (const palletConfig of metricsConfig) {
            for (const storageItem of palletConfig.storage_items) {
                const params = storageItem.params || [];

                try {
                    const value = await polkadotApi.fetchMetric(
                        palletConfig.pallet,
                        storageItem.name,
                        params
                    );

                    // Skip null/undefined values
                    if (value === null || value === undefined) {
                        logger.warn(`Skipping null/undefined value for ${palletConfig.pallet}.${storageItem.name}`);
                        continue;
                    }

                    // Special handling for bounties to ensure consistent format
                    if (palletConfig.pallet === 'bounties' && storageItem.name === 'bounties') {
                        // Get the base metric name
                        const baseMetric = METRIC_NAME_MAPPINGS[storageItem.name] || storageItem.name;

                        // Add metric information headers
                        metricsOutput += `# HELP ${baseMetric} Bounty data\n`;
                        metricsOutput += `# TYPE ${baseMetric} gauge\n`;

                        // For single bounty or multiple bounties, format consistently
                        if (typeof value === 'object' && value !== null) {
                            // Case 1: It's a single bounty object with direct query
                            if (value.proposer && params.length > 0) {
                                const bountyId = params[0];
                                for (const [prop, propValue] of Object.entries(value)) {
                                    if (isPrometheusNumeric(propValue)) {
                                        metricsOutput += `${baseMetric}_${prop}{chain="${chainName}",bounty_id="${bountyId}"} ${Number(propValue)}\n`;
                                    } else {
                                        logger.debug(`Skipping non-numeric bounty prop "${prop}" for bounty ${bountyId}`);
                                    }
                                }
                            }
                            // Case 2: It's a collection of bounties (no direct bounty ID query)
                            else {
                                const hasNumericKeys = Object.keys(value).some(key => !isNaN(parseInt(key)));

                                if (hasNumericKeys) {
                                    for (const [bountyId, bountyData] of Object.entries(value)) {
                                        if (typeof bountyData === 'object' && bountyData !== null) {
                                            for (const [prop, propValue] of Object.entries(bountyData)) {
                                                if (isPrometheusNumeric(propValue)) {
                                                    metricsOutput += `${baseMetric}_${prop}{chain="${chainName}",bounty_id="${bountyId}"} ${Number(propValue)}\n`;
                                                } else {
                                                    logger.debug(`Skipping non-numeric bounty prop "${prop}" for bounty ${bountyId}`);
                                                }
                                            }
                                        }
                                    }
                                }
                                // Case 3: Single bounty in direct-properties format
                                else if (value.proposer) {
                                    const bountyId = params.length > 0 ? params[0] : "unknown";
                                    for (const [prop, propValue] of Object.entries(value)) {
                                        if (isPrometheusNumeric(propValue)) {
                                            metricsOutput += `${baseMetric}_${prop}{chain="${chainName}",bounty_id="${bountyId}"} ${Number(propValue)}\n`;
                                        } else {
                                            logger.debug(`Skipping non-numeric bounty prop "${prop}" for bounty ${bountyId}`);
                                        }
                                    }
                                }
                            }
                        }

                        metricsOutput += '\n'; // Add spacing after all bounty metrics
                        continue; // Skip the default processing
                    }

                    // Get the mapped metric name or use original if no mapping exists
                    const metricName = METRIC_NAME_MAPPINGS[storageItem.name] || storageItem.name;
                    const description = METRIC_DESCRIPTIONS[metricName] || `${metricName.replace(/_/g, ' ')}`;

                    metricsOutput += `# HELP ${metricName} ${description}\n`;
                    metricsOutput += `# TYPE ${metricName} gauge\n`;

                    if (storageItem.name === 'erasRewardPoints' && value.individual) {
                        const eraType = params.includes('activeEra') ? 'activeEra' : 'currentEra';
                        logger.debug(`Evaluating erasRewardPoints for ${eraType}`);
                        for (const [validator, points] of Object.entries(value.individual)) {
                            metricsOutput += `${metricName}{chain="${chainName}",era="${eraType}",validator="${validator}"} ${points}\n`;
                        }
                    } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
                        try {
                            const entries = Object.entries(value);
                            logger.debug(`Processing object with ${entries.length} entries for ${palletConfig.pallet}.${storageItem.name}`);

                            for (const [paramKey, paramValue] of entries) {
                                if (isPrometheusNumeric(paramValue)) {
                                    metricsOutput += `${metricName}{chain="${chainName}",param="${paramKey}"} ${Number(paramValue)}\n`;
                                } else {
                                    logger.debug(`Skipping non-numeric value for ${metricName} param="${paramKey}"`);
                                }
                            }
                        } catch (err) {
                            logger.error(`Error processing object entries for ${palletConfig.pallet}.${storageItem.name}: ${err.message}`);
                        }
                    } else if (Array.isArray(value)) {
                        logger.debug(`Skipping array value for ${metricName} — arrays are not valid Prometheus sample values`);
                    } else {
                        // Simple scalar value
                        metricsOutput += `${metricName}{chain="${chainName}"} ${value}\n`;
                    }

                    metricsOutput += '\n'; // Add spacing between metrics
                } catch (error) {
                    logger.error(`Error processing metric ${palletConfig.pallet}.${storageItem.name}: ${error.message}`);
                    // Continue with the next metric instead of failing the entire request
                }
            }
        }

        metricsCache = { output: metricsOutput, timestamp: Date.now() };
        res.set('Content-Type', 'text/plain');
        res.send(metricsOutput);
    } catch (error) {
        logger.error(`Error fetching metrics: ${error.message}`);
        const errorOutput =
            `# HELP polkadot_node_up Whether the Polkadot node is reachable (1 = up, 0 = down)\n` +
            `# TYPE polkadot_node_up gauge\n` +
            `polkadot_node_up 0\n`;
        res.set('Content-Type', 'text/plain');
        res.status(503).send(errorOutput);
    }
});

module.exports = router;
