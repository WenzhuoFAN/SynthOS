'use strict';

// A new attempt cannot replenish funds or reset a subscription window. Keep
// per-minute and concurrency limits out of this list: the queue handles those.
const quotaCodes = new Set([
  'USAGE_LIMIT_EXCEEDED', 'API_KEY_QUOTA_EXHAUSTED', 'INSUFFICIENT_QUOTA',
  'DAILY_LIMIT_EXCEEDED', 'WEEKLY_LIMIT_EXCEEDED', 'MONTHLY_LIMIT_EXCEEDED'
]);

function billingError(value) {
  if (typeof value !== 'string') return null;
  const code = value.toUpperCase();
  if (code === 'CLAUDE_PLAN_REQUIRED') return { code, message: 'Claude 仅限 Ultra 年费会员使用，请确认套餐或选择其他模型' };
  if (code === 'CLAUDE_MODEL_NOT_FOUND') return { code, message: '该 Claude 模型未开放，请重新选择模型' };
  if (code === 'INSUFFICIENT_BALANCE') return { code, message: '余额不足，请到网页端充值' };
  if (quotaCodes.has(code)) return { code, message: '套餐额度已用完，请等待额度重置或到网页端充值' };
  return null;
}

module.exports = { billingError };
