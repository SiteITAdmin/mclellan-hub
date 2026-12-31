'use strict';

// Subscription-backed model execution via authenticated CLIs.
// Codex / Claude / Grok authenticate through their own sessions under HOME.
// This module never receives Hub API keys, mail credentials, or DB access.

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { resolveFeatureRunner, MODELS } = require('./feature-runners');

// Legacy per-feature env overrides still honoured for the original five jobs.
const LEGACY_ENV = Object.freeze({
  nakai_daily_briefing: 'NAKAI_DAILY_BRIEFING_RUNNER',
  m365_daily_briefing: 'M365_DAILY_BRIEFING_RUNNER',
  us_block_special_briefing: 'US_BLOCK_BRIEFING_RUNNER',
  nakai_briefing_quality_review: 'NAKAI_BRIEFING_QUALITY_REVIEW_RUNNER',
  cross_entity_synthesis: 'CROSS_ENTITY_SYNTHESIS_RUNNER',
});

// Keep the old export shape for tests that enumerate RUNNERS.
const RUNNERS = Object.freeze(Object.fromEntries(
  Object.entries(LEGACY_ENV).map(([feature, env]) => {
    const cfg = resolveFeatureRunner(feature);
    return [feature, Object.freeze({ env, runner: cfg.runner, model: cfg.model, effort: cfg.effort })];
  }),
));

