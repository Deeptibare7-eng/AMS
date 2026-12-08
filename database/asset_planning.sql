-- Predictive Asset Planning (src/services/assetPlanningService.js).
-- The staffing team's projected joiners per month and location (optionally per designation).
-- This is the only data the feature stores: inventory figures are always read live from the
-- Hardware register (assets), and the planning assumptions live in settings (group asset_planning).
-- Nothing here changes, purchases or deletes assets: the planner only makes recommendations.
CREATE TABLE IF NOT EXISTS staffing_forecasts (
    id SERIAL PRIMARY KEY,
    forecast_month DATE NOT NULL,                   -- first day of the joining month
    city VARCHAR(60) NOT NULL,                      -- location as the staffing team names it (Mumbai, Pune ...)
    designation VARCHAR(100) NOT NULL DEFAULT '',   -- optional; '' = all designations
    headcount INT NOT NULL CHECK (headcount >= 0 AND headcount <= 100000),
    source VARCHAR(30) NOT NULL DEFAULT 'manual',   -- manual | upload
    updated_by INT REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (forecast_month, city, designation)
);
CREATE INDEX IF NOT EXISTS idx_staffing_forecasts_month ON staffing_forecasts (forecast_month);
