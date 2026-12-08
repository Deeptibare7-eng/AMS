// AI automation (invoice upload, bulk entry and Green Recycle, condition-based aging, the issue list,
// smart alerts, the AI dashboard). Started once from server.js.
const scheduler = require('../../services/schedulerService');
const invoices = require('./invoices');

let started = false;
function start() {
  if (started) return;
  started = true;
  scheduler.register({
    key: 'ai_lifecycle_alerts', label: 'Warranty and end-of-life alerts', group: 'alerts', defaultEnabled: true,
    description: 'Once a day: warranties ending within the warranty alert window (30 days unless changed) and assets at end of life (Recycle / Replace Soon on Asset Aging), as one in-app notice to admins and asset managers.',
    schedule: { type: 'daily', timeKey: 'ai_alerts_time', time: '08:30' },
    // The job history stores the result as text: say what happened.
    run: async ctx => {
      const r = await require('./overview').runAlerts(ctx);
      if (r.skipped) return `Skipped: ${r.skipped}.`;
      return r.sent ? `Sent to ${r.sent} people: ${r.lines.join(' ')}` : 'Nothing needed attention.';
    }
  });
  scheduler.register({
    key: 'ai_weekly_insights', label: 'Weekly AI insights', group: 'alerts', defaultEnabled: true,
    description: 'Every Monday: idle stock and its value, repair trends, assets due for refresh, warranty and data-quality issues, summed up on the AI Dashboard (by Claude, or a plain summary when AI is off).',
    schedule: { type: 'weekly', dayKey: 'ai_insights_day', day: 1, timeKey: 'ai_insights_time', time: '07:30' },
    run: () => require('./insights').runWeekly()
  });
  invoices.recoverInterrupted();
}

module.exports = { start };