// Only `agy`: on a Mac, `antigravity` on the PATH can be the editor's launcher.
function agyPath() {
  if (process.env.AGY_CLI_PATH) return process.env.AGY_CLI_PATH;
  const dirs = [...String(process.env.PATH || '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) {
    if (d && fs.existsSync(path.join(d, 'agy'))) return path.join(d, 'agy');
  }
  return null;
}

function cliAvailable(runner) {
  try {
    if (runner === 'antigravity') {
      const p = agyPath();
      return !!p && fs.existsSync(p);
    }
    if (runner === 'claude') {
      const p = process.env.CLAUDE_CLI_PATH
        || (process.platform === 'darwin' && process.env.HOME
          ? path.join(process.env.HOME, '.local', 'bin', 'claude')
          : 'claude');
      return p === 'claude' || fs.existsSync(p);
    }
    if (runner === 'codex') {
      const p = process.env.CODEX_CLI_PATH || 'codex';
      return p === 'codex' || fs.existsSync(p);
    }
    if (runner === 'grok') {
      const p = process.env.GROK_CLI_PATH || path.join(os.homedir(), '.grok', 'bin', 'grok');
      return fs.existsSync(p) || process.platform !== 'darwin';
    }
    if (runner === 'opencode') {
      const p = process.env.OPENCODE_CLI_PATH || 'opencode';
      return p === 'opencode' || fs.existsSync(p);
    }
  } catch (_) {}
  return false;
}

function configuredRunner(feature, { force = false } = {}) {
  const config = resolveFeatureRunner(feature);
  if (!config || config.runner === 'local') return null;

  const legacyEnv = LEGACY_ENV[feature];
  if (legacyEnv) {
    const selected = String(process.env[legacyEnv] || 'auto').trim().toLowerCase();
    if (selected === 'off' || selected === 'false') return null;
    if (!force && selected !== config.runner && !(selected === 'auto' && process.platform === 'darwin')) {
      return null;
    }
  } else if (!force && process.platform !== 'darwin' && process.env.SUBSCRIPTION_AGENT_LOCAL !== '1') {
    // On the VPS the Mac pull-worker owns CLI execution unless explicitly forced.
    return null;
  }

  return {
    feature,
    runner: config.runner,
    model: config.model,
    effort: config.effort,
    timeoutMs: config.timeoutMs,
    maxInputChars: config.maxInputChars,
    maxOutputChars: config.maxOutputChars,
    allowTools: config.allowTools,
    jsonMode: config.jsonMode,
    tier: config.tier,
    fallbackTo: config.fallbackTo || null,
  };
}

function commandFor(config, systemPrompt) {
  if (config.runner === 'claude') {
    // The Mac worker runs from the repo checkout, so a plain `claude --print`
    // loaded the developer workspace into every Hub call: repo CLAUDE.md,
    // auto-memory, plugins, skills and MCP connectors (~61K tokens around a
    // ~3K classifier prompt, measured 12 Oct 2026), plus the personal
    // project permission list. Confine each call to its own prompt.
    // (--bare would also do this but skips the keychain subscription login.)
    const args = [
      '--print',
      '--model', config.model,
      '--effort', config.effort || 'high',
      '--setting-sources', 'user',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--exclude-dynamic-system-prompt-sections',
      '--no-session-persistence',
    ];
    if (config.allowTools) {
      args.push('--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch');
    } else {
      args.push('--tools', '');
    }
    args.push(
      '--permission-mode', 'dontAsk',
      '--system-prompt', systemPrompt,
      '--output-format', 'json',
    );
    return {
      command: process.env.CLAUDE_CLI_PATH
        || (process.platform === 'darwin' && process.env.HOME
          ? path.join(process.env.HOME, '.local', 'bin', 'claude')
          : 'claude'),
      args,
    };
  }
  if (config.runner === 'codex') {
    return {
      command: process.env.CODEX_CLI_PATH || 'codex',
      args: [
        ...(config.allowTools ? ['--search'] : []),
        'exec',
        '--model', config.model,
        '--config', `model_reasoning_effort=${config.effort || 'medium'}`,
        // Same reason as the Claude confinement above: the repo AGENTS.md is
        // developer guidance, not part of any Hub prompt.
        '--config', 'project_doc_max_bytes=0',
        ...(config.allowTools ? [] : ['--config', 'web_search="disabled"']),
        '--sandbox', 'read-only',
        '--ephemeral',
        '--skip-git-repo-check',
        '--ignore-user-config',
        // JSONL events: the answer arrives as agent_message items and the
        // token counts as turn.completed usage (plain mode prints only a total
        // to stderr). textFromOutput still accepts plain text.
        '--json',
        '-',
      ],
    };
  }
  if (config.runner === 'grok') {
    // Grok CLI headless mode is `-p/--single <PROMPT>` (not --print).
    // Prompt text is filled in by runSubscriptionText via args — not stdin.
    //
    // Grok always narrates its intent before answering ("I'll classify this
    // against the Hub taxonomy…") and that narration consumes turns, so a cap
    // of 2 failed every structured call with "Max turns reached" once Luna and
    // Terra moved here. Measured on real classifier and triage prompts: 2 and 4
    // fail, 8 succeeds in 8-18s. --no-plan does not suppress the narration and
    // --json-schema hits the same cap, so the cap is the thing to raise;
    // extractJsonCandidate already slices the object out of the preamble.
    const args = [
      '--single', '__PROMPT__',
      '--model', config.model,
      '--sandbox', 'off',
      '--output-format', 'json',
      '--tools', config.allowTools ? 'web_search,web_fetch' : '',
      '--no-subagents',
      '--permission-mode', 'dontAsk',
      '--max-turns', config.allowTools ? '12' : '8',
    ];
    // Research features may use controlled web search; everything else is tool-disabled.
    if (!config.allowTools) {
      args.push('--disable-web-search', '--disallowed-tools', 'Shell,Bash,Edit,Write,MultiEdit,CallMcpTool,GetMcpTools,FetchMcpResource,ListMcpResources');
    } else {
      args.push('--disallowed-tools', 'Shell,Bash,Edit,Write,MultiEdit,CallMcpTool,GetMcpTools,FetchMcpResource,ListMcpResources');
    }
    const grokDefault = path.join(os.homedir(), '.grok', 'bin', 'grok');
    return {
      command: process.env.GROK_CLI_PATH || (fs.existsSync(grokDefault) ? grokDefault : 'grok'),
      args,
      promptArg: true,
    };
  }
  if (config.runner === 'antigravity') {
    // The prompt goes in on stdin as one stream-json message: a --print argument
    // would hit Linux's 128 KB limit on a single argument. Plan mode blocks tools;
    // the call also runs in an empty folder (runWithConfig).
    return {
      command: agyPath() || 'agy',
      args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', config.model,
        '--effort', config.effort || 'high', '--mode', 'plan', '--disable-slash-commands'],
    };
  }
  if (config.runner === 'opencode') {
    // OpenCode free-tier lane (opencode/deepseek-v4-flash-free). Same binary
    // that serves the T3/opencode session plane. `--format json` emits NDJSON
    // events to stdout; textFromOutput extracts the assistant text parts.
    // The prompt travels as a single positional message, so no shell leakage.
    const args = ['run', '-m', `opencode/${config.model}`, '--format', 'json', '__PROMPT__'];
    return {
      command: process.env.OPENCODE_CLI_PATH || 'opencode',
      args,
      promptArg: true,
    };
  }
  throw new Error(`Unsupported local subscription runner: ${config.runner}`);
}

