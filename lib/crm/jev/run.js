'use strict';

const { openClient } = require('./client');

async function run({ type, state }, open = openClient) {
  let client;
  try {
    client = open();
    const answers = await client.ask(type, [], state);
    const { tokens, cached, warning, model } = client.stats;
    return answers ? { model, answers, tokens, cached } : { error: warning || 'Jev declined the request' };
  } catch {
    return { error: 'Jev unavailable on home worker' };
  } finally {
    client?.close();
  }
}

module.exports = { run };
