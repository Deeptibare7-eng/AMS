// Who may see and change asset conditions, and where, decided on the server.
//
//   repairs.manage (admins, asset managers)  everything, at the sites of their role's locations (admins: all)
//   repairs.update (Location SPOCs)          set the condition of assets at the sites they are SPOC for
//   repairs.view                             see the dashboard and histories of those sites
//
// An asset's site: its stock site while in stock, else the site of its Asset Location.
const db = require('../../core/db');
const authz = require('../authorizationService');
const stock = require('../stockSiteService');

const ALL = Object.freeze({ all: true });
const NONE = Object.freeze({ sites: [] });
const union = (...scopes) => (scopes.some(s => s.all) ? ALL : { sites: [...new Set(scopes.flatMap(s => s.sites || []))].sort() });

async function reachOf(user) {
  if (await authz.isSuperAdmin(user)) return ALL;
  const s = await authz.locationScopeFor(user);
  if (s.global) return ALL;
  const names = await db.query('SELECT name FROM locations WHERE id = ANY($1::int[])', [s.location_ids]);
  return { sites: [...new Set(names.map(n => stock.siteOf(n.name)).filter(Boolean))].sort() };
}

async function scopeFor(user) {
  if (!user) return { view: NONE, act: NONE, canManage: false };
  const [view, update, manage] = await Promise.all(['repairs.view', 'repairs.update', 'repairs.manage'].map(p => authz.can(p, user)));
  const reach = manage ? await reachOf(user) : NONE;
  const spoc = view || update ? { sites: (await db.query('SELECT DISTINCT site FROM site_spocs WHERE user_id = $1', [user.id])).map(r => r.site) } : NONE;
  return { view: union(reach, spoc), act: union(reach, update ? spoc : NONE), canManage: manage };
}

const inScope = (scope, site) => !!scope.all || (!!site && (scope.sites || []).includes(site));

// The site an asset is at, for scope: { stock_site, assigned_to, location_name }.
function siteOfAsset(a) {
  if (!a.assigned_to && a.stock_site && !String(a.stock_site).startsWith('_')) return a.stock_site;
  return stock.siteOf(a.location_name) || null;
}

module.exports = { scopeFor, inScope, siteOfAsset, ALL, NONE };
