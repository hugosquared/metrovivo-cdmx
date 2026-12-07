import path from "node:path";
import { createClient, type Client as LibsqlClient, type InValue } from "@libsql/client/web";
import networkIndexData from "./network-index.json";
import type {
  ConfidenceSource,
  EmpiricalMeasurementInput,
  LineId,
  LineLiveState,
  LiveSystemSnapshot,
  OperationalRegime,
  SegmentRuntimeTiming,
} from "@/types/metro";
import {
  getActiveTimeBand,
  getCdmxDateParts,
  getServiceStartSec,
} from "@/lib/time-bands";
import { pollOfficialMetroStatus } from "./official-status-poller";

interface SlimNetworkIndex {
  lines: Array<{
    id: LineId;
    directions: Record<
      "0" | "1",
      {
        stations: Array<{ stationId: string; name: string }>;
        segments: Array<{
          id: string;
          lengthM: number;
          minCurveRadiusM: number;
        }>;
      }
    >;
  }>;
}

const SLIM_NETWORK = networkIndexData as unknown as SlimNetworkIndex;

interface AsyncDbAdapter {
  all<T = Record<string, unknown>>(sql: string, args?: InValue[]): Promise<T[]>;
  get<T = Record<string, unknown>>(
    sql: string,
    args?: InValue[]
  ): Promise<T | undefined>;
  run(sql: string, args?: InValue[]): Promise<void>;
}

declare global {
  // eslint-disable-next-line no-var
  var __scancdmxAdapter: AsyncDbAdapter | undefined;
  // eslint-disable-next-line no-var
  var __scancdmxL9Healed: boolean | undefined;
}

