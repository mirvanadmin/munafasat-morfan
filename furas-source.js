const FURAS_PROXY = 'https://gisapps.balady.gov.sa/opportunities/proxy/proxy.ashx';
const FURAS_LAYER = 'https://gisOppertunities.momra.gov.sa/arcgis/rest/services/GISProjects/investment/FeatureServer/0/query';
const FURAS_SOURCE_URL = 'https://furas.momah.gov.sa/ar/list-opportunities';
const FURAS_FIELDS = [
  'OBJECTID','OPPORTUNITYID','OPPORTUNITYDESCRIPTION','STATUS',
  'OPPORTUNITYTYPE','ACTIVITYTYPE','STARTDATE','ENDDATE',
  'LASTRFPSELLDATE','CITYNAME','REGIONNAME','ENTITIESNAME','RFPPRICE'
].join(',');

export function dateOnly(milliseconds) {
  if (milliseconds === null || milliseconds === undefined) return null;
  const value = new Date(Number(milliseconds));
  return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
}

export function mappedStatus(status) {
  if (status === 'Postponed') return 'postponed';
  if (status === 'Cancelled') return 'cancelled';
  if (status === 'Deleted') return 'closed';
  return 'open';
}

async function fetchPage(offset, pageSize) {
  const params = new URLSearchParams({
    where: "STATUS IN ('Announced','New','Postponed','Cancelled','Deleted')",
    outFields: FURAS_FIELDS,
    returnGeometry: 'false',
    orderByFields: 'OBJECTID DESC',
    resultOffset: String(offset),
    resultRecordCount: String(pageSize),
    f: 'json'
  });
  const url = `${FURAS_PROXY}?${FURAS_LAYER}?${params.toString()}`;
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'MIRVAN-Official-Source-Connector/1.0' },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error(`Furas source HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(`Furas ArcGIS error: ${payload.error.message || JSON.stringify(payload.error)}`);
  return payload;
}

/**
 * Imports public investment-opportunity records exposed by the official Furas GIS service.
 * It deliberately does not treat RFPPRICE (document price) as an estimated contract value.
 */
export async function syncFurasOpportunities(pool, options = {}) {
  const pageSize = Math.min(1000, Math.max(100, Number(options.pageSize) || 1000));
  const maxPages = Math.min(100, Math.max(1, Number(options.maxPages) || 50));
  const now = Date.now();
  let imported = 0;
  let refreshed = 0;
  let skippedExpired = 0;
  let pages = 0;
  let sourceCount = 0;
  let truncated = false;

  for (let page = 0; page < maxPages; page++) {
    const payload = await fetchPage(page * pageSize, pageSize);
    const features = Array.isArray(payload.features) ? payload.features : [];
    pages++;
    sourceCount += features.length;

    for (const feature of features) {
      const a = feature.attributes || {};
      if (!a.OPPORTUNITYID) continue;
      const id = `FURAS-${String(a.OPPORTUNITYID).trim()}`;
      const sourceStatus = String(a.STATUS || '');
      const endDateMs = a.ENDDATE === null || a.ENDDATE === undefined ? null : Number(a.ENDDATE);

      if (sourceStatus === 'Cancelled' || sourceStatus === 'Deleted') {
        const result = await pool.query(
          "update tenders set status=$1, raw=coalesce(raw,'{}'::jsonb) || $2::jsonb, updated_at=now() where id=$3 and source='furas'",
          [mappedStatus(sourceStatus), JSON.stringify({ sourceStatus, sourceRecordId: a.OBJECTID }), id]
        );
        if (result.rowCount) refreshed += result.rowCount;
        continue;
      }

      if (!['Announced', 'New', 'Postponed'].includes(sourceStatus)) continue;
      if (endDateMs !== null && Number.isFinite(endDateMs) && endDateMs < now) {
        skippedExpired++;
        continue;
      }

      const title = String(a.OPPORTUNITYDESCRIPTION || '').trim();
      if (!title) continue;
      const raw = {
        source: 'Furas official GIS service',
        sourceRecordId: a.OBJECTID ?? null,
        opportunityId: a.OPPORTUNITYID,
        sourceStatus,
        opportunityType: a.OPPORTUNITYTYPE ?? null,
        activityTypeId: a.ACTIVITYTYPEID ?? null,
        opportunityTypeId: a.OPPORTUNITYTYPEID ?? null,
        rfpDocumentPrice: a.RFPPRICE ?? null,
        startDateMs: a.STARTDATE ?? null,
        endDateMs: a.ENDDATE ?? null,
        lastRfpSellDateMs: a.LASTRFPSELLDATE ?? null,
        region: a.REGIONNAME ?? null
      };

      const result = await pool.query(
        `insert into tenders
          (id,title,entity,activity,city,estimated_value,publish_date,closing_date,status,source,source_url,raw)
         values ($1,$2,$3,$4,$5,null,$6,$7,$8,'furas',$9,$10::jsonb)
         on conflict(id) do update set
           title=excluded.title, entity=excluded.entity, activity=excluded.activity,
           city=excluded.city, publish_date=excluded.publish_date,
           closing_date=excluded.closing_date, status=excluded.status,
           source='furas', source_url=excluded.source_url, raw=excluded.raw,
           updated_at=now()
         returning (xmax = 0) as inserted`,
        [
          id, title, a.ENTITIESNAME || null, a.ACTIVITYTYPE || null,
          a.CITYNAME || null, dateOnly(a.STARTDATE), dateOnly(a.ENDDATE),
          mappedStatus(sourceStatus), FURAS_SOURCE_URL, JSON.stringify(raw)
        ]
      );
      if (result.rows[0]?.inserted) imported++;
      else refreshed++;
    }

    if (!payload.exceededTransferLimit && features.length < pageSize) break;
    if (features.length === 0) break;
    if (page === maxPages - 1) truncated = true;
  }

  await pool.query(
    "insert into audit_events(event_type,details) values($1,$2)",
    ['source_sync_furas', { pages, sourceCount, imported, refreshed, skippedExpired, truncated }]
  );

  return { source: 'furas', pages, sourceCount, imported, refreshed, skippedExpired, truncated, syncedAt: new Date().toISOString() };
}