function jsonLines(text) {
  return String(text || '').split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

// `codex exec --json` events. A plain-text answer that happens to be JSON has
// no event type, so it is not mistaken for an event stream.
function codexEvents(text) {
  return jsonLines(text).filter(e => typeof e?.type === 'string' && /^(?:(?:thread|turn|item)\.[a-z_.]+|error)$/.test(e.type));
}

function codexFailure(events) {
  for (const type of ['turn.failed', 'error']) {
    const failure = events.findLast(event => {
      const message = event.error?.message || event.message;
      return event.type === type && typeof message === 'string' && message.trim();
    });
    if (failure) return (failure.error?.message || failure.message).trim();
  }
  return '';
}

// The CLI's final result object: one JSON document, or the last `result` line of a stream.
function resultObject(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (_) { /* stream */ }
  return jsonLines(text).filter(row => row?.type === 'result').at(-1) || null;
}

const count = n => (Number.isFinite(Number(n)) && Number(n) >= 0 ? Math.round(Number(n)) : 0);

// The model that answered, by the id the CLI reports (claude-sonnet-5-5, not
// the "sonnet" alias the Hub asked for), and the tokens it used. Input counts
// include cached input, matching how T3 records turns. Never throws: a CLI that
// reports nothing still yields the configured model with usage null.
function runInfoFromOutput(config, stdout) {
  const text = String(stdout || '').trim();
  const info = { modelId: config.model || null, usage: null };
  try {
    if (config.runner === 'codex') {
      const turns = codexEvents(text).filter(e => e.type === 'turn.completed' && e.usage);
      if (turns.length) {
        const sum = key => turns.reduce((s, e) => s + count(e.usage[key]), 0);
        info.usage = {
          inputTokens: sum('input_tokens'),
          cachedInputTokens: sum('cached_input_tokens'),
          outputTokens: sum('output_tokens'),
          reasoningTokens: sum('reasoning_output_tokens'),
        };
      }
      return info;
    }
    if (config.runner === 'claude' || config.runner === 'grok') {
      const result = resultObject(text);
      if (!result) return info;
      const byModel = Object.entries(result.modelUsage || {})
        .sort((a, b) => count(b[1]?.outputTokens) - count(a[1]?.outputTokens));
      const init = jsonLines(text).find(row => row?.type === 'system' && typeof row.model === 'string');
      info.modelId = byModel[0]?.[0] || init?.model || info.modelId;
      const u = result.usage;
      if (u && typeof u === 'object') {
        const cacheRead = count(u.cache_read_input_tokens ?? u.cacheReadTokens);
        const cacheWrite = count(u.cache_creation_input_tokens ?? u.cacheWriteTokens);
        info.usage = {
          inputTokens: count(u.input_tokens ?? u.inputTokens) + cacheRead + cacheWrite,
          cachedInputTokens: cacheRead,
          outputTokens: count(u.output_tokens ?? u.outputTokens),
          reasoningTokens: count(u.output_tokens_details?.thinking_tokens ?? u.reasoning_tokens ?? u.reasoningTokens),
        };
      }
      return info;
    }
    if (config.runner === 'antigravity') {
      const result = jsonLines(text).filter(row => row?.event === 'result').at(-1)?.result;
      if (typeof result?.model === 'string' && result.model) info.modelId = result.model;
      return info;
    }
  } catch (_) {
    // Telemetry only; the answer has already been accepted.
  }
  return info;
}

function textFromOutput(config, stdout) {
  const text = String(stdout || '').trim();
  if (!text) return text;
  if (config.runner === 'codex') {
    const events = codexEvents(text);
    if (!events.length) return text;
    const messages = events.filter(e => e.type === 'item.completed' && e.item?.type === 'agent_message')
      .map(e => String(e.item.text || ''));
    if (!messages.length) {
      if (events.some(e => e.type === 'turn.failed' || e.type === 'error')) {
        throw new Error(`Codex did not finish: ${codexFailure(events) || 'error'}`);
      }
      return '';
    }
    return messages.at(-1).trim();
  }
  if (config.runner === 'claude') {
    let parsed;
    try { parsed = JSON.parse(text); } catch (_) {
      parsed = text.split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(row => row?.type === 'result').at(-1);
    }
    if (parsed?.is_error) throw new Error(String(parsed.result || parsed.errors?.join('; ') || 'Claude could not read the input'));
    return parsed ? String(parsed.result || parsed.text || '').trim() : text;
  }
  if (config.runner === 'grok') {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return text; }
    if (typeof parsed === 'string') return parsed;
    if (parsed.is_error || (parsed.stopReason && parsed.stopReason !== 'end_turn')) {
      throw new Error(`Grok did not finish: ${parsed.stopReason || parsed.error || 'error'}`);
    }
    return String(parsed.result || parsed.text || parsed.content || '').trim();
  }
  if (config.runner === 'antigravity') {
    const result = text.split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(row => row?.event === 'result').at(-1)?.result;
    if (!result) throw new Error('Antigravity returned no result');
    if (result.status !== 'SUCCESS') throw new Error(`Antigravity did not finish: ${result.status || 'unknown'} ${result.error || result.finished_reason || ''}`.trim());
    // A blocked tool still reports SUCCESS, with an empty or half answer.
    if (result.denied_actions?.length) throw new Error('Antigravity tried to use a tool, which the Hub blocks');
    const answer = String(result.response || '').trim();
    if (!answer) throw new Error('Antigravity returned an empty answer');
    return answer;
  }
  if (config.runner === 'opencode') {
    // `--format json` streams one JSON object per line. Collect the assistant
    // text parts (step-start/config events and the final step-finish envelope
    // are dropped). Keeps the answer even when the free tier narrates first.
    const parts = [];
    for (const line of String(text).split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event?.part?.type === 'text' && typeof event.part.text === 'string') {
          parts.push(event.part.text);
        }
      } catch (_) { /* not an event line */ }
    }
    if (parts.length) return parts.join('\n').trim();
    return text;
  }
  return text;
}

