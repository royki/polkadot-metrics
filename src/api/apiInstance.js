const ConfigLoader = require('../config/configLoader');
const PolkadotAPI = require('./polkadotApi');

const configLoader = new ConfigLoader(process.env.CONFIG_PATH || 'config/config.yaml');

module.exports = new PolkadotAPI(configLoader.getRpcUrl());
