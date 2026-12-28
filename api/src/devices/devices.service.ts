import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { bucketDeltas, displayPageCount } from '../common/counter.util';
import { lowestSupplyPercent } from '../common/supplies.util';
import { forecastSupply, type SupplyReading } from '../common/supply-forecast.util';
import { DevicePagesService } from '../common/device-pages.service';
import { totalCounterReadings } from '../common/total-counter-readings';
import { formatPrinterModel } from '../common/printer-model.util';
import { cycleContaining, cyclePeriod } from '../common/billing-cycle.util';

interface DailyPoint {
  date: string;
  pages: number;
}

interface RawSupply {
  description?: string;
  class?: string;
  colorant?: string;
  level?: number;
  max_level?: number;
}

// Raw column names (snake_case) - $queryRaw bypasses Prisma's camelCase
// field mapping, so this mirrors the actual `metrics` table columns.
interface LatestMetricRow {
  id: string;
  device_id: string;
  collected_at: Date;
  online: boolean;
  printer_status: string | null;
  device_status: string | null;
  page_count: bigint | null;
  mono_page_count: bigint | null;
  color_page_count: bigint | null;
  error_state: unknown;
  alerts: unknown;
  supplies: unknown;
  error_message: string | null;
}

@Injectable()
export class DevicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly devicePages: DevicePagesService,
  ) {}

  // customerId narrows visibility: null (tenant-wide user) sees every
  // device in the tenant; set (customer-scoped user) sees only that
  // customer's devices. See User model comment in prisma/schema.prisma.
  async listWithLatestMetric(tenantId: string, customerId: string | null) {
    const devices = await this.prisma.device.findMany({
      where: { tenantId, ...(customerId ? { customerId } : {}) },
      orderBy: { name: 'asc' },
      include: { customer: true },
    });
    if (devices.length === 0) return [];

    const deviceIds = devices.map((d) => d.id);
    // DISTINCT ON is the idiomatic Postgres way to get "latest row per
    // group" in one query - an N+1 loop would also work at this scale but
    // this stays correct as fleets grow.
    const latest = await this.prisma.$queryRaw<LatestMetricRow[]>`
      SELECT DISTINCT ON (device_id)
        id, device_id, collected_at, online, printer_status, device_status,
        page_count, mono_page_count, color_page_count, error_state, alerts, supplies, error_message
      FROM metrics
      WHERE device_id = ANY(${deviceIds})
      ORDER BY device_id, collected_at DESC
    `;
    const byDevice = new Map(latest.map((m) => [m.device_id, m]));

    return devices.map((d) => ({ ...d, latestMetric: byDevice.get(d.id) ?? null }));
  }

  // Devices with no customer assigned yet - see NotificationType.UNASSIGNED_DEVICE.
  // Lightweight on purpose (no latestMetric join): this only feeds a
  // notification body, not a full device page.
  listUnassigned(tenantId: string) {
    return this.prisma.device.findMany({
      where: { tenantId, customerId: null },
      select: { id: true, name: true, printerName: true, customLabel: true, host: true, serialNumber: true },
      orderBy: { lastSeenAt: 'desc' },
    });
  }

  // Devices found outside their agent's network that nobody has confirmed
  // yet - see Device.reviewPending / NotificationType.DEVICE_REVIEW.
  listPendingReview(tenantId: string) {
    return this.prisma.device.findMany({
      where: { tenantId, reviewPending: true },
      select: {
        id: true,
        name: true,
        printerName: true,
        customLabel: true,
        host: true,
        serialNumber: true,
        customerId: true,
        customer: { select: { name: true } },
      },
      orderBy: { firstSeenAt: 'desc' },
    });
  }

  async listMetrics(
    tenantId: string,
    customerId: string | null,
    deviceId: string,
    opts: { limit: number; since?: Date },
  ) {
    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, tenantId, ...(customerId ? { customerId } : {}) },
    });
    if (!device) {
      throw new NotFoundException('device not found');
    }

    return this.prisma.metric.findMany({
      where: {
        deviceId,
        ...(opts.since ? { collectedAt: { gte: opts.since } } : {}),
      },
      orderBy: { collectedAt: 'desc' },
      take: opts.limit,
    });
  }

  // Handles both customer reassignment and the custom label (see
  // Device.customLabel's schema comment) - both tenant-wide actions,
  // callers must check req.customerId === null before calling this. Each
  // field is only touched when actually present in the request body
  // (`!== undefined`, not just falsy) - a PATCH that only sends customLabel
  // must not accidentally unassign the device's customer, and vice versa.
  async update(
    tenantId: string,
    deviceId: string,
    dto: {
      customerId?: string | null;
      customLabel?: string | null;
      manualBaselineDate?: string | null;
      manualBaselinePageCount?: number | null;
      billingExcluded?: boolean;
      minimumChargeOverride?: number | null;
      colorPagePriceOverride?: number | null;
      billEngineCounter?: boolean;
    },
  ) {
    const device = await this.prisma.device.findFirst({ where: { id: deviceId, tenantId } });
    if (!device) {
      throw new NotFoundException('device not found');
    }

    const data: {
      customerId?: string | null;
      customLabel?: string | null;
      manualBaselineDate?: Date | null;
      manualBaselinePageCount?: bigint | null;
      billingExcluded?: boolean;
      reviewPending?: boolean;
      minimumChargeOverride?: number | null;
      colorPagePriceOverride?: number | null;
      billEngineCounter?: boolean;
    } = {};

    if (dto.customerId !== undefined) {
      const customerId = dto.customerId || null;
      if (customerId) {
        const customer = await this.prisma.customer.findFirst({ where: { id: customerId, tenantId } });
        if (!customer) {
          throw new NotFoundException('customer not found');
        }
      }
      data.customerId = customerId;
    }

    if (dto.customLabel !== undefined) {
      data.customLabel = dto.customLabel?.trim() || null;
    }

    // Only meaningful as a pair - a date with no count (or vice versa) can't
    // act as a reading, so either both are present or both are cleared.
    if (dto.manualBaselineDate !== undefined || dto.manualBaselinePageCount !== undefined) {
      if (!dto.manualBaselineDate || dto.manualBaselinePageCount == null) {
        data.manualBaselineDate = null;
        data.manualBaselinePageCount = null;
      } else {
        data.manualBaselineDate = new Date(dto.manualBaselineDate);
        data.manualBaselinePageCount = BigInt(dto.manualBaselinePageCount);
      }
    }

    if (dto.billingExcluded !== undefined) {
      data.billingExcluded = dto.billingExcluded;
      // Either answer is the human review Device.reviewPending waits for.
      data.reviewPending = false;
    }
    if (dto.minimumChargeOverride !== undefined) {
      data.minimumChargeOverride = dto.minimumChargeOverride;
    }
    if (dto.colorPagePriceOverride !== undefined) {
      data.colorPagePriceOverride = dto.colorPagePriceOverride;
    }
    if (dto.billEngineCounter !== undefined) {
      data.billEngineCounter = dto.billEngineCounter;
    }

    return this.prisma.device.update({ where: { id: deviceId }, data });
  }

  // Daily page counts for one device over the trailing `days` days - same
  // reset/glitch-safe delta logic as ContractsService.pagesInPeriod (see
  // common/counter.util.ts), just bucketed by day instead of by billing
  // period, and without a fixed calendar boundary. The last reading of each
  // day is the day's representative value; bucketDeltas turns that sequence
  // into "how many pages happened on this specific day." Also prefers the
  // printed-pages counter over the engine counter when available, same as
  // DevicePagesService.pagesInPeriod - see deviceDailyPageDeltas's comment
  // for why that choice is made once for the whole range, not per reading.
  async pageTrend(tenantId: string, customerId: string | null, deviceId: string, days: number): Promise<DailyPoint[]> {
    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, tenantId, ...(customerId ? { customerId } : {}) },
    });
    if (!device) {
      throw new NotFoundException('device not found');
    }
    return this.deviceDailyPageDeltas(deviceId, days);
  }

  // "How many pages has this device printed since the start of the current
  // calendar month, right now" - same UTC month anchor
  // ContractsService.calculateBilling uses, and the exact same
  // reset/fallback/printed-vs-engine-counter math (via the shared
  // DevicePagesService), but deliberately does NOT need a billing contract
  // to exist - ContractsService.currentPeriodPreview does the equivalent
  // computation but only for a customer that already has one. A tenant
  // that hasn't set up billing yet (or a device with no customer assigned
  // at all) still gets to see real usage.
  async currentMonthPages(tenantId: string, customerId: string | null, deviceId: string) {
    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, tenantId, ...(customerId ? { customerId } : {}) },
      include: { customer: { select: { billingCycleDay: true } } },
    });
    if (!device) {
      throw new NotFoundException('device not found');
    }
    // The customer's own current period when it closes on another day than
    // the 1st (see Customer.billingCycleDay), so this matches its bill.
    const now = new Date();
    const cycleDay = device.customer?.billingCycleDay ?? 1;
    const { year, month } = cycleContaining(now, cycleDay);
    const { periodStart } = cyclePeriod(year, month, cycleDay);
    const result = await this.devicePages.pagesInPeriod(device, periodStart, now);
    return { periodStart: periodStart.toISOString(), periodEnd: now.toISOString(), ...result };
  }

  // "Páginas por impressora" report: every visible device's pages in one
  // calendar month, with the start/end counter readings that prove it - the
  // same layout outsourcing companies keep in their manual spreadsheets
  // (Início / Fim / Quantidade). Same DevicePagesService math as billing,
  // but needs no contract, so it works for any customer and any past month.
  // `month` is a competência: each device's window follows its customer's
  // closing day (see Customer.billingCycleDay), so a customer closing on
  // the 28th shows 28/09 - 27/10 for October, like its invoice. The
  // top-level period is the calendar month, or the filtered customer's own.
  // filterCustomerId narrows a tenant-wide user's view to one customer; a
  // customer-scoped user is always pinned to their own (scopeCustomerId).
  async devicePagesReport(
    tenantId: string,
    scopeCustomerId: string | null,
    year: number,
    month: number,
    filterCustomerId?: string,
  ) {
    const customerId = scopeCustomerId ?? filterCustomerId ?? null;
    const now = new Date();
    const periodOf = (cycleDay: number) => {
      const p = cyclePeriod(year, month, cycleDay);
      return { periodStart: p.periodStart, periodEnd: p.periodEnd < now ? p.periodEnd : now };
    };

    const devices = await this.prisma.device.findMany({
      where: { tenantId, ...(customerId ? { customerId } : {}) },
      include: { customer: { select: { id: true, name: true, billingCycleDay: true } } },
    });
    const filteredCustomer = customerId
      ? await this.prisma.customer.findFirst({ where: { id: customerId, tenantId }, select: { billingCycleDay: true } })
      : null;
    const { periodStart, periodEnd } = periodOf(filteredCustomer?.billingCycleDay ?? 1);
    const rows = await Promise.all(
      devices.map(async (d) => {
        const p = periodOf(d.customer?.billingCycleDay ?? 1);
        const r = await this.devicePages.pagesInPeriod(d, p.periodStart, p.periodEnd);
        // Same leituras as the invoice: the total counter when it explains
        // the pages exactly - see totalCounterReadings.
        const shown = totalCounterReadings(r);
        return {
          deviceId: d.id,
          deviceName: d.customLabel ?? d.printerName ?? d.name ?? d.host,
          printerName: d.printerName ?? d.name,
          model: formatPrinterModel(d.manufacturer, d.model),
          serialNumber: d.serialNumber,
          host: d.host,
          customerId: d.customer?.id ?? null,
          customerName: d.customer?.name ?? null,
          periodStart: p.periodStart.toISOString(),
          periodEnd: p.periodEnd.toISOString(),
          billingExcluded: d.billingExcluded,
          pages: r.pages,
          monoPages: r.monoPages,
          colorPages: r.colorPages,
          startReading: shown.startReading,
          endReading: shown.endReading,
          startReadingAt: shown.usedTotalCounter ? r.engineStartReadingAt : r.startReadingAt,
          endReadingAt: shown.usedTotalCounter ? r.engineEndReadingAt : r.endReadingAt,
          counterReset: r.counterReset,
          usedManualBaseline: r.usedManualBaseline,
        };
      }),
    );
    rows.sort(
      (a, b) =>
        (a.customerName ?? '~').localeCompare(b.customerName ?? '~', 'pt-BR') ||
        a.deviceName.localeCompare(b.deviceName, 'pt-BR'),
    );

    return {
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      totalPages: rows.reduce((sum, r) => sum + r.pages, 0),
      rows,
    };
  }

  // Same as currentMonthPages but summed across every device visible to the
  // caller - the fleet-wide "how much has been printed this month so far"
  // headline, for the dashboard. No contract needed anywhere in the fleet
  // for this to show real numbers, unlike the "receita garantida" panel.
  // Also returns the top-N devices by volume (the per-device figures were
  // already being computed to build the total below - this just stops
  // discarding them) - feeds the dashboard's "Top impressoras" panel
  // without a second, separate query.
  async fleetCurrentMonthPages(tenantId: string, customerId: string | null, topN = 5) {
    const devices = await this.prisma.device.findMany({
      where: { tenantId, ...(customerId ? { customerId } : {}) },
      include: { customer: { select: { name: true } } },
    });
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const perDevice = await Promise.all(
      devices.map(async (d) => ({ device: d, ...(await this.devicePages.pagesInPeriod(d, periodStart, now)) })),
    );
    const totalPages = perDevice.reduce((sum, r) => sum + r.pages, 0);
    const topDevices = [...perDevice]
      .sort((a, b) => b.pages - a.pages)
      .slice(0, topN)
      .filter((r) => r.pages > 0)
      .map((r) => ({
        deviceId: r.device.id,
        printerName: r.device.printerName,
        name: r.device.name,
        customLabel: r.device.customLabel,
        host: r.device.host,
        customerName: r.device.customer?.name ?? null,
        pages: r.pages,
      }));
    return {
      periodStart: periodStart.toISOString(),
      periodEnd: now.toISOString(),
      totalPages,
      deviceCount: devices.length,
      topDevices,
    };
  }

  private async deviceDailyPageDeltas(deviceId: string, days: number): Promise<DailyPoint[]> {
    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);

    const select = { collectedAt: true, pageCount: true, monoPageCount: true, colorPageCount: true } as const;
    const [baseline, inRange] = await Promise.all([
      this.prisma.metric.findFirst({
        where: { deviceId, collectedAt: { lte: start }, pageCount: { gt: 0 } },
        orderBy: { collectedAt: 'desc' },
        select,
      }),
      this.prisma.metric.findMany({
        where: { deviceId, collectedAt: { gt: start, lte: end } },
        orderBy: { collectedAt: 'asc' },
        select,
      }),
    ]);

    // 0/null = counter not read (offline poll) - same rule as
    // DevicePagesService.pagesInPeriod.
    const sequence = [...(baseline ? [baseline] : []), ...inRange].filter(
      (m) => m.pageCount != null && Number(m.pageCount) > 0,
    );

    // Same printed-vs-engine preference as DevicePagesService.pagesInPeriod
    // (see its comment for why they can differ a lot on the same device) -
    // decided once for the whole queried range rather than per reading, so
    // the chart doesn't register a fake multi-thousand-page "drop" the
    // moment a device starts reporting its printed-pages split (which reads
    // far lower than the engine total it replaces) - the same failure mode
    // as the manual-baseline bug in
    // [[project-omniprint-printed-pages-billing-20260909]], just in the
    // trend chart instead of the monthly total.
    const splitReadings = sequence
      .filter((m) => m.monoPageCount != null && m.colorPageCount != null)
      .map((m) => ({ collectedAt: m.collectedAt, value: Number(m.monoPageCount) + Number(m.colorPageCount) }));
    const useSplit = splitReadings.length >= 2;
    const source = useSplit
      ? splitReadings
      : sequence
          .filter((m) => m.pageCount != null)
          .map((m) => ({ collectedAt: m.collectedAt, value: Number(m.pageCount) }));

    // Keep only the last reading of each day (source is ascending, so a
    // later Map.set for the same day key overwrites the earlier one).
    const byDay = new Map<string, number>();
    for (const m of source) {
      byDay.set(m.collectedAt.toISOString().slice(0, 10), m.value);
    }
    const daily = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, value]) => ({ date, value }));

    return bucketDeltas(daily).map((d) => ({ date: d.date, pages: d.delta }));
  }

  // Same shape as pageTrend but summed across every device visible to the
  // caller (respecting the same tenant/customer scoping as the device
  // list) - one line for "how much did the whole fleet print each day."
  // Missing days for a given device just don't contribute that day (no
  // fabricated zero-reading), so the total is always the real sum of
  // whatever data actually exists.
  //
  // Same result as running deviceDailyPageDeltas per device, but Postgres
  // reduces each device's readings to its last one per UTC day first: the
  // per-device version pulled every reading of the window into Node (151k
  // rows for 331 devices over 30 days, ~1.2s of the API's only CPU on the
  // dashboard - measured 2026-11-05). Kept in step with
  // deviceDailyPageDeltas rule by rule (see the comments below).
  async fleetPageTrend(tenantId: string, customerId: string | null, days: number): Promise<DailyPoint[]> {
    const devices = await this.prisma.device.findMany({
      where: { tenantId, ...(customerId ? { customerId } : {}) },
      select: { id: true },
    });
    if (devices.length === 0) return [];
    const deviceIds = devices.map((d) => d.id);
    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);

    type DayRow = { device_id: string; day: string; engine: bigint | null; split: bigint | null; nsplit: number };
    const [baselines, dayRows] = await Promise.all([
      // deviceDailyPageDeltas' `baseline`: last real reading at or before start.
      this.prisma.$queryRaw<Array<{ device_id: string; day: string; page_count: bigint; mono_page_count: bigint | null; color_page_count: bigint | null }>>`
        SELECT DISTINCT ON (device_id) device_id, collected_at::date::text AS day,
          page_count, mono_page_count, color_page_count
        FROM metrics
        WHERE device_id = ANY(${deviceIds}) AND collected_at <= ${start} AND page_count > 0
        ORDER BY device_id, collected_at DESC
      `,
      // Per device and UTC day (collected_at is stored in UTC, the same day
      // key as toISOString().slice(0, 10)): the day's last engine reading,
      // its last reading carrying both split counters, and how many readings
      // carried the split (deviceDailyPageDeltas' useSplit needs >= 2).
      this.prisma.$queryRaw<DayRow[]>`
        SELECT device_id, collected_at::date::text AS day,
          (array_agg(page_count ORDER BY collected_at DESC))[1] AS engine,
          (array_agg(mono_page_count + color_page_count ORDER BY collected_at DESC)
            FILTER (WHERE mono_page_count IS NOT NULL AND color_page_count IS NOT NULL))[1] AS split,
          (count(*) FILTER (WHERE mono_page_count IS NOT NULL AND color_page_count IS NOT NULL))::int AS nsplit
        FROM metrics
        WHERE device_id = ANY(${deviceIds}) AND collected_at > ${start} AND collected_at <= ${end} AND page_count > 0
        GROUP BY 1, 2
      `,
    ]);

    const byDevice = new Map<string, Map<string, { engine: number; split: number | null }>>();
    const splitCount = new Map<string, number>();
    const dayMap = (deviceId: string) => {
      let m = byDevice.get(deviceId);
      if (!m) byDevice.set(deviceId, (m = new Map()));
      return m;
    };
    for (const b of baselines) {
      const hasSplit = b.mono_page_count != null && b.color_page_count != null;
      dayMap(b.device_id).set(b.day, {
        engine: Number(b.page_count),
        split: hasSplit ? Number(b.mono_page_count) + Number(b.color_page_count) : null,
      });
      splitCount.set(b.device_id, hasSplit ? 1 : 0);
    }
    for (const r of dayRows) {
      // The baseline can fall on the same UTC day as the window's first
      // readings (start isn't midnight) - like the Map.set overwrite in
      // deviceDailyPageDeltas, a later reading of the day wins, per series.
      const m = dayMap(r.device_id);
      const prev = m.get(r.day);
      m.set(r.day, {
        engine: Number(r.engine),
        split: r.split != null ? Number(r.split) : (prev?.split ?? null),
      });
      splitCount.set(r.device_id, (splitCount.get(r.device_id) ?? 0) + r.nsplit);
    }

    const perDevice = [...byDevice.entries()].map(([deviceId, days]) => {
      const useSplit = (splitCount.get(deviceId) ?? 0) >= 2;
      const daily = [...days.entries()]
        .map(([date, v]) => ({ date, value: useSplit ? v.split : v.engine }))
        .filter((d): d is { date: string; value: number } => d.value != null)
        .sort((a, b) => a.date.localeCompare(b.date));
      return bucketDeltas(daily).map((d) => ({ date: d.date, pages: d.delta }));
    });

    const totals = new Map<string, number>();
    for (const series of perDevice) {
      for (const point of series) {
        totals.set(point.date, (totals.get(point.date) ?? 0) + point.pages);
      }
    }
    return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, pages]) => ({ date, pages }));
  }

  // Lowest supply level (%) at the last reading of each day - a declining
  // line toward 0 shows real consumption rate, not just "is it low right
  // now." No reset/delta logic needed here (unlike page counts): a supply
  // level is a direct snapshot reading, not a cumulative counter.
  async supplyTrend(tenantId: string, customerId: string | null, deviceId: string, days: number) {
    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, tenantId, ...(customerId ? { customerId } : {}) },
    });
    if (!device) {
      throw new NotFoundException('device not found');
    }

    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
    const metrics = await this.prisma.metric.findMany({
      where: { deviceId, collectedAt: { gte: start, lte: end } },
      orderBy: { collectedAt: 'asc' },
      select: { collectedAt: true, supplies: true },
    });

    const byDay = new Map<string, number | null>();
    for (const m of metrics) {
      byDay.set(m.collectedAt.toISOString().slice(0, 10), lowestSupplyPercent(m.supplies));
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, percent]) => ({ date, percent }));
  }

  // Every device visible to the caller that currently has at least one
  // active alert on its latest metric - the fleet-wide view the dashboard
  // alerts panel needs, versus today's per-device-only alert display.
  async activeAlerts(tenantId: string, customerId: string | null) {
    const devices = await this.listWithLatestMetric(tenantId, customerId);
    const rows: Array<{
      deviceId: string;
      deviceName: string;
      host: string;
      serialNumber: string | null;
      customerId: string | null;
      customerName: string | null;
      pageCount: number | null;
      enginePageCount: bigint | null;
      severity: string;
      code?: number;
      description?: string;
    }> = [];
    for (const device of devices) {
      const alerts = (device.latestMetric?.alerts as Array<{ severity: string; code?: number; description?: string }> | null) ?? [];
      for (const alert of alerts) {
        rows.push({
          deviceId: device.id,
          deviceName: device.customLabel ?? device.printerName ?? device.name ?? device.host,
          host: device.host,
          serialNumber: device.serialNumber,
          customerId: device.customerId,
          customerName: device.customer?.name ?? null,
          pageCount: device.latestMetric
            ? displayPageCount({
                pageCount: device.latestMetric.page_count,
                monoPageCount: device.latestMetric.mono_page_count,
                colorPageCount: device.latestMetric.color_page_count,
              })
            : null,
          enginePageCount: device.latestMetric?.page_count ?? null,
          severity: alert.severity,
          code: alert.code,
          description: alert.description,
        });
      }
    }
    // Critical first, so the most urgent items are always at the top
    // regardless of device order.
    return rows.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1));
  }

  // Per-cartridge forecast for one device: current level, consumption rate,
  // estimated exhaustion date, and whether the most recent replacement (if
  // any, within the lookback window) looks premature. See
  // common/supply-forecast.util.ts for the actual math.
  async supplyForecast(tenantId: string, customerId: string | null, deviceId: string, days: number) {
    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, tenantId, ...(customerId ? { customerId } : {}) },
    });
    if (!device) {
      throw new NotFoundException('device not found');
    }

    const start = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const metrics = await this.prisma.metric.findMany({
      where: { deviceId, collectedAt: { gte: start } },
      orderBy: { collectedAt: 'asc' },
      select: { collectedAt: true, supplies: true },
    });

    const now = new Date();
    return [...this.groupSupplyReadings(metrics)].map(([description, { colorant, readings }]) => ({
      description,
      colorant,
      ...forecastSupply(readings, now),
    }));
  }

  // Fleet-wide version of the above, filtered down to what's actually
  // actionable: a supply running out within `withinDays`, or one that was
  // just replaced early - not every supply on every device, which would
  // mostly be "fine, not low" noise on a dashboard panel.
  async lowSupplyForecast(tenantId: string, customerId: string | null, withinDays: number, lookbackDays: number) {
    const devices = await this.prisma.device.findMany({
      where: { tenantId, ...(customerId ? { customerId } : {}) },
      select: { id: true, name: true, printerName: true, customLabel: true, host: true, customerId: true },
    });

    const start = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);
    const now = new Date();

    // Every field forecastSupply produces, not a trimmed-down summary - the
    // outsource company acts on the concrete numbers (rate, date), not just
    // a status pill, so this list carries all of them through.
    const results: Array<{
      deviceId: string;
      deviceName: string;
      customerId: string | null;
      description: string;
      colorant: string | null;
      currentPercent: number;
      dailyConsumptionPercent: number | null;
      daysRemaining: number | null;
      estimatedEmptyDate: string | null;
      likelyEmptyAlready: boolean;
      premature: boolean;
      leftoverPercent: number | null;
      replacedAt: string | null;
    }> = [];

    const readingsByDevice = await this.forecastInputs(
      devices.map((d) => d.id),
      start,
    );

    for (const device of devices) {
      const deviceName = device.customLabel ?? device.printerName ?? device.name ?? device.host;

      for (const [description, { colorant, readings }] of readingsByDevice.get(device.id) ?? new Map()) {
        const forecast = forecastSupply(readings, now);
        const dueSoon = forecast.daysRemaining != null && forecast.daysRemaining <= withinDays;
        if (dueSoon || forecast.premature) {
          results.push({
            deviceId: device.id,
            deviceName,
            customerId: device.customerId,
            description,
            colorant,
            currentPercent: forecast.currentPercent,
            dailyConsumptionPercent: forecast.dailyConsumptionPercent,
            daysRemaining: forecast.daysRemaining,
            estimatedEmptyDate: forecast.estimatedEmptyDate,
            likelyEmptyAlready: forecast.likelyEmptyAlready,
            premature: forecast.premature,
            leftoverPercent: forecast.replacement?.leftoverPercent ?? null,
            replacedAt: forecast.replacement?.at.toISOString() ?? null,
          });
        }
      }
    }

    return results.sort((a, b) => (a.daysRemaining ?? Infinity) - (b.daysRemaining ?? Infinity));
  }

  // The few readings per supply that forecastSupply's result actually
  // depends on, picked by Postgres - same groups as groupSupplyReadings, but
  // instead of every reading of the lookback (206k metrics for 331 devices
  // over 90 days, ~2.6s decoding supplies JSON on the API's only CPU -
  // measured 2026-11-05) only: the last reading, and either the last
  // replacement jump plus the reading right before it, or the first reading
  // when there's no jump. forecastSupply only ever looks at those (current =
  // last; segment = last jump..last, using its first and last readings and
  // whether it has >= 2; leftover = the reading before the jump), so its
  // result is identical - checked against the full-history version on the
  // real production fleet.
  // `runs` first drops readings whose supplies JSON is identical to both
  // neighbours (most polls - only ~10% change anything); keeping each run's
  // first and last reading preserves every jump, segment start and the
  // series' last reading.
  // REPLACEMENT_JUMP_THRESHOLD (15) is mirrored here: keep in step with
  // common/supply-forecast.util.ts.
  private async forecastInputs(
    deviceIds: string[],
    start: Date,
  ): Promise<Map<string, Map<string, { colorant: string | null; readings: SupplyReading[] }>>> {
    const result = new Map<string, Map<string, { colorant: string | null; readings: SupplyReading[] }>>();
    if (deviceIds.length === 0) return result;
    const rows = await this.prisma.$queryRaw<
      Array<{ device_id: string; description: string; colorant: string | null; collected_at: Date; pct: number }>
    >`
      WITH runs AS (
        SELECT device_id, collected_at, supplies,
          supplies IS DISTINCT FROM lag(supplies) OVER r AS starts_run,
          supplies IS DISTINCT FROM lead(supplies) OVER r AS ends_run
        FROM metrics
        WHERE device_id = ANY(${deviceIds}) AND collected_at >= ${start}
        WINDOW r AS (PARTITION BY device_id ORDER BY collected_at)
      )
      SELECT device_id, description, colorant, collected_at, pct FROM (
        SELECT *, max(CASE WHEN jump >= 15 THEN rn END) OVER (PARTITION BY device_id, description) AS jrn FROM (
          SELECT m.device_id, m.collected_at, e.value->>'description' AS description,
            (e.value->>'level')::float8 / (e.value->>'max_level')::float8 * 100 AS pct,
            (e.value->>'level')::float8 / (e.value->>'max_level')::float8 * 100
              - lag((e.value->>'level')::float8 / (e.value->>'max_level')::float8 * 100) OVER g AS jump,
            row_number() OVER g AS rn,
            count(*) OVER (PARTITION BY m.device_id, e.value->>'description') AS cnt,
            first_value(e.value->>'colorant') OVER g AS colorant,
            first_value(m.collected_at) OVER g AS first_seen,
            first_value(e.idx) OVER g AS first_idx
          FROM runs m
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.supplies) = 'array' THEN m.supplies ELSE '[]'::jsonb END
          ) WITH ORDINALITY e(value, idx)
          WHERE (m.starts_run OR m.ends_run)
            AND e.value->>'class' = 'supply' AND coalesce(e.value->>'description', '') <> ''
            AND jsonb_typeof(e.value->'level') = 'number' AND jsonb_typeof(e.value->'max_level') = 'number'
            AND (e.value->>'max_level')::float8 > 0
          WINDOW g AS (PARTITION BY m.device_id, e.value->>'description' ORDER BY m.collected_at)
        ) x
      ) y
      WHERE rn = cnt OR (jrn IS NULL AND rn = 1) OR rn = jrn OR rn = jrn - 1
      -- Supplies in the order they first appear (then their position in the
      -- reading), like groupSupplyReadings' Map insertion order - keeps the
      -- final sort's ties in the same order as before.
      ORDER BY device_id, first_seen, first_idx, collected_at
    `;
    for (const r of rows) {
      let bySupply = result.get(r.device_id);
      if (!bySupply) result.set(r.device_id, (bySupply = new Map()));
      let group = bySupply.get(r.description);
      if (!group) bySupply.set(r.description, (group = { colorant: r.colorant, readings: [] }));
      group.readings.push({ collectedAt: r.collected_at, percent: r.pct });
    }
    return result;
  }

  private groupSupplyReadings(
    metrics: Array<{ collectedAt: Date; supplies: unknown }>,
  ): Map<string, { colorant: string | null; readings: SupplyReading[] }> {
    const bySupply = new Map<string, { colorant: string | null; readings: SupplyReading[] }>();
    for (const m of metrics) {
      const supplies = Array.isArray(m.supplies) ? (m.supplies as RawSupply[]) : [];
      for (const s of supplies) {
        if (s.class !== 'supply' || !s.description || !s.max_level || s.max_level <= 0 || s.level == null) {
          continue;
        }
        const key = s.description;
        if (!bySupply.has(key)) {
          bySupply.set(key, { colorant: s.colorant ?? null, readings: [] });
        }
        bySupply.get(key)!.readings.push({ collectedAt: m.collectedAt, percent: (s.level / s.max_level) * 100 });
      }
    }
    return bySupply;
  }
}
