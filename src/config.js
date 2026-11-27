// Central application configuration (single source of truth for currency & time defaults)
module.exports = {
  CURRENCY_SYMBOL: process.env.CURRENCY_SYMBOL || '₱',
  CURRENCY_CODE: process.env.CURRENCY_CODE || 'PHP',
  DEFAULT_TIMEZONE: process.env.CENTER_TIMEZONE || 'Asia/Manila',
  PAYOUT_TYPES: {
    session: 'Per Session',
    monthly: 'Monthly'
  }
};