function sanitisedEnv() {
  // Never hand the Hub's API keys, worker tokens, or mail credentials to a model CLI.
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    LANG: process.env.LANG || 'en_US.UTF-8',
    TERM: process.env.TERM || 'dumb',
  };
}

function runProcess({ command, args, input, timeoutMs, cwd, runner }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
      env: sanitisedEnv(),
    });
    let stdout = ''; let stderr = ''; let timedOut = false;
    child.stdin.on('error', err => { stderr += `stdin: ${err.message}\n`; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      // Bound memory on runaway outputs.
      if (stdout.length > 2_000_000) {
        timedOut = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`local subscription runner timed out or overflowed after ${timeoutMs}ms`));
      if (code !== 0) {
        // Codex can send API failures as JSONL while stderr contains only CLI warnings.
        const codexError = runner === 'codex' ? codexFailure(codexEvents(stdout)) : '';
        const result = codexError ? null : jsonLines(stdout).findLast(row => row?.type === 'result' || row?.is_error);
        const resultError = result ? [result.api_error, result.result, ...(result.errors || [])].filter(Boolean).join(': ') : '';
        const detail = ((codexError || resultError).slice(0, 600) || stderr.trim() || stdout.slice(-800)).trim();
        return reject(new Error(`local subscription runner exited ${code}: ${detail}`));
      }
      resolve(stdout);
    });
    child.stdin.end(input);
  });
}

