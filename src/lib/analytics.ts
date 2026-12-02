const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_TZ_OFFSET_MINUTES = -12 * 60;
const MAX_TZ_OFFSET_MINUTES = 14 * 60;

export type AnalyticsPeriodKey = "7d" | "30d" | "90d" | "all";

export const ANALYTICS_PERIODS: {
  key: AnalyticsPeriodKey;
  labelFr: string;
  labelEn: string;
  days: number | null;
}[] = [
  { key: "7d", labelFr: "7 jours", labelEn: "7 days", days: 7 },
  { key: "30d", labelFr: "30 jours", labelEn: "30 days", days: 30 },
  { key: "90d", labelFr: "90 jours", labelEn: "90 days", days: 90 },
  { key: "all", labelFr: "Tout l'historique", labelEn: "All time", days: null },
];

export type AnalyticsDailyPoint = {
  dateKey: string;
  date: string;
  fullDate: string;
  rev: number;
  paidCount: number;
  totalCount: number;
};

export type AnalyticsRangeResult<T> = {
  period: AnalyticsPeriodKey;
  selectedDays: number | null;
  cutoffMs: number;
  prevCutoffMs: number;
  filteredOrders: T[];
  previousOrders: T[];
  paidOrders: T[];
  prevPaidOrders: T[];
  pendingOrders: T[];
  dailyData: AnalyticsDailyPoint[];
  hasSales: boolean;
};

function formatLocalDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatAxisDateLabel(d: Date, includeYear: boolean): string {
  const day = String(d.getDate()).padStart(2, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  if (!includeYear) return `${day}/${m}`;
  const yy = String(d.getFullYear()).slice(-2);
  return `${day}/${m}/${yy}`;
}

function formatFullDateLabel(d: Date): string {
  const day = String(d.getDate()).padStart(2, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${day}/${m}/${d.getFullYear()}`;
}

export function getAnalyticsChartTitle(
  period: AnalyticsPeriodKey,
  locale: "fr" | "en" = "en",
): string {
  if (locale === "fr") {
    switch (period) {
      case "7d":
        return "Ventes quotidiennes (7 derniers jours)";
      case "30d":
        return "Ventes quotidiennes (30 derniers jours)";
      case "90d":
        return "Ventes quotidiennes (90 derniers jours)";
      case "all":
        return "Ventes quotidiennes (Tout l'historique)";
    }
  }
  switch (period) {
    case "7d":
      return "Daily Sales (Last 7 Days)";
    case "30d":
      return "Daily Sales (Last 30 Days)";
    case "90d":
      return "Daily Sales (Last 90 Days)";
    case "all":
      return "Daily Sales (All Time)";
  }
}

/**
 * Evenly spaced x-axis label indices so 7-day charts show every day while
 * 30-day, 90-day, and multi-month All-Time charts stay clean and legible.
 */
export function selectChartAxisIndices(totalBars: number, maxTicks = 7): Set<number> {
  const indices = new Set<number>();
  if (totalBars <= 0) return indices;
  if (totalBars <= maxTicks) {
    for (let i = 0; i < totalBars; i++) indices.add(i);
    return indices;
  }
  const slots = Math.max(2, maxTicks);
  for (let k = 0; k < slots; k++) {
    indices.add(Math.round((k * (totalBars - 1)) / (slots - 1)));
  }
  return indices;
}

/**
 * Single source of truth for Analytics period filtering and daily sales series.
 * - 7d  -> exact last 7 calendar days ending today
 * - 30d -> exact last 30 calendar days ending today
 * - 90d -> exact last 90 calendar days ending today
 * - all -> complete history from the earliest order date through today (not capped)
 */
export function computeAnalyticsRange<
  T extends { createdAt: string; status: string; totalCents: number },
>(
  orders: T[],
  period: AnalyticsPeriodKey,
  nowMs: number = Date.now(),
): AnalyticsRangeResult<T> {
  const periodDef = ANALYTICS_PERIODS.find((p) => p.key === period);
  const selectedDays = periodDef ? periodDef.days : 30;

  const nowDate = new Date(nowMs);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());

  let startDate: Date | null = null;
  let endDate: Date = todayStart;
  let cutoffMs = 0;
  let prevCutoffMs = 0;

  if (selectedDays !== null) {
    startDate = new Date(
      todayStart.getFullYear(),
      todayStart.getMonth(),
      todayStart.getDate() - (selectedDays - 1),
    );
    cutoffMs = startDate.getTime();
    const prevStart = new Date(
      startDate.getFullYear(),
      startDate.getMonth(),
      startDate.getDate() - selectedDays,
    );
    prevCutoffMs = prevStart.getTime();
  } else {
    let minOrderMs = Infinity;
    let maxOrderMs = nowMs;
    for (const o of orders) {
      const t = new Date(o.createdAt).getTime();
      if (!Number.isFinite(t)) continue;
      if (t < minOrderMs) minOrderMs = t;
      if (t > maxOrderMs) maxOrderMs = t;
    }
    if (Number.isFinite(minOrderMs)) {
      const earliest = new Date(minOrderMs);
      startDate = new Date(earliest.getFullYear(), earliest.getMonth(), earliest.getDate());
      const latest = new Date(maxOrderMs);
      endDate = new Date(latest.getFullYear(), latest.getMonth(), latest.getDate());
    }
  }

  const filteredOrders =
    selectedDays !== null
      ? orders.filter((o) => {
          const t = new Date(o.createdAt).getTime();
          return Number.isFinite(t) && t >= cutoffMs;
        })
      : orders.filter((o) => Number.isFinite(new Date(o.createdAt).getTime()));

  const previousOrders =
    selectedDays !== null
      ? orders.filter((o) => {
          const t = new Date(o.createdAt).getTime();
          return Number.isFinite(t) && t >= prevCutoffMs && t < cutoffMs;
        })
      : [];

  const isCompletedSale = (status: string) => status === "PAID" || status === "DELIVERED";

  const paidOrders = filteredOrders.filter((o) => isCompletedSale(o.status));
  const prevPaidOrders = previousOrders.filter((o) => isCompletedSale(o.status));
  const pendingOrders = filteredOrders.filter(
    (o) => o.status === "NEW" || o.status === "CONFIRMED",
  );

  // Aggregate order totals per local calendar day in O(N)
  const buckets = new Map<string, { rev: number; paidCount: number; totalCount: number }>();
  for (const o of filteredOrders) {
    const d = new Date(o.createdAt);
    if (Number.isNaN(d.getTime())) continue;
    const key = formatLocalDateKey(d);
    const entry = buckets.get(key) ?? { rev: 0, paidCount: 0, totalCount: 0 };
    entry.totalCount += 1;
    if (isCompletedSale(o.status)) {
      entry.paidCount += 1;
      entry.rev += Math.max(0, o.totalCents);
    }
    buckets.set(key, entry);
  }

  const dailyData: AnalyticsDailyPoint[] = [];
  if (startDate !== null) {
    const includeYear = startDate.getFullYear() !== endDate.getFullYear();
    let cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    const endTime = endDate.getTime();
    while (cursor.getTime() <= endTime) {
      const key = formatLocalDateKey(cursor);
      const bucket = buckets.get(key);
      dailyData.push({
        dateKey: key,
        date: formatAxisDateLabel(cursor, includeYear),
        fullDate: formatFullDateLabel(cursor),
        rev: bucket?.rev ?? 0,
        paidCount: bucket?.paidCount ?? 0,
        totalCount: bucket?.totalCount ?? 0,
      });
      cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1);
    }
  }

  const hasSales = paidOrders.length > 0;

  return {
    period,
    selectedDays,
    cutoffMs,
    prevCutoffMs,
    filteredOrders,
    previousOrders,
    paidOrders,
    prevPaidOrders,
    pendingOrders,
    dailyData,
    hasSales,
  };
}

export type DailyRevenuePoint = {
  dateKey: string;
  label: string;
  start: Date;
  endExclusive: Date;
  revenueCents: number;
  orderCount: number;
};

export type DailyRevenueWindow = {
  from: Date;
  toExclusive: Date;
  tzOffsetMinutes: number;
  days: DailyRevenuePoint[];
};

/**
 * Build calendar-day boundaries for a merchant's fixed UTC offset.
 * Prisma stores timestamps as instants; shifting by the saved vendor offset
 * before reading UTC date parts keeps grouping independent of the server TZ.
 */
export function buildDailyRevenueWindow(
  now: Date,
  tzOffsetMinutes: number,
  dayCount: number,
): DailyRevenueWindow {
  if (!Number.isInteger(dayCount) || dayCount < 1 || dayCount > 3660) {
    throw new RangeError("dayCount must be an integer between 1 and 3660");
  }

  const offset = Number.isFinite(tzOffsetMinutes)
    ? Math.max(MIN_TZ_OFFSET_MINUTES, Math.min(MAX_TZ_OFFSET_MINUTES, Math.round(tzOffsetMinutes)))
    : 0;
  const offsetMs = offset * 60_000;
  const localNow = new Date(now.getTime() + offsetMs);
  const localTodayStart =
    Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - offsetMs;
  const fromMs = localTodayStart - (dayCount - 1) * DAY_MS;
  const toMs = localTodayStart + DAY_MS;

  const days = Array.from({ length: dayCount }, (_, index) => {
    const startMs = fromMs + index * DAY_MS;
    const localDate = new Date(startMs + offsetMs);
    const year = localDate.getUTCFullYear();
    const month = String(localDate.getUTCMonth() + 1).padStart(2, "0");
    const day = String(localDate.getUTCDate()).padStart(2, "0");

    return {
      dateKey: `${year}-${month}-${day}`,
      label: `${day}/${month}`,
      start: new Date(startMs),
      endExclusive: new Date(startMs + DAY_MS),
      revenueCents: 0,
      orderCount: 0,
    };
  });

  return {
    from: new Date(fromMs),
    toExclusive: new Date(toMs),
    tzOffsetMinutes: offset,
    days,
  };
}

export function buildDailyRevenueSeries(
  orders: Array<{ createdAt: Date; totalCents: number }>,
  window: DailyRevenueWindow,
): DailyRevenuePoint[] {
  const byDate = new Map(window.days.map((day) => [day.dateKey, day]));
  const offsetMs = window.tzOffsetMinutes * 60_000;

  for (const order of orders) {
    const timestamp = order.createdAt.getTime();
    if (
      !Number.isFinite(timestamp) ||
      timestamp < window.from.getTime() ||
      timestamp >= window.toExclusive.getTime()
    ) {
      continue;
    }

    const localDate = new Date(timestamp + offsetMs);
    const key = `${localDate.getUTCFullYear()}-${String(localDate.getUTCMonth() + 1).padStart(2, "0")}-${String(localDate.getUTCDate()).padStart(2, "0")}`;
    const day = byDate.get(key);
    if (!day) continue;

    day.revenueCents += Math.max(0, order.totalCents);
    day.orderCount += 1;
  }

  return window.days;
}

export function buildLocalHourBuckets(
  orders: Array<{ createdAt: Date }>,
  tzOffsetMinutes: number,
): number[] {
  const offset = Number.isFinite(tzOffsetMinutes)
    ? Math.max(MIN_TZ_OFFSET_MINUTES, Math.min(MAX_TZ_OFFSET_MINUTES, Math.round(tzOffsetMinutes)))
    : 0;
  const buckets = Array.from({ length: 24 }, () => 0);

  for (const order of orders) {
    const timestamp = order.createdAt.getTime();
    if (!Number.isFinite(timestamp)) continue;
    const localDate = new Date(timestamp + offset * 60_000);
    buckets[localDate.getUTCHours()] += 1;
  }

  return buckets;
}
