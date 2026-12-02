import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  computeAnalyticsRange,
  getAnalyticsChartTitle,
  selectChartAxisIndices,
} from "../src/lib/analytics";

type SampleOrder = {
  id: string;
  createdAt: string;
  status: string;
  totalCents: number;
};

// Fixed reference point: 2026-12-02 14:00:00 local time
const REF_NOW = new Date(2026, 11, 2, 14, 0, 0).getTime();

function daysBeforeRef(daysAgo: number): string {
  const d = new Date(2026, 11, 2 - daysAgo, 11, 30, 0);
  return d.toISOString();
}

const HISTORICAL_ORDERS: SampleOrder[] = [
  // Within 7 days (2 days ago)
  { id: "ord-2d", createdAt: daysBeforeRef(2), status: "PAID", totalCents: 10000 },
  // Within 30 days, outside 7 days (18 days ago)
  { id: "ord-18d", createdAt: daysBeforeRef(18), status: "DELIVERED", totalCents: 25000 },
  // Within 90 days, outside 30 days (60 days ago)
  { id: "ord-60d", createdAt: daysBeforeRef(60), status: "PAID", totalCents: 40000 },
  // Older than 90 days (150 days ago — All Time only)
  { id: "ord-150d", createdAt: daysBeforeRef(150), status: "DELIVERED", totalCents: 80000 },
];

describe("Analytics date range selection (7d / 30d / 90d / All Time)", () => {
  test("Test 1: 7 days returns 7 daily points, matching title, and only 7-day sales", () => {
    const res = computeAnalyticsRange(HISTORICAL_ORDERS, "7d", REF_NOW);
    assert.equal(getAnalyticsChartTitle("7d", "en"), "Daily Sales (Last 7 Days)");
    assert.equal(getAnalyticsChartTitle("7d", "fr"), "Ventes quotidiennes (7 derniers jours)");
    assert.equal(res.dailyData.length, 7);
    assert.equal(res.hasSales, true);

    const chartRevenue = res.dailyData.reduce((sum, d) => sum + d.rev, 0);
    assert.equal(chartRevenue, 10000);
    assert.equal(res.paidOrders.length, 1);
  });

  test("Test 2: 30 days returns 30 daily points (never 14), matching title, and differs from 7d", () => {
    const res7 = computeAnalyticsRange(HISTORICAL_ORDERS, "7d", REF_NOW);
    const res30 = computeAnalyticsRange(HISTORICAL_ORDERS, "30d", REF_NOW);

    assert.equal(getAnalyticsChartTitle("30d", "en"), "Daily Sales (Last 30 Days)");
    assert.equal(getAnalyticsChartTitle("30d", "fr"), "Ventes quotidiennes (30 derniers jours)");
    assert.equal(res30.dailyData.length, 30);
    assert.notEqual(res30.dailyData.length, 14);
    assert.equal(res30.hasSales, true);

    const rev7 = res7.dailyData.reduce((sum, d) => sum + d.rev, 0);
    const rev30 = res30.dailyData.reduce((sum, d) => sum + d.rev, 0);
    assert.equal(rev30, 35000);
    assert.notEqual(rev30, rev7);
  });

  test("Test 3: 90 days returns 90 daily points (never 14), matching title, and differs from 30d", () => {
    const res30 = computeAnalyticsRange(HISTORICAL_ORDERS, "30d", REF_NOW);
    const res90 = computeAnalyticsRange(HISTORICAL_ORDERS, "90d", REF_NOW);

    assert.equal(getAnalyticsChartTitle("90d", "en"), "Daily Sales (Last 90 Days)");
    assert.equal(getAnalyticsChartTitle("90d", "fr"), "Ventes quotidiennes (90 derniers jours)");
    assert.equal(res90.dailyData.length, 90);
    assert.notEqual(res90.dailyData.length, 14);
    assert.equal(res90.hasSales, true);

    const rev30 = res30.dailyData.reduce((sum, d) => sum + d.rev, 0);
    const rev90 = res90.dailyData.reduce((sum, d) => sum + d.rev, 0);
    assert.equal(rev90, 75000);
    assert.notEqual(rev90, rev30);
  });

  test("Test 4: All time spans complete available history without 14/30/90 cap", () => {
    const resAll = computeAnalyticsRange(HISTORICAL_ORDERS, "all", REF_NOW);

    assert.equal(getAnalyticsChartTitle("all", "en"), "Daily Sales (All Time)");
    assert.equal(getAnalyticsChartTitle("all", "fr"), "Ventes quotidiennes (Tout l'historique)");
    // Earliest order is 150 days before REF_NOW -> 151 calendar days inclusive
    assert.equal(resAll.dailyData.length, 151);
    assert.ok(resAll.dailyData.length > 90);
    assert.equal(resAll.hasSales, true);

    const revAll = resAll.dailyData.reduce((sum, d) => sum + d.rev, 0);
    assert.equal(revAll, 155000);
    assert.equal(resAll.paidOrders.length, 4);
  });

  test("Test 5: No-data state reports hasSales=false and never fabricates revenue", () => {
    // Empty order list
    const emptyAll = computeAnalyticsRange([], "all", REF_NOW);
    assert.equal(emptyAll.hasSales, false);
    assert.equal(emptyAll.dailyData.length, 0);

    // Only historical order is 60 days ago -> 7d and 30d have no sales
    const oldOnly = [{ id: "old", createdAt: daysBeforeRef(60), status: "PAID", totalCents: 50000 }];
    const empty7 = computeAnalyticsRange(oldOnly, "7d", REF_NOW);
    const empty30 = computeAnalyticsRange(oldOnly, "30d", REF_NOW);
    const active90 = computeAnalyticsRange(oldOnly, "90d", REF_NOW);

    assert.equal(empty7.hasSales, false);
    assert.equal(empty7.dailyData.reduce((s, d) => s + d.rev, 0), 0);
    assert.equal(empty30.hasSales, false);
    assert.equal(empty30.dailyData.reduce((s, d) => s + d.rev, 0), 0);
    assert.equal(active90.hasSales, true);
    assert.equal(active90.dailyData.reduce((s, d) => s + d.rev, 0), 50000);

    // Unpaid order alone does not count as completed sales revenue
    const unpaidOnly = [{ id: "new-1", createdAt: daysBeforeRef(1), status: "NEW", totalCents: 12000 }];
    const unpaidRes = computeAnalyticsRange(unpaidOnly, "7d", REF_NOW);
    assert.equal(unpaidRes.hasSales, false);
    assert.equal(unpaidRes.dailyData.reduce((s, d) => s + d.rev, 0), 0);
  });

  test("selectChartAxisIndices keeps all 7 labels for 7d and thins larger ranges cleanly", () => {
    const idx7 = selectChartAxisIndices(7, 7);
    assert.equal(idx7.size, 7);

    const idx30 = selectChartAxisIndices(30, 7);
    assert.equal(idx30.size, 7);
    assert.ok(idx30.has(0));
    assert.ok(idx30.has(29));

    const idx90 = selectChartAxisIndices(90, 7);
    assert.equal(idx90.size, 7);
    assert.ok(idx90.has(0));
    assert.ok(idx90.has(89));
  });
});