function boundInput(text, maxChars) {
  const s = String(text || '');
  if (!maxChars || s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n\n[truncated: input exceeded ${maxChars} characters]`;
}

function fallbackConfig(config) {
  if (!config?.fallbackTo) return null;
  const next = MODELS[config.fallbackTo];
  if (!next) return null;
  if (next.runner === config.runner && next.model === config.model) return null;
  return {
    ...config,
    runner: next.runner,
    model: next.model,
    effort: next.effort || config.effort,
    tier: config.fallbackTo,
    fallbackTo: next.fallbackTo || null,
  };
}

async function runWithConfig(config, { feature, systemPrompt, userPrompt, timeoutMs, documents }) {
  const maxIn = config.maxInputChars || 120000;
  const sys = boundInput(systemPrompt, Math.floor(maxIn * 0.35));
  const user = boundInput(userPrompt, Math.floor(maxIn * 0.65));
  const command = commandFor(config, sys);
  const combined = `${sys}\n\n--- Task input ---\n${user}`;
  let { args } = command;
  let input = user;
  if (config.runner === 'codex') {
    input = combined;
  } else if (config.runner === 'antigravity') {
    input = `${JSON.stringify({ event: 'user', message: { content: combined } })}\n`;
  } else if (config.runner === 'grok' || command.promptArg) {
    // Replace placeholder with the full prompt; feed empty stdin.
    args = args.map(a => (a === '__PROMPT__' ? combined : a));
    input = '';
  }
  let scratch;
  const started = Date.now();
  try {
    if (documents?.length) {
      const image = documents[0]?.type === 'image';
      documentInput(user, documents, { maxImages: feature === 'crm_house_photos' ? 12 : 1 });
      if (config.runner === 'claude') {
        args = [...args];
        args[args.indexOf('--output-format') + 1] = 'stream-json';
        args.push('--input-format', 'stream-json', '--verbose');
        input = documentInput(user, documents, { maxImages: feature === 'crm_house_photos' ? 12 : 1 });
      } else if (['codex', 'grok'].includes(config.runner)) {
        const files = [];
        if (image) {
          // Screenshots / listing photos go to the CLI as the image files they are, with nothing rendered.
          scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-screenshot-'));
          documents.forEach((doc, idx) => {
            const mimeType = doc.mime;
            const file = path.join(scratch, `image-${idx + 1}.${IMAGE_TYPES[mimeType].ext}`);
            fs.writeFileSync(file, Buffer.from(doc.data, 'base64'), { mode: 0o600 });
            files.push({ file, mimeType });
          });
        } else {
          scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-pdf-'));
          const pdf = path.join(scratch, 'page.pdf');
          const prefix = path.join(scratch, 'page');
          fs.writeFileSync(pdf, Buffer.from(documents[0].data, 'base64'), { mode: 0o600 });
          await runProcess({ command: process.env.PDFTOPPM_PATH || 'pdftoppm',
            args: ['-f', '1', '-l', '1', '-singlefile', '-scale-to', '3000', '-png', pdf, prefix], input: '', timeoutMs: 30000, cwd: scratch });
          const png = `${prefix}.png`;
          if (!fs.existsSync(png) || fs.statSync(png).size > 12 * 1024 * 1024) throw new Error('PDF page rendering failed or exceeded 12 MB');
          files.push({ file: png, mimeType: 'image/png' });
        }
        if (config.runner === 'codex') {
          const imgFlags = files.flatMap(f => ['--image', f.file]);
          args = [...args.slice(0, -1), ...imgFlags, '-'];
        } else {
          const prompt = path.join(scratch, 'prompt.json');
          fs.writeFileSync(prompt, JSON.stringify({ type: 'acp', content: [
            { type: 'text', text: combined },
            ...files.map(f => ({ type: 'image', mimeType: f.mimeType, data: fs.readFileSync(f.file).toString('base64') })),
          ] }), { mode: 0o600 });
          args = [...args];
          args.splice(args.indexOf('--single'), 2, '--prompt-file', prompt);
        }
      } else throw new Error(`Attachments are unsupported by ${config.runner}`);
    }
    if (config.runner === 'antigravity' && !scratch) scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agy-'));
    const limit = timeoutMs || config.timeoutMs || 180000;
    const stdout = await runProcess({ command: command.command, args, input, timeoutMs: limit, cwd: scratch, runner: config.runner });
    const text = textFromOutput(config, stdout);
    if (!text) throw new Error('local subscription runner returned no text');
    if (feature === 'crm_boox_read') {
      let parsed;
      try { parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch {}
      if (typeof parsed?.text !== 'string' || typeof parsed?.uncertain !== 'boolean' || parsed.text.length > 30000) {
        throw new Error(`${config.runner} returned an invalid notebook transcription`);
      }
    }
    if (feature === 'crm_money_read') {
      let parsed;
      try { parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch {}
      if (typeof parsed?.readable !== 'boolean' || !Array.isArray(parsed?.transactions)) {
        throw new Error(`${config.runner} returned an invalid screenshot reading`);
      }
    }
    const maxOut = config.maxOutputChars || 32000;
    const { modelId, usage } = runInfoFromOutput(config, stdout);
    return { text: text.length > maxOut ? text.slice(0, maxOut) : text,
      runner: config.runner, model: config.model, effort: config.effort, tier: config.tier,
      modelId, usage, feature, durationMs: Date.now() - started };
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// ── Machine-local failures and self-repair ───────────────────────────────────
// Account and CLI failures can differ between machines. An unsupported model only
// cools down that model, since the same CLI can still run other choices.
const COOLDOWN_SEC = Object.freeze({ signin: 600, limit: 1800, missing: 3600, unsupported: 600 });
const RUNNER_LABEL = Object.freeze({ claude: 'Claude', codex: 'ChatGPT', grok: 'Grok', antigravity: 'Antigravity', opencode: 'OpenCode' });

function classifyFailure(message, runner = '') {
  const m = String(message || '');
  const who = RUNNER_LABEL[runner] || runner || 'Model';
  if (/failed to authenticate|authentication (?:required|failed)|login reached its time limit|not logged in|authentication_error|oauth token (?:has )?expired|invalid_grant|please (?:log|sign) ?in|run ['`]?\w+['`]? (?:auth )?login|run ['`]?\w+['`]? to (?:log|sign) ?in|payment is past due|can't use your .* subscription/i.test(m)) {
    return { kind: 'signin', reason: `${who} sign-in expired` };
  }
  if (/usage_limit_reached|hit your [\w -]*limit|usage limit|quota (?:exceeded|exhausted|reached)|insufficient_quota/i.test(m)) {
    const resets = m.match(/resets ([^()·;]+?)\s*(?:\(|;|$)/i);
    return { kind: 'limit', reason: `${who} usage limit${resets ? ` (resets ${resets[1].trim()})` : ''}` };
  }
  if (/\bENOENT\b|command not found|not installed on this machine/i.test(m)) {
    return { kind: 'missing', reason: `${who} not installed` };
  }
  if (runner === 'codex' && /\b(?:model_not_found|model_not_supported|unsupported_model)\b|\bmodel (?:is )?not supported(?: when using Codex with a ChatGPT account|[.!]|$)/i.test(m)) {
    return { kind: 'unsupported', reason: `${who} model unsupported on this machine` };
  }
  return { kind: 'other', reason: m.replace(/^local subscription runner /, '').replace(/\s+/g, ' ').slice(0, 160) };
}