async function getDbAdapter(): Promise<AsyncDbAdapter> {
  if (globalThis.__scancdmxAdapter) {
    return globalThis.__scancdmxAdapter;
  }

  const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
  if (tursoUrl) {
    // Cloud mode (Cloudflare Workers / Netlify / Vercel + Turso $0 free tier over HTTPS)
    const client: LibsqlClient = createClient({
      url: tursoUrl.replace(/^libsql:\/\//i, "https://"),
      authToken: process.env.TURSO_AUTH_TOKEN?.trim(),
    });

    globalThis.__scancdmxAdapter = {
      async all<T>(sql: string, args: InValue[] = []): Promise<T[]> {
        const rs = await client.execute({ sql, args });
        return rs.rows.map((row) => ({ ...row } as unknown as T));
      },
      async get<T>(sql: string, args: InValue[] = []): Promise<T | undefined> {
        const rs = await client.execute({ sql, args });
        if (rs.rows.length === 0) return undefined;
        return { ...rs.rows[0] } as unknown as T;
      },
      async run(sql: string, args: InValue[] = []): Promise<void> {
        await client.execute({ sql, args });
      },
    };
    return globalThis.__scancdmxAdapter;
  }

  // Local PC mode (Node 22 native node:sqlite on data/scancdmx.sqlite).
  // Indirect module name prevents Cloudflare Workers / esbuild from bundling node:sqlite!
  const dbPath = path.join(process.cwd(), "data", "scancdmx.sqlite");
  const modName = ["node", "sqlite"].join(":");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dynamicImport = new Function("m", "return import(m)") as (m: string) => Promise<any>;
  const { DatabaseSync } = await dynamicImport(modName);
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA journal_mode = WAL;");

  globalThis.__scancdmxAdapter = {
    async all<T>(sql: string, args: InValue[] = []): Promise<T[]> {
      return sqlite.prepare(sql).all(...(args as never[])) as T[];
    },
    async get<T>(sql: string, args: InValue[] = []): Promise<T | undefined> {
      return sqlite.prepare(sql).get(...(args as never[])) as T | undefined;
    },
    async run(sql: string, args: InValue[] = []): Promise<void> {
      sqlite.prepare(sql).run(...(args as never[]));
    },
  };
  return globalThis.__scancdmxAdapter;
}

export function getStaticNetworkServer(): SlimNetworkIndex {
  return SLIM_NETWORK;
}

function sanitizeObserverTag(raw?: string): string {
  const cleaned = (raw ?? "anonimo")
    .trim()
    .replace(/[^a-zA-Z0-9_@-]/g, "")
    .slice(0, 24);
  return cleaned || "anonimo";
}

/**
 * One-time non-destructive migration: fixes Line 9 Direction 1 segment lengths & base run times
 * in Turso / SQLite (caused by SEMOVI's inverted B_SH0200L9000_1 GTFS shape) while keeping all user observations intact.
 */
async function ensureLine9SegmentsHealed(db: AsyncDbAdapter): Promise<void> {
  if (globalThis.__scancdmxL9Healed) return;
  globalThis.__scancdmxL9Healed = true;

  const check = await db.get<{ length_m: number }>(
    `SELECT length_m FROM segments WHERE id = 'L9-D1-S01'`
  );
  if (!check || Number(check.length_m) < 5000) return;

  const net = getStaticNetworkServer();
  const l9 = net.lines.find((l) => l.id === "9");
  if (!l9) return;

  const nowIso = new Date().toISOString();
  for (const seg of l9.directions["1"].segments) {
    await db.run(
      `UPDATE segments SET length_m = ?, min_curve_radius_m = ? WHERE id = ?`,
      [seg.lengthM, seg.minCurveRadiusM, seg.id]
    );

    // Compute calibrated run time matching Line 9 pneumatic specs (74 km/h max, 1.22/1.32 m/s^2)
    const curveCapMps = Math.sqrt(0.95 * seg.minCurveRadiusM);
    const vTarget = Math.min((74 / 3.6) * 0.88, curveCapMps);
    const tAcc = vTarget / 1.22;
    const tDec = vTarget / 1.32;
    const dAccDec = 0.5 * vTarget * (tAcc + tDec);
    const basePhysSec = Math.round(
      Math.max(32, tAcc + tDec + Math.max(0, seg.lengthM - dAccDec) / vTarget + 6)
    );

    await db.run(
      `
      UPDATE segment_travel_profiles
      SET run_time_sec = CASE
            WHEN time_band_id IN ('B2_PICO_AM', 'B6_PICO_PM') THEN ROUND(? * 1.06)
            ELSE ?
          END,
          base_physics_sec = ?,
          p85_run_time_sec = ROUND(? * 1.18),
          rain_run_time_sec = ROUND(? * 1.45),
          updated_at = ?
      WHERE segment_id = ? AND sample_count = 0
    `,
      [
        basePhysSec,
        basePhysSec,
        basePhysSec,
        basePhysSec,
        basePhysSec,
        nowIso,
        seg.id,
      ]
    );
  }
}

export async function buildLiveSystemSnapshot(
  referenceTimestampMs?: number,
  forceOfficialRefresh: boolean = false
): Promise<LiveSystemSnapshot> {
  const db = await getDbAdapter();
  await ensureLine9SegmentsHealed(db);
  const nowMs = Date.now();
  const targetMs = referenceTimestampMs ?? nowMs;
  const isLiveNow = Math.abs(targetMs - nowMs) < 5 * 60 * 1000;

  const cdmx = getCdmxDateParts(targetMs);
  const activeBand = getActiveTimeBand(cdmx.secondsOfDay);

  const official = await pollOfficialMetroStatus(forceOfficialRefresh);
  if (official.connected) {
    for (const st of Object.values(official.lines)) {
      if (!st) continue;
      await db.run(
        `
        UPDATE live_line_status
        SET official_status_text = ?,
            affected_stations_raw = ?,
            extra_info_raw = ?,
            regime = ?,
            speed_multiplier = ?,
            dwell_multiplier = ?,
            headway_multiplier = ?,
            updated_at = ?
        WHERE line_id = ?
      `,
        [
          st.officialStatusText,
          st.affectedStationsRaw,
          st.extraInfoRaw,
          st.regime,
          st.speedMultiplier,
          st.dwellMultiplier,
          st.headwayMultiplier,
          official.fetchedAtIso,
          st.lineId,
        ]
      );
    }
  }

  const [profRows, hwRows, totalObsRow, liveRows] = await Promise.all([
    db.all<{
      segment_id: string;
      run_time_sec: number;
      base_physics_sec: number;
      p85_run_time_sec: number;
      rain_run_time_sec: number;
      dwell_origin_sec: number;
      sample_count: number;
      confidence: ConfidenceSource;
    }>(
      `
      SELECT segment_id, run_time_sec, base_physics_sec, p85_run_time_sec,
             rain_run_time_sec, dwell_origin_sec, sample_count, confidence
      FROM segment_travel_profiles
      WHERE day_type = ? AND time_band_id = ?
    `,
      [cdmx.dayType, activeBand.id]
    ),
    db.all<{ line_id: string; headway_sec: number }>(
      `SELECT line_id, headway_sec FROM headway_profiles WHERE day_type = ? AND time_band_id = ?`,
      [cdmx.dayType, activeBand.id]
    ),
    db.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM empirical_observations`
    ),
    db.all<{
      line_id: LineId;
      official_status_text: string;
      affected_stations_raw: string;
      extra_info_raw: string;
      regime: OperationalRegime;
      speed_multiplier: number;
      dwell_multiplier: number;
      headway_multiplier: number;
      phase_offset_dir0_sec: number;
      phase_offset_dir1_sec: number;
      last_phase_anchor_dir0_at: string | null;
      last_phase_anchor_dir1_at: string | null;
      updated_at: string;
    }>(`SELECT * FROM live_line_status`),
  ]);

  const timings: Record<string, SegmentRuntimeTiming> = {};
  const empiricalSegCountByLine: Record<string, { emp: number; total: number }> =
    {};

  for (const r of profRows) {
    timings[r.segment_id] = {
      segmentId: r.segment_id,
      runTimeSec: Number(r.run_time_sec),
      baseRunTimeSec: Number(r.base_physics_sec),
      p85RunTimeSec: Number(r.p85_run_time_sec),
      rainRunTimeSec: Number(r.rain_run_time_sec),
      dwellAtOriginSec: Number(r.dwell_origin_sec),
      sampleCount: Number(r.sample_count),
      confidence: r.confidence,
    };
    const m = r.segment_id.match(/^L([0-9AB]+)-/);
    if (m) {
      const lid = m[1];
      const acc = empiricalSegCountByLine[lid] ?? { emp: 0, total: 0 };
      acc.total += 1;
      if (Number(r.sample_count) > 0) acc.emp += 1;
      empiricalSegCountByLine[lid] = acc;
    }
  }

  const headwayMap = new Map<string, number>();
  for (const h of hwRows) headwayMap.set(h.line_id, Number(h.headway_sec));

  const cutoffIso = new Date(nowMs - 45 * 60 * 1000).toISOString();
  const pollWindowIso = new Date(nowMs - 18 * 60 * 1000).toISOString();
  const [recentRatios, recentPollVotes] = await Promise.all([
    db.all<{
      line_id: string;
      avg_ratio: number;
      cnt: number;
    }>(
      `
      SELECT line_id,
             AVG(duration_sec / NULLIF(baseline_at_obs_sec, 0)) AS avg_ratio,
             COUNT(*) AS cnt
      FROM empirical_observations
      WHERE obs_type = 'segment_run'
        AND recorded_at >= ?
        AND baseline_at_obs_sec > 0
      GROUP BY line_id
    `,
      [cutoffIso]
    ),
    db.all<{ line_id: string; obs_type: string; unique_voters: number }>(
      `
      SELECT line_id,
             obs_type,
             COUNT(DISTINCT COALESCE(notes, CAST(id AS TEXT))) AS unique_voters
      FROM empirical_observations
      WHERE obs_type IN ('accuracy_confirm', 'crowd_delay_major')
        AND recorded_at >= ?
      GROUP BY line_id, obs_type
    `,
      [pollWindowIso]
    ),
  ]);

  const slownessByLine = new Map<string, number>();
  for (const rr of recentRatios) {
    if (Number(rr.cnt) >= 1 && rr.avg_ratio) {
      slownessByLine.set(rr.line_id, Number(Number(rr.avg_ratio).toFixed(2)));
    }
  }

  const pollStatsByLine = new Map<
    string,
    { onTime: number; major: number }
  >();
  for (const pv of recentPollVotes) {
    const cur = pollStatsByLine.get(pv.line_id) ?? {
      onTime: 0,
      major: 0,
    };
    const c = Number(pv.unique_voters);
    if (pv.obs_type === "accuracy_confirm") cur.onTime += c;
    else if (pv.obs_type === "crowd_delay_major") cur.major += c;
    pollStatsByLine.set(pv.line_id, cur);
  }

  const linesState = {} as Record<LineId, LineLiveState>;
  for (const row of liveRows) {
    const lid = row.line_id;
    const cov = empiricalSegCountByLine[lid] ?? { emp: 0, total: 1 };
    const coveragePct = Math.round((cov.emp / Math.max(1, cov.total)) * 100);
    const empRatio = isLiveNow ? slownessByLine.get(lid) ?? 1.0 : 1.0;

    const recentAnchor0 =
      row.last_phase_anchor_dir0_at &&
      nowMs - new Date(row.last_phase_anchor_dir0_at).getTime() < 30 * 60 * 1000;
    const recentAnchor1 =
      row.last_phase_anchor_dir1_at &&
      nowMs - new Date(row.last_phase_anchor_dir1_at).getTime() < 30 * 60 * 1000;

    const confidenceTier: 1 | 2 | 3 =
      isLiveNow && (recentAnchor0 || recentAnchor1)
        ? 3
        : isLiveNow && (official.connected || coveragePct > 0)
        ? 2
        : 1;

    // Expire stale official incidents if official feed hasn't refreshed in > 90 minutes (prevents yesterday's alerts staying stuck on cloud hosts)
    const statusAgeMs = row.updated_at
      ? nowMs - new Date(row.updated_at).getTime()
      : Infinity;
    const isFreshOfficial = official.connected || statusAgeMs < 90 * 60 * 1000;
    const useLiveRow = isLiveNow && isFreshOfficial;
    const poll = isLiveNow
      ? pollStatsByLine.get(lid) ?? { onTime: 0, major: 0 }
      : { onTime: 0, major: 0 };

    let effectiveRegime: OperationalRegime = useLiveRow ? row.regime : "REGULAR";
    let statusText = useLiveRow ? row.official_status_text : "Servicio Regular";
    let speedMult = useLiveRow ? Number(row.speed_multiplier) : 1.0;
    let dwellMult = useLiveRow ? Number(row.dwell_multiplier) : 1.0;
    let headwayMult = useLiveRow ? Number(row.headway_multiplier) : 1.0;

    if (effectiveRegime === "REGULAR") {
      // Only trigger alert on excessive stoppage (+15 min) confirmed by >= 3 DISTINCT IPs!
      if (poll.major >= 3 && poll.major > poll.onTime) {
        effectiveRegime = "DELAYED";
        statusText = "Demora +15m (usuarios)";
        speedMult = 1.55;
        dwellMult = 1.45;
        headwayMult = 1.35;
      }
    }

    linesState[lid] = {
      lineId: lid,
      officialStatusText: statusText,
      affectedStationsRaw: useLiveRow ? row.affected_stations_raw : "Ninguna",
      extraInfoRaw: useLiveRow ? row.extra_info_raw : "",
      regime: effectiveRegime,
      speedMultiplier: speedMult,
      dwellMultiplier: dwellMult,
      headwayMultiplier: headwayMult,
      empiricalSlownessRatio: empRatio,
      confidenceTier,
      headwaySec: headwayMap.get(lid) ?? 180,
      phaseOffsetDir0Sec: Number(row.phase_offset_dir0_sec),
      phaseOffsetDir1Sec: Number(row.phase_offset_dir1_sec),
      lastPhaseAnchorDir0At: row.last_phase_anchor_dir0_at,
      lastPhaseAnchorDir1At: row.last_phase_anchor_dir1_at,
      empiricalCoveragePct: coveragePct,
      activeTrainsCount: 0,
      updatedAt: row.updated_at,
    };
  }

  return {
    serverTimeMs: nowMs,
    cdmxIsoTime: cdmx.formattedClock,
    dayType: cdmx.dayType,
    activeTimeBand: activeBand.id,
    activeTimeBandLabel: activeBand.label,
    officialSourceConnected: official.connected,
    officialUpdatedAtLabel: official.updatedAtLabel,
    lines: linesState,
    timings,
    recentObservationsCount: Number(totalObsRow?.total ?? 0),
  };
}

export async function recordEmpiricalMeasurements(
  inputs: EmpiricalMeasurementInput[],
  adminPin?: string,
  voterHash: string = "local"
): Promise<{
  processed: number;
  rejected: number;
  rejectedReasons: string[];
  phaseSnapsApplied: number;
  updatedSegments: string[];
}> {
  const db = await getDbAdapter();
  const network = getStaticNetworkServer();

  const isTrustedAdmin =
    Boolean(process.env.ADMIN_PIN?.trim()) &&
    adminPin?.trim() === process.env.ADMIN_PIN?.trim();

  let processed = 0;
  let rejected = 0;
  const rejectedReasons: string[] = [];
  let phaseSnapsApplied = 0;
  const updatedSegments: string[] = [];

  for (const item of inputs) {
    const obsMs = item.observedAtMs ?? Date.now();
    const obsIso = new Date(obsMs).toISOString();
    const cdmx = getCdmxDateParts(obsMs);
    const band = getActiveTimeBand(cdmx.secondsOfDay);
    const weather = item.weather ?? "dry";
    const observerTag = sanitizeObserverTag(item.observerTag);

    if (item.type === "segment_run" && item.segmentId && item.durationSec) {
      const dur = Number(item.durationSec);

      // Look up true geodesic segment length to enforce anti-troll physics bounds!
      const segMeta = await db.get<{
        length_m: number;
        from_name: string;
        to_name: string;
      }>(`SELECT length_m, from_name, to_name FROM segments WHERE id = ?`, [
        item.segmentId,
      ]);

      if (!segMeta) {
        rejected++;
        rejectedReasons.push(`Tramo no encontrado (${item.segmentId}).`);
        continue;
      }

      const impliedKmh = (Number(segMeta.length_m) / Math.max(1, dur)) * 3.6;
      // Metro CDMX max operational speed never exceeds 80 km/h (commercial avg door-to-door <= 68 km/h)
      if (impliedKmh > 76) {
        rejected++;
        rejectedReasons.push(
          `Filtro físico anti-error: ${dur.toFixed(1)}s en ${Math.round(
            Number(segMeta.length_m)
          )}m implicaría viajar a ${Math.round(
            impliedKmh
          )} km/h. Cronometra de puerta a puerta a bordo del tren.`
        );
        continue;
      }
      if (dur > 600) {
        rejected++;
        rejectedReasons.push(
          `Tiempo mayor a 10 minutos entre estaciones (${Math.round(
            dur
          )}s): corresponde a detención extraordinaria y no altera la base.`
        );
        continue;
      }

      const prof = await db.get<{
        run_time_sec: number;
        base_physics_sec: number;
        p85_run_time_sec: number;
        rain_run_time_sec: number;
        dwell_origin_sec: number;
        sample_count: number;
      }>(
        `
        SELECT run_time_sec, base_physics_sec, p85_run_time_sec, rain_run_time_sec,
               dwell_origin_sec, sample_count
        FROM segment_travel_profiles
        WHERE segment_id = ? AND day_type = ? AND time_band_id = ?
      `,
        [item.segmentId, cdmx.dayType, band.id]
      );

      const baseline = prof ? Number(prof.run_time_sec) : dur;
      await db.run(
        `
        INSERT INTO empirical_observations (
          obs_type, line_id, direction_id, segment_id, station_id,
          day_type, time_band_id, duration_sec, baseline_at_obs_sec,
          weather, observer_tag, notes, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          "segment_run",
          item.lineId,
          item.directionId,
          item.segmentId,
          item.stationId ?? null,
          cdmx.dayType,
          band.id,
          dur,
          baseline,
          weather,
          observerTag,
          item.notes ?? null,
          obsIso,
        ]
      );

      if (prof) {
        const basePhys = Number(prof.base_physics_sec);
        const isExtremeIncident = dur > basePhys * 2.2;
        if (!isExtremeIncident) {
          const newCount = Number(prof.sample_count) + 1;
          const alpha = isTrustedAdmin
            ? 0.45
            : Math.max(0.15, Math.min(0.25, 1 / (newCount + 2)));

          const prevRun = Number(prof.run_time_sec);
          const prevRain = Number(prof.rain_run_time_sec);
          const prevP85 = Number(prof.p85_run_time_sec);

          const newRun =
            weather === "rain"
              ? prevRun
              : Number(((1 - alpha) * prevRun + alpha * dur).toFixed(1));
          const newRain =
            weather === "rain"
              ? Number(((1 - alpha) * prevRain + alpha * dur).toFixed(1))
              : prevRain;
          const newP85 = Math.max(
            Math.round(newRun * 1.15),
            Math.round(0.8 * prevP85 + 0.2 * Math.max(newRun, dur))
          );

          const requiredSamples = isTrustedAdmin ? 1 : 3;
          const conf: ConfidenceSource =
            newCount >= requiredSamples
              ? "empirical_verified"
              : "hybrid_calibrated";

          await db.run(
            `
            UPDATE segment_travel_profiles
            SET run_time_sec = ?,
                p85_run_time_sec = ?,
                rain_run_time_sec = ?,
                sample_count = ?,
                confidence = ?,
                updated_at = ?
            WHERE segment_id = ? AND day_type = ? AND time_band_id = ?
          `,
            [
              newRun,
              newP85,
              newRain,
              newCount,
              conf,
              obsIso,
              item.segmentId,
              cdmx.dayType,
              band.id,
            ]
          );
          updatedSegments.push(item.segmentId);
        }
      }
      processed++;
    } else if (
      item.type === "station_dwell" &&
      item.segmentId &&
      item.durationSec
    ) {
      const dur = Number(item.durationSec);
      if (dur < 6 || dur > 240) {
        rejected++;
        continue;
      }
      const prof = await db.get<{ dwell_origin_sec: number }>(
        `SELECT dwell_origin_sec FROM segment_travel_profiles WHERE segment_id = ? AND day_type = ? AND time_band_id = ?`,
        [item.segmentId, cdmx.dayType, band.id]
      );
      const baseDwell = prof ? Number(prof.dwell_origin_sec) : dur;

      await db.run(
        `
        INSERT INTO empirical_observations (
          obs_type, line_id, direction_id, segment_id, station_id,
          day_type, time_band_id, duration_sec, baseline_at_obs_sec,
          weather, observer_tag, notes, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          "station_dwell",
          item.lineId,
          item.directionId,
          item.segmentId,
          item.stationId ?? null,
          cdmx.dayType,
          band.id,
          dur,
          baseDwell,
          weather,
          observerTag,
          item.notes ?? null,
          obsIso,
        ]
      );

      if (prof && dur <= 150) {
        const blended = Number((0.75 * baseDwell + 0.25 * dur).toFixed(1));
        await db.run(
          `UPDATE segment_travel_profiles SET dwell_origin_sec = ?, updated_at = ? WHERE segment_id = ? AND day_type = ? AND time_band_id = ?`,
          [blended, obsIso, item.segmentId, cdmx.dayType, band.id]
        );
      }
      processed++;
    } else if (item.type === "platform_sighting" && item.stationId) {
      const line = network.lines.find((l) => l.id === item.lineId);
      if (line) {
        const dirKey = String(item.directionId) as "0" | "1";
        const dir = line.directions[dirKey];
        const stIdx = dir.stations.findIndex(
          (s) => s.stationId === item.stationId
        );

        if (stIdx >= 0) {
          // Fast targeted query (only this line's segments & headway, <20ms, zero .gob.mx wait!)
          const prefix = `L${item.lineId}-D${item.directionId}-%`;
          const [segTimings, hwRow] = await Promise.all([
            db.all<{
              segment_id: string;
              run_time_sec: number;
              dwell_origin_sec: number;
            }>(
              `SELECT segment_id, run_time_sec, dwell_origin_sec
               FROM segment_travel_profiles
               WHERE segment_id LIKE ? AND day_type = ? AND time_band_id = ?`,
              [prefix, cdmx.dayType, band.id]
            ),
            db.get<{ headway_sec: number }>(
              `SELECT headway_sec FROM headway_profiles WHERE line_id = ? AND day_type = ? AND time_band_id = ?`,
              [item.lineId, cdmx.dayType, band.id]
            ),
          ]);

          const tMap = new Map(
            segTimings.map((s) => [
              s.segment_id,
              {
                run: Number(s.run_time_sec),
                dwell: Number(s.dwell_origin_sec),
              },
            ])
          );

          let departOffsetFromTerminalSec = 0;
          for (let i = 0; i <= stIdx; i++) {
            const seg = i < dir.segments.length ? dir.segments[i] : null;
            const timing = seg ? tMap.get(seg.id) : undefined;
            const dwell = Math.round(timing ? timing.dwell : 20);
            departOffsetFromTerminalSec += dwell;
            if (i < stIdx && seg) {
              const run = Math.round(timing ? timing.run : 80);
              departOffsetFromTerminalSec += run;
            }
          }

          const headwaySec = Math.max(95, Number(hwRow?.headway_sec ?? 180));
          const serviceStartSec = getServiceStartSec(cdmx.dayType);
          const seedOffset =
            ((line.id.charCodeAt(0) * 37 + item.directionId * 53) % headwaySec) *
            0.5;

          const impliedTerminalDepSec =
            cdmx.secondsOfDay - departOffsetFromTerminalSec;
          const desiredPhase =
            (((impliedTerminalDepSec - serviceStartSec - seedOffset) %
              headwaySec) +
              headwaySec) %
            headwaySec;

          if (item.directionId === 0) {
            await db.run(
              `UPDATE live_line_status SET phase_offset_dir0_sec = ?, last_phase_anchor_dir0_at = ?, updated_at = ? WHERE line_id = ?`,
              [Number(desiredPhase.toFixed(1)), obsIso, obsIso, item.lineId]
            );
          } else {
            await db.run(
              `UPDATE live_line_status SET phase_offset_dir1_sec = ?, last_phase_anchor_dir1_at = ?, updated_at = ? WHERE line_id = ?`,
              [Number(desiredPhase.toFixed(1)), obsIso, obsIso, item.lineId]
            );
          }
          phaseSnapsApplied++;
        }
      }

      await db.run(
        `
        INSERT INTO empirical_observations (
          obs_type, line_id, direction_id, segment_id, station_id,
          day_type, time_band_id, duration_sec, baseline_at_obs_sec,
          weather, observer_tag, notes, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          "platform_sighting",
          item.lineId,
          item.directionId,
          item.segmentId ?? null,
          item.stationId,
          cdmx.dayType,
          band.id,
          null,
          null,
          weather,
          observerTag,
          item.notes ?? null,
          obsIso,
        ]
      );
      processed++;
    } else if (
      (item.type === "accuracy_confirm" ||
        item.type === "in_transit_late" ||
        item.type === "crowd_delay_minor" ||
        item.type === "crowd_delay_major") &&
      item.stationId
    ) {
      const voterKey = `ip:${voterHash}`;
      const dedupWindowIso = new Date(obsMs - 15 * 60 * 1000).toISOString();

      // Remove previous poll vote from the same IP on the same line within last 15 min so 1 person cannot stack multiple votes!
      await db.run(
        `
        DELETE FROM empirical_observations
        WHERE line_id = ?
          AND notes = ?
          AND obs_type IN ('accuracy_confirm', 'in_transit_late', 'crowd_delay_minor', 'crowd_delay_major')
          AND recorded_at >= ?
      `,
        [item.lineId, voterKey, dedupWindowIso]
      );

      const durVal =
        item.type === "accuracy_confirm"
          ? 0
          : item.type === "crowd_delay_major"
          ? 900
          : item.type === "in_transit_late"
          ? 60
          : 240;

      await db.run(
        `
        INSERT INTO empirical_observations (
          obs_type, line_id, direction_id, segment_id, station_id,
          day_type, time_band_id, duration_sec, baseline_at_obs_sec,
          weather, observer_tag, notes, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          item.type,
          item.lineId,
          item.directionId,
          null,
          item.stationId,
          cdmx.dayType,
          band.id,
          durVal,
          item.predictedEtaSec ?? null,
          weather,
          observerTag,
          voterKey,
          obsIso,
        ]
      );
      processed++;
    }
  }

  return {
    processed,
    rejected,
    rejectedReasons,
    phaseSnapsApplied,
    updatedSegments,
  };
}

export async function getRecentEmpiricalObservations(limit: number = 30) {
  const db = await getDbAdapter();
  const [observations, leaderboard] = await Promise.all([
    db.all(
      `
      SELECT o.id, o.obs_type, o.line_id, o.direction_id, o.segment_id,
             o.station_id, o.day_type, o.time_band_id, o.duration_sec,
             o.baseline_at_obs_sec, o.weather, o.observer_tag, o.recorded_at,
             s.from_name, s.to_name
      FROM empirical_observations o
      LEFT JOIN segments s ON s.id = o.segment_id
      ORDER BY o.id DESC
      LIMIT ?
    `,
      [limit]
    ),
    db.all<{ observer_tag: string; total_runs: number }>(
      `
      SELECT observer_tag, COUNT(*) AS total_runs
      FROM empirical_observations
      WHERE obs_type = 'segment_run'
      GROUP BY observer_tag
      ORDER BY total_runs DESC
      LIMIT 8
    `
    ),
  ]);

  return { observations, leaderboard };
}
