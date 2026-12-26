'use strict';

const PLAN_LABELS = {
  mini: 'Mini',
  plus: 'Plus',
  pro: 'Pro',
  ultra: 'Ultra',
  subscription: '订阅',
  paygo: '按量',
  developer: '开发者'
};

// Format the unrounded server amount once. Decimal truncation avoids showing
// unspendable cents and avoids binary multiply-and-floor errors (e.g. 0.29).
const usdCents = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: 'trunc', useGrouping: false
});

function formatUsd(value) {
  return typeof value === 'number' && Number.isFinite(value) ? '$' + usdCents.format(value) : null;
}

function isWalletPlan(status) {
  return ['paygo', 'developer'].includes(status?.plan) && status.plan === status.billing_mode && !status.paygo_fallback;
}

function formatPlanLine(status) {
  if (!status || typeof status !== 'object') return '—';
  const planKey = typeof status.plan === 'string' ? status.plan.trim().toLowerCase() : '';
  const billingMode = typeof status.billing_mode === 'string' ? status.billing_mode.trim().toLowerCase() : '';
  if (isWalletPlan(status)) {
    const amount = formatUsd(status.wallet_balance_usd) || formatUsd(status.balance_usd);
    return PLAN_LABELS[planKey] + (amount ? ' · 余额 ' + amount : '');
  }
  if (!planKey && billingMode !== 'subscription') return '—';
  const label = ['mini', 'plus', 'pro', 'ultra'].includes(planKey) ? PLAN_LABELS[planKey] : PLAN_LABELS.subscription;
  if (status.paygo_fallback === true) return label + ' · 剩余 0%（按量）';
  const percent = status.remaining_percent;
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) return label;
  const remaining = percent === 0 && status.under_one_percent === true ? '<1' : percent;
  return label + ' · 剩余 ' + remaining + '%';
}