const health = {};
const modelHealth = new Map();

function unhealthy(runner, t = Date.now()) {
  const h = health[runner];
  return h && h.until > t / 1000 ? h : null;
}

function unhealthyModel(name, t = Date.now()) {
  const h = modelHealth.get(name);
  if (h && h.until > t / 1000) return h;
  modelHealth.delete(name);
  return null;
}

function noteFailure(runner, name, failure, t = Date.now()) {
  if (!COOLDOWN_SEC[failure.kind]) return;
  const ts = Math.floor(t / 1000);
  const modelOnly = failure.kind === 'unsupported';
  const previous = modelOnly ? unhealthyModel(name, t) : unhealthy(runner, t);
  const info = { kind: failure.kind, reason: failure.reason, message: String(failure.message || '').slice(0, 300),
    since: previous?.since || ts, until: ts + COOLDOWN_SEC[failure.kind] };
  if (modelOnly) modelHealth.set(name, info);
  else health[runner] = info;
}

// What this machine cannot run right now, and why — reported to the Hub on each claim.
function runnerHealth(t = Date.now()) {
  const report = Object.fromEntries(Object.keys(health).filter(r => unhealthy(r, t))
    .map(r => [r, { ok: false, kind: health[r].kind, reason: health[r].reason, since: health[r].since, until: health[r].until }]));
  const models = {};
  for (const name of modelHealth.keys()) {
    const info = unhealthyModel(name, t);
    if (info) models[name] = info.until;
  }
  if (Object.keys(models).length) report.models = models;
  return report;
}

