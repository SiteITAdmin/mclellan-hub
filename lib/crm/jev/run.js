'use strict';

const { openClient } = require('./client');

async function run({ type, state }, open = openClient) {
  let client;
  try {
    client = open();
    const answers = await client.ask(type, [], state);
    const { tokens, cached, warning, model } = client.stats;
    const budget = typeof client.budgetUsed === 'function' ? client.budgetUsed() : null;
    const budgetMeta = budget ? { budgetTokens: budget.tokens, budgetLimit: budget.limit } : {};
    return answers ? { model, answers, tokens, cached, ...budgetMeta } : { error: warning || 'Jev declined the request', ...budgetMeta };
  } catch {
    return { error: 'Jev unavailable on home worker' };
  } finally {
    client?.close();
  }
}

module.exports = { run };
