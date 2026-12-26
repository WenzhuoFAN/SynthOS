'use strict';

const { MODELS } = require('./policy');

function isClaude(id) {
  return typeof id === 'string' && /^claude-[a-z0-9][a-z0-9_.:-]{0,152}$/i.test(id);
}

// The desktop billing lane can be PayGo or Developer even for an annual user.
// Never infer entitlement from a plan label or from a bare model ID.
function catalogueModels(payload) {
  if (!Array.isArray(payload?.data)) throw new Error('模型目录格式错误');
  const models = new Set(MODELS);
  for (const item of payload.data) {
    if (isClaude(item?.id) && item.synthos_claude_benefit?.tier === 'annual') models.add(item.id);
  }
  return [...models];
}

// Codex's generic prompt and multi-agent/goal schemas alone overflow the annual
// channel. Use supported per-thread options, never rewrite a serialized request:
// workspace guidance, AGENTS.md, history and the sandbox policies remain intact.
function threadOptions(model) {
  if (!isClaude(model)) return {};
  return {
    baseInstructions: 'You are the coding assistant in SynthOS Desktop. Follow the user’s task and project guidance. ' +
      'Respect the sandbox, workspace and approval requirements. Use the provided tools, verify changes, ' +
      'preserve unrelated work and secrets, and respond in the user’s language.',
    config: { features: { goals: false, multi_agent: false, sleep_tool: false } }
  };
}

function fallbackInfo(headers) {
  const effectiveModel = headers['x-synthos-claude-effective-model'];
  const reason = headers['x-synthos-claude-fallback'];
  if (!reason || typeof effectiveModel !== 'string' || !/^gpt-[a-z0-9_.:-]{1,100}$/i.test(effectiveModel)) return {};
  return { effectiveModel, contextLimit: reason === 'context_limit' };
}

module.exports = { isClaude, catalogueModels, threadOptions, fallbackInfo };