function resetHealth() {
  for (const k of Object.keys(health)) delete health[k];
  modelHealth.clear();
}

class HandedOffError extends Error {
  constructor(to) {
    super(`handed to ${to || 'another machine'}`);
    this.handedOff = true;
    this.to = to || null;
  }
}

// One lane: its result, or null after recording why it failed. A machine-local
// failure of the main model offers the job to another machine first.
async function tryLane(lane, job, ctx, { checkInstalled = false } = {}) {
  const name = `${lane.runner}/${lane.model}`;
  ctx.chain.push(name);
  const who = RUNNER_LABEL[lane.runner] || lane.runner;
  const known = unhealthy(lane.runner) || unhealthyModel(name);
  let failure;
  if (checkInstalled && !cliAvailable(lane.runner)) {
    failure = { kind: 'missing', reason: `${who} not installed`, message: 'not installed on this machine' };
  } else if (known) {
    // Already failing here: skip the call rather than wait for the same error.
    failure = { kind: known.kind, reason: known.reason,
      message: `not retried on this machine until ${new Date(known.until * 1000).toISOString().slice(11, 16)} UTC after: ${known.message}` };
  } else {
    try {
      const result = await runWithConfig(lane, job);
      delete health[lane.runner];
      return result;
    } catch (err) {
      failure = { ...classifyFailure(err.message, lane.runner), message: String(err.message) };
      noteFailure(lane.runner, name, failure);
    }
  }
  ctx.failures.push(`${name}: ${failure.message.slice(0, 300)}`);
  ctx.reasons.push(failure.reason);
  if (ctx.chain.length === 1 && failure.kind !== 'other' && typeof ctx.beforeFallback === 'function') {
    const to = await ctx.beforeFallback({ runner: lane.runner, model: lane.model, kind: failure.kind, reason: failure.reason });
    if (to) throw new HandedOffError(typeof to === 'string' ? to : null);
  }
  return null;
}

function withFallbackInfo(result, ctx) {
  if (!ctx.failures.length) return result;
  return { ...result, fallbackFrom: ctx.chain[0], fallbackChain: ctx.chain,
    fallbackReason: ctx.reasons[0], fallbackError: ctx.failures[0].slice(0, 300) };
}

async function runSubscriptionText({
  feature,
  systemPrompt,
  userPrompt,
  timeoutMs,
  force = false,
  config: configOverride = null,
  documents = null,
  beforeFallback = null,
} = {}) {
  const config = configOverride || configuredRunner(feature, { force });
  if (!config) return null;

  if (documents) {
    const maxImages = feature === 'crm_house_photos' ? 12 : 1;
    documentInput('', documents, { maxImages });
    // Boox reads PDF pages; money reads screenshots and PDF statement pages; house reads listing photos.
    if (!(documents[0].type === 'image' ? ['crm_money_read', 'crm_house_photos'] : ['crm_money_read', 'crm_boox_read']).includes(feature)) throw new Error(`${feature} cannot take this kind of attachment`);
  }
  const job = { feature, systemPrompt, userPrompt, timeoutMs, documents };
  if (Array.isArray(config.lanes) && config.lanes.length) {
    return runLanes(config, job, beforeFallback);
  }
  const ctx = { chain: [], failures: [], reasons: [], beforeFallback };
  const tried = new Set();
  let lane = config;
  while (lane && !tried.has(lane.runner)) {
    tried.add(lane.runner);
    const result = await tryLane(lane, job, ctx);
    if (result) return withFallbackInfo(result, ctx);
    const next = fallbackConfig(lane);
    if (next && !tried.has(next.runner)) console.warn(`[subscription-agent] ${feature}: ${ctx.chain.at(-1)} failed (${ctx.reasons.at(-1)}); trying ${next.runner}/${next.model}`);
    lane = next;
  }
  throw new Error(ctx.failures.join('; then '));
}

