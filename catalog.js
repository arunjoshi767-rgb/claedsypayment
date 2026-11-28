'use strict';

/**
 * Authoritative server-side pricing catalog (amounts in INR).
 * Client requests specify plan/budget identifiers; amounts are always resolved here.
 */
const PRICING_PLANS = {
  starter: {
    id: 'starter',
    name: 'Starter',
    monthlyInr: 320,
    yearlyInr: 3200,
    summary: '10 images, 15 chatbot messages and 10 studio uses a day.'
  },
  plus: {
    id: 'plus',
    name: 'Plus',
    monthlyInr: 750,
    yearlyInr: 7500,
    summary: '18 images, 28 chatbot messages, 18 studio uses and 2 music tracks a day.'
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    monthlyInr: 1280,
    yearlyInr: 12800,
    summary: '25 images, 1 video, 30 chatbot messages and YouTube Automation every day.'
  },
  ultra: {
    id: 'ultra',
    name: 'Ultra',
    monthlyInr: 3520,
    yearlyInr: 35200,
    summary: '30 images, 3 videos, 48 chatbot messages and YouTube Automation every day.'
  },
  team: {
    id: 'team',
    name: 'Team',
    monthlyInr: 7250,
    yearlyInr: 72500,
    summary: '40 images, 5 videos, 60 chatbot messages and YouTube Automation every day.'
  },
  business: {
    id: 'business',
    name: 'Business',
    monthlyInr: 12750,
    yearlyInr: 127500,
    summary: '65 images, 10 videos, 90 chatbot messages and YouTube Automation every day.'
  }
};

const BOT_PLANS = {
  starter: {
    id: 'starter',
    name: 'Starter',
    label: 'Starter AI Bot',
    monthlyInr: 499,
    description: 'For a small website'
  },
  growth: {
    id: 'growth',
    name: 'Growth',
    label: 'Growth AI Bot',
    monthlyInr: 999,
    description: 'For growing support needs'
  },
  business: {
    id: 'business',
    name: 'Business',
    label: 'Business AI Bot',
    monthlyInr: 4999,
    description: 'For larger teams'
  }
};

const MARKETING_BUDGETS = {
  '₹1,000': 1000,
  '₹2,500': 2500,
  '₹5,000': 5000,
  '₹10,000': 10000
};

const MARKETING_DURATIONS = {
  '7 days': 7,
  '14 days': 14,
  '30 days': 30
};

function resolvePricingPlan(planId, billing) {
  const key = String(planId || '').toLowerCase().trim();
  const plan = PRICING_PLANS[key];
  if (!plan) return null;
  const cycle = String(billing || 'monthly').toLowerCase() === 'yearly' ? 'yearly' : 'monthly';
  const amountInr = cycle === 'yearly' ? plan.yearlyInr : plan.monthlyInr;
  return {
    planId: plan.id,
    planName: plan.name,
    billing: cycle,
    amountInr: amountInr,
    amountPaise: Math.round(amountInr * 100),
    summary: plan.summary
  };
}

function resolveBotPlan(planId) {
  const key = String(planId || '').toLowerCase().trim();
  const plan = BOT_PLANS[key];
  if (!plan) return null;
  return {
    planId: plan.id,
    planName: plan.name,
    label: plan.label,
    monthlyInr: plan.monthlyInr,
    amountPaise: Math.round(plan.monthlyInr * 100),
    description: plan.description
  };
}

function resolveMarketingBudget(budgetLabel, customAmountInr) {
  const label = String(budgetLabel || '').trim();
  if (MARKETING_BUDGETS[label]) {
    const inr = MARKETING_BUDGETS[label];
    return { budgetLabel: label, amountInr: inr, amountPaise: inr * 100, isCustom: false };
  }
  if (/custom/i.test(label) && customAmountInr != null) {
    const parsed = Number(customAmountInr);
    if (isFinite(parsed) && parsed >= 500 && parsed <= 500000) {
      const rounded = Math.round(parsed);
      return {
        budgetLabel: '₹' + rounded.toLocaleString('en-IN') + ' (Custom)',
        amountInr: rounded,
        amountPaise: rounded * 100,
        isCustom: true
      };
    }
  }
  return null;
}

function resolveMarketingDurationDays(durationLabel) {
  const label = String(durationLabel || '').trim();
  return MARKETING_DURATIONS[label] || 7;
}

module.exports = {
  PRICING_PLANS: PRICING_PLANS,
  BOT_PLANS: BOT_PLANS,
  MARKETING_BUDGETS: MARKETING_BUDGETS,
  MARKETING_DURATIONS: MARKETING_DURATIONS,
  resolvePricingPlan: resolvePricingPlan,
  resolveBotPlan: resolveBotPlan,
  resolveMarketingBudget: resolveMarketingBudget,
  resolveMarketingDurationDays: resolveMarketingDurationDays
};