// The main choice and its two stand-ins from /models, tried in order. A lane whose
// CLI is not on this machine is passed over with a reason, so the receipt shows it.
async function runLanes(config, job, beforeFallback = null) {
  const ctx = { chain: [], failures: [], reasons: [], beforeFallback };
  for (const l of config.lanes) {
    const lane = { ...config, runner: l.runner, model: l.model, effort: l.effort || config.effort, tier: l.key || config.tier, fallbackTo: null, lanes: null };
    const result = await tryLane(lane, job, ctx, { checkInstalled: true });
    if (result) return withFallbackInfo(result, ctx);
    if (ctx.chain.length < config.lanes.length) console.warn(`[subscription-agent] ${job.feature}: ${ctx.chain.at(-1)} failed (${ctx.reasons.at(-1)}); trying the next choice`);
  }
  throw new Error(ctx.failures.join('; then '));
}

// Installed and not in a machine-local cool-down (see runnerHealth for why not).
function availableRunners() {
  return Object.fromEntries(['claude', 'codex', 'grok', 'antigravity'].map(r => [r, cliAvailable(r) && !unhealthy(r)]));
}

// Magic bytes per accepted screenshot type. 4.4M base64 characters is about 3.3 MB of
// image, which with its prompt still fits the 4.5 MB packet allowed for crm_money_read.
const IMAGE_TYPES = Object.freeze({
  'image/png': { ext: 'png', is: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', is: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { ext: 'webp', is: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
});
const IMAGE_MAX_BASE64 = 4_400_000;

function imageMime(buffer) {
  return Object.keys(IMAGE_TYPES).find(mime => IMAGE_TYPES[mime].is(buffer)) || null;
}

function imageInput(text, documents, { maxImages = 1 } = {}) {
  if (documents.length < 1 || documents.length > maxImages) {
    throw new Error(maxImages === 1 ? 'Read one screenshot at a time' : `Read between 1 and ${maxImages} photos at a time`);
  }
  let totalLen = 0;
  const blocks = [{ type: 'text', text }];
  for (const doc of documents) {
    const { mime, data } = doc || {};
    if (!IMAGE_TYPES[mime] || typeof data !== 'string' || !data || data.length > IMAGE_MAX_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
        || !IMAGE_TYPES[mime].is(Buffer.from(data.slice(0, 64), 'base64'))) throw new Error('Invalid or oversized screenshot image');
    totalLen += data.length;
    if (totalLen > IMAGE_MAX_BASE64) throw new Error('Invalid or oversized screenshot image');
    blocks.push({ type: 'image', source: { type: 'base64', media_type: mime, data } });
  }
  return JSON.stringify({ type: 'user', message: { role: 'user', content: blocks }, parent_tool_use_id: null }) + '\n';
}

function documentInput(text, documents, opts = {}) {
  if (Array.isArray(documents) && documents[0]?.type === 'image') return imageInput(text, documents, opts);
  if (!Array.isArray(documents) || documents.length !== 1) throw new Error('Read one PDF page at a time');
  const data = documents[0]?.data;
  if (typeof data !== 'string' || data.length > 1200000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
      || !Buffer.from(data, 'base64').subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invalid or oversized PDF page');
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [
    { type: 'text', text }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
  ] }, parent_tool_use_id: null }) + '\n';
}

module.exports = {
  documentInput,
  imageMime,
  IMAGE_MAX_BASE64,
  fallbackConfig,
  RUNNERS,
  LEGACY_ENV,
  configuredRunner,
  commandFor,
  textFromOutput,
  runInfoFromOutput,
  runSubscriptionText,
  classifyFailure,
  runnerHealth,
  resetHealth,
  HandedOffError,
  cliAvailable,
  availableRunners,
  sanitisedEnv,
  boundInput,
};
