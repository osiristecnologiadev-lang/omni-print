import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DevicePagesService } from '../common/device-pages.service';
import { totalCounterReadings } from '../common/total-counter-readings';
import { allocateUsageRevenue } from '../common/revenue-allocation.util';
import { BillingPeriod, competenciaKey, cycleContaining, cyclePeriod, lastClosedCycle } from '../common/billing-cycle.util';
import { CreateContractDto } from './dto/create-contract.dto';
import { UpdateContractDto } from './dto/update-contract.dto';

@Injectable()
export class ContractsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly devicePages: DevicePagesService,
  ) {}

  async requireCustomer(tenantId: string, customerId: string) {
    const customer = await this.prisma.customer.findFirst({ where: { id: customerId, tenantId } });
    if (!customer) {
      throw new NotFoundException('customer not found');
    }
    return customer;
  }

  async list(tenantId: string, customerId: string) {
    await this.requireCustomer(tenantId, customerId);
    return this.prisma.contract.findMany({
      where: { tenantId, customerId },
      orderBy: { startDate: 'desc' },
    });
  }

  async getActive(tenantId: string, customerId: string) {
    await this.requireCustomer(tenantId, customerId);
    return this.prisma.contract.findFirst({
      where: { tenantId, customerId, status: 'ACTIVE' },
      orderBy: { startDate: 'desc' },
    });
  }

  // Renegotiating: expires whatever was ACTIVE before this new contract's
  // start date rather than allowing two ACTIVE rows for the same customer
  // at once - see Contract's comment in prisma/schema.prisma for why this
  // is modeled as history rather than overwritten fields.
  async create(tenantId: string, customerId: string, dto: CreateContractDto) {
    await this.requireCustomer(tenantId, customerId);

    const startDate = new Date(dto.startDate);

    const currentActive = await this.prisma.contract.findFirst({
      where: { tenantId, customerId, status: 'ACTIVE' },
    });
    if (currentActive) {
      await this.prisma.contract.update({
        where: { id: currentActive.id },
        data: { status: 'EXPIRED', endDate: currentActive.endDate ?? startDate },
      });
    }

    return this.prisma.contract.create({
      data: {
        tenantId,
        customerId,
        pricingModel: dto.pricingModel,
        startDate,
        endDate: dto.endDate ? new Date(dto.endDate) : null,
        billingDay: dto.billingDay,
        fixedFee: dto.fixedFee,
        includedPagesMono: dto.includedPagesMono,
        includedPagesColor: dto.includedPagesColor,
        overagePriceMono: dto.overagePriceMono,
        overagePriceColor: dto.overagePriceColor,
        pricePerPageMono: dto.pricePerPageMono,
        pricePerPageColor: dto.pricePerPageColor,
        minimumPagesMono: dto.minimumPagesMono,
        minimumPagesColor: dto.minimumPagesColor,
        minimumChargePerDevice: dto.minimumChargePerDevice,
        setupFee: dto.setupFee,
        earlyTerminationFee: dto.earlyTerminationFee,
        adjustmentIndex: dto.adjustmentIndex,
        notes: dto.notes,
      },
    });
  }

  // Only the active contract can be edited in place - fixing a typo or a
  // date, not a pricing renegotiation (that goes through create(), which
  // preserves history).
  async update(tenantId: string, customerId: string, contractId: string, dto: UpdateContractDto) {
    await this.requireCustomer(tenantId, customerId);
    const contract = await this.prisma.contract.findFirst({ where: { id: contractId, tenantId, customerId } });
    if (!contract) {
      throw new NotFoundException('contract not found');
    }
    if (contract.status !== 'ACTIVE') {
      throw new ForbiddenException('only the active contract can be edited - create a new one to renegotiate terms');
    }

    return this.prisma.contract.update({
      where: { id: contractId },
      data: {
        ...(dto.pricingModel !== undefined ? { pricingModel: dto.pricingModel } : {}),
        ...(dto.startDate ? { startDate: new Date(dto.startDate) } : {}),
        ...(dto.endDate !== undefined ? { endDate: dto.endDate ? new Date(dto.endDate) : null } : {}),
        ...(dto.billingDay !== undefined ? { billingDay: dto.billingDay } : {}),
        ...(dto.fixedFee !== undefined ? { fixedFee: dto.fixedFee } : {}),
        ...(dto.includedPagesMono !== undefined ? { includedPagesMono: dto.includedPagesMono } : {}),
        ...(dto.includedPagesColor !== undefined ? { includedPagesColor: dto.includedPagesColor } : {}),
        ...(dto.overagePriceMono !== undefined ? { overagePriceMono: dto.overagePriceMono } : {}),
        ...(dto.overagePriceColor !== undefined ? { overagePriceColor: dto.overagePriceColor } : {}),
        ...(dto.pricePerPageMono !== undefined ? { pricePerPageMono: dto.pricePerPageMono } : {}),
        ...(dto.pricePerPageColor !== undefined ? { pricePerPageColor: dto.pricePerPageColor } : {}),
        ...(dto.minimumPagesMono !== undefined ? { minimumPagesMono: dto.minimumPagesMono } : {}),
        ...(dto.minimumPagesColor !== undefined ? { minimumPagesColor: dto.minimumPagesColor } : {}),
        ...(dto.minimumChargePerDevice !== undefined ? { minimumChargePerDevice: dto.minimumChargePerDevice } : {}),
        ...(dto.setupFee !== undefined ? { setupFee: dto.setupFee } : {}),
        ...(dto.earlyTerminationFee !== undefined ? { earlyTerminationFee: dto.earlyTerminationFee } : {}),
        ...(dto.adjustmentIndex !== undefined ? { adjustmentIndex: dto.adjustmentIndex } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
      },
    });
  }

  async cancel(tenantId: string, customerId: string, contractId: string) {
    await this.requireCustomer(tenantId, customerId);
    const contract = await this.prisma.contract.findFirst({ where: { id: contractId, tenantId, customerId } });
    if (!contract) {
      throw new NotFoundException('contract not found');
    }
    return this.prisma.contract.update({
      where: { id: contractId },
      data: { status: 'CANCELLED', endDate: contract.endDate ?? new Date() },
    });
  }

  // One competência's period for this customer, following its
  // billingCycleDay (see common/billing-cycle.util.ts). After the day is
  // changed, the first period on the new cycle is stitched onto the last
  // invoice instead of overlapping it or leaving days unbilled: it starts
  // right after that invoice ended (e.g. day 1 -> 28 with September already
  // invoiced: October is 01/10 - 27/10, not 28/09 - 27/10). In steady state
  // the previous invoice already ends right before periodStart, so nothing
  // moves; a month skipped entirely (no contract) isn't stitched over.
  async periodFor(customer: { id: string; billingCycleDay: number }, year: number, month: number): Promise<BillingPeriod> {
    const period = cyclePeriod(year, month, customer.billingCycleDay);
    const previous = await this.prisma.invoice.findFirst({
      where: { customerId: customer.id, status: { not: 'CANCELLED' }, periodEnd: { lt: period.periodEnd } },
      orderBy: { periodEnd: 'desc' },
      select: { periodEnd: true },
    });
    if (!previous) {
      return period;
    }
    const previousCompetencia = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10);
    if (previous.periodEnd >= period.periodStart || competenciaKey(previous.periodEnd) === previousCompetencia) {
      return { periodStart: new Date(previous.periodEnd.getTime() + 1), periodEnd: period.periodEnd };
    }
    return period;
  }

  // Computes what's owed for one competência (a calendar month, or the
  // customer's own cycle - see periodFor), using whichever contract
  // covered the start of that month (so re-running this for a past month
  // stays correct even after a renegotiation). The formula depends on
  // pricingModel - see Contract's schema comment for what each model means
  // and the mono/color billing simplification every model relies on.
  // This is the ad hoc *preview* (used by the on-screen calculator for any
  // month, including ones with no persisted invoice yet) - InvoicesService
  // calls resolveBilling directly to build the row it actually persists.
  async calculateBilling(tenantId: string, customerId: string, year: number, month: number) {
    const customer = await this.requireCustomer(tenantId, customerId);
    const { periodStart, periodEnd } = await this.periodFor(customer, year, month);
    return this.resolveBilling(tenantId, customerId, periodStart, periodEnd);
  }

  // "How much is already earned this month, right now" - not a final
  // invoice (that only exists once the month closes and
  // InvoicesService.generateDueInvoices runs), just resolveBilling run
  // against the still-open current month with periodEnd = now instead of
  // the month's last instant. Same math, same per-device meter-reading
  // proof, just a shorter (in-progress) window - lets the outsourcing
  // tenant see "what's guaranteed so far" without waiting for the period
  // to close, and updates every time real usage data comes in.
  async currentPeriodPreview(tenantId: string, customerId: string) {
    const customer = await this.requireCustomer(tenantId, customerId);
    const now = new Date();
    const { year, month } = cycleContaining(now, customer.billingCycleDay);
    const { periodStart } = await this.periodFor(customer, year, month);
    return this.resolveBilling(tenantId, customerId, periodStart, now);
  }

  // Same idea as currentPeriodPreview, summed across every customer with an
  // ACTIVE contract right now - "how much is guaranteed across my whole
  // portfolio this month so far," for the outsource owner's own overview
  // rather than one customer at a time. A customer with no active contract
  // simply doesn't contribute (nothing to preview). Each customer's own
  // current period (see periodFor) - with different closing days they don't
  // all start on the same date; the top-level periodStart is the earliest.
  async portfolioCurrentPeriodPreview(tenantId: string) {
    const now = new Date();

    const activeContracts = await this.prisma.contract.findMany({
      where: { tenantId, status: 'ACTIVE' },
      include: { customer: { select: { id: true, name: true, billingCycleDay: true } } },
    });

    const byCustomer = await Promise.all(
      activeContracts.map(async (contract) => {
        const { year, month } = cycleContaining(now, contract.customer.billingCycleDay);
        const { periodStart } = await this.periodFor(contract.customer, year, month);
        const billing = await this.resolveBilling(tenantId, contract.customerId, periodStart, now);
        return {
          customerId: contract.customerId,
          customerName: contract.customer.name,
          periodStart: periodStart.toISOString(),
          totalDue: billing.hasContract ? billing.totalDue : 0,
          totalPages: billing.hasContract ? billing.totalPages : 0,
        };
      }),
    );

    const calendarStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    return {
      periodStart: byCustomer.reduce((min, c) => (c.periodStart < min ? c.periodStart : min), calendarStart),
      periodEnd: now.toISOString(),
      totalAccrued: byCustomer.reduce((sum, c) => sum + c.totalDue, 0),
      byCustomer: byCustomer.sort((a, b) => b.totalDue - a.totalDue),
    };
  }

  // Every customer of the tenant with its contract in force (if any), how
  // many printers it bills, and what the current period adds up to so far -
  // the "Contratos" screen, so contracts can be managed side by side
  // instead of opening each customer.
  async overview(tenantId: string) {
    const now = new Date();
    const customers = await this.prisma.customer.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        billingCycleDay: true,
        contracts: { where: { status: 'ACTIVE' }, orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }], take: 1 },
        devices: { select: { id: true, billingExcluded: true, reviewPending: true, manualReadings: true } },
        invoices: {
          where: { status: { not: 'CANCELLED' } },
          orderBy: { periodEnd: 'desc' },
          take: 1,
          select: { id: true, number: true, periodStart: true, periodEnd: true, status: true, totalDue: true, dueDate: true },
        },
      },
    });

    // Billed printers with no page counter read in the last 3 days - the
    // closing would use a stale reading for them (agent PC off, printer
    // off, network change...).
    const since = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    // Printers read by hand are never "fresh" between closings - they get
    // their own warning below (manualReadingsPending) instead.
    const billedIds = customers.flatMap((c) => c.devices.filter((d) => !d.billingExcluded && !d.manualReadings).map((d) => d.id));
    const fresh = billedIds.length
      ? await this.prisma.metric.groupBy({
          by: ['deviceId'],
          where: { deviceId: { in: billedIds }, collectedAt: { gte: since }, pageCount: { not: null } },
        })
      : [];
    const freshIds = new Set(fresh.map((f) => f.deviceId));

    return Promise.all(
      customers.map(async (c) => {
        const contract = c.contracts[0] ?? null;
        const devicesBilled = c.devices.filter((d) => !d.billingExcluded).length;
        const devicesExcluded = c.devices.length - devicesBilled;
        const devicesToReview = c.devices.filter((d) => d.reviewPending).length;
        const devicesWithoutReading = c.devices.filter((d) => !d.billingExcluded && !d.manualReadings && !freshIds.has(d.id)).length;
        // Hand-read printers still missing the closing reading of the
        // period that just closed, while its invoice isn't generated yet
        // (the nightly cron waits for them - see InvoicesService).
        let manualReadingsPending: Array<{ id: string; label: string }> = [];
        if (contract && c.devices.some((d) => d.manualReadings && !d.billingExcluded)) {
          const closed = lastClosedCycle(now, c.billingCycleDay);
          const { periodStart, periodEnd } = await this.periodFor(c, closed.year, closed.month);
          const invoiced = await this.prisma.invoice.findFirst({
            where: { customerId: c.id, periodStart, status: { not: 'CANCELLED' } },
            select: { id: true },
          });
          if (!invoiced) {
            manualReadingsPending = await this.manualReadingsMissing(c.id, periodStart, periodEnd);
          }
        }
        let current: { periodStart: string; periodEnd: string; totalDue: number; totalPages: number } | null = null;
        if (contract) {
          const { year, month } = cycleContaining(now, c.billingCycleDay);
          const { periodStart, periodEnd } = await this.periodFor(c, year, month);
          const billing = await this.resolveBilling(tenantId, c.id, periodStart, now);
          current = {
            periodStart: periodStart.toISOString(),
            periodEnd: periodEnd.toISOString(),
            totalDue: billing.hasContract ? billing.totalDue : 0,
            totalPages: billing.hasContract ? billing.totalPages : 0,
          };
        }
        return {
          customerId: c.id,
          customerName: c.name,
          billingCycleDay: c.billingCycleDay,
          contract,
          devicesBilled,
          devicesExcluded,
          devicesToReview,
          devicesWithoutReading,
          manualReadingsPending,
          lastInvoice: c.invoices[0] ?? null,
          current,
        };
      }),
    );
  }

  // Billed printers read by hand (Device.manualReadings) with no typed
  // reading inside the period: billing would count 0 pages for them, since
  // their last reading is still the one that opened the period. The closing
  // reading of day D is stored at the last second of D-1 (see
  // manual-readings.service), so it lands inside the period it closes.
  async manualReadingsMissing(customerId: string, periodStart: Date, periodEnd: Date) {
    const devices = await this.prisma.device.findMany({
      where: { customerId, manualReadings: true, billingExcluded: false },
      select: { id: true, customLabel: true, name: true, serialNumber: true, host: true },
    });
    if (!devices.length) {
      return [];
    }
    const read = await this.prisma.metric.groupBy({
      by: ['deviceId'],
      where: { deviceId: { in: devices.map((d) => d.id) }, collectedAt: { gt: periodStart, lte: periodEnd }, pageCount: { gt: 0 } },
    });
    const readIds = new Set(read.map((r) => r.deviceId));
    return devices
      .filter((d) => !readIds.has(d.id))
      .map((d) => ({ id: d.id, label: d.customLabel ?? d.serialNumber ?? d.name ?? d.host }));
  }

  // Same computation as calculateBilling, but for an arbitrary period and
  // without the customer-existence check (callers that already resolved the
  // customer, like InvoicesService's cron sweep across many customers,
  // shouldn't pay for it twice).
  async resolveBilling(tenantId: string, customerId: string, periodStart: Date, periodEnd: Date) {
    const contract = await this.prisma.contract.findFirst({
      where: {
        tenantId,
        customerId,
        startDate: { lte: periodEnd },
        OR: [{ endDate: null }, { endDate: { gte: periodStart } }],
      },
      // Two contracts can legitimately tie on startDate (a same-day
      // renegotiation - confirmed happening in testing) or on the boundary
      // where one's endDate equals the next one's startDate (inclusive on
      // both sides by design, so the day of a renegotiation resolves to
      // *a* contract deterministically rather than either/neither). createdAt
      // breaks the tie in favor of whichever was entered later - the result
      // of the more recent renegotiation, which is the intended winner.
      orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
    });

    if (!contract) {
      return { hasContract: false as const, periodStart, periodEnd };
    }

    // Devices marked "fora do contrato" stay monitored but never enter the
    // bill - see Device.billingExcluded's schema comment.
    const devices = await this.prisma.device.findMany({ where: { tenantId, customerId, billingExcluded: false } });

    const perDevice = await Promise.all(
      devices.map(async (device) => {
        const {
          pages,
          monoPages,
          colorPages,
          startReading,
          endReading,
          counterReset,
          usedManualBaseline,
          usedFallbackForReset,
          enginePages,
          engineStartReading,
          engineEndReading,
        } = await this.devicePages.pagesInPeriod(device, periodStart, periodEnd);
        // Leituras shown on the invoice: the printer's total counter when it
        // explains `pages` exactly - see totalCounterReadings.
        const shown = totalCounterReadings({ pages, startReading, endReading, enginePages, engineStartReading, engineEndReading });
        return {
          deviceId: device.id,
          deviceName: device.customLabel ?? device.printerName ?? device.name ?? device.host,
          serialNumber: device.serialNumber,
          host: device.host,
          pages,
          monoPages,
          colorPages,
          // Meter reading proof (leitura anterior/atual) - the standard way
          // print-outsourcing invoices in this market justify the billed
          // page count, not just the delta on its own. Null when there's no
          // metric at all for the device in/before the period (never polled
          // yet) - the PDF shows "—" for that case rather than a fake 0.
          startReading: shown.startReading,
          endReading: shown.endReading,
          // The readings `pages` was actually computed from (the "printed"
          // counter on most HPs) - kept for audits when they differ above.
          printedStartReading: startReading,
          printedEndReading: endReading,
          // True when pagesInPeriod detected a counter drop during the
          // period (device reset/replaced) - pages already account for it
          // correctly, this is purely a transparency flag so whoever reviews
          // the bill can see why start/end readings alone don't explain the
          // total (see the PDF/UI, which show a note when this is true).
          counterReset,
          // True when the "leitura anterior" above is actually the manually
          // entered baseline, not a real poll - see
          // Device.manualBaselineDate's schema comment.
          usedManualBaseline,
          // Printer read by hand (Device.manualReadings) - its readings were
          // typed in from what the customer sent, not polled by an agent.
          manualReadings: device.manualReadings,
          // True when a hop's delta came from the engine counter because
          // the printed-pages counter itself reset that hop - a more
          // specific reason within counterReset, not a separate problem.
          usedFallbackForReset,
          // The device's own lifetime engine/mechanism counter and its
          // start/end readings for this period - shown as supplementary
          // info alongside pages/startReading/endReading above, which
          // prefer the "printed" counter when available. See
          // Collector.collectMarkerSplit's comment for why these two
          // numbers can differ a lot on the same device.
          enginePages,
          engineStartReading,
          engineEndReading,
          // PER_DEVICE_MINIMUM: this printer's own "franquia", when it has
          // one different from the contract's default.
          minimumChargeOverride: device.minimumChargeOverride != null ? Number(device.minimumChargeOverride) : null,
          // This printer's own color page price - see Device.colorPagePriceOverride.
          colorPagePriceOverride: device.colorPagePriceOverride != null ? Number(device.colorPagePriceOverride) : null,
        };
      }),
    );

    const totalPages = perDevice.reduce((sum, d) => sum + d.pages, 0);
    const monoPages = perDevice.reduce((sum, d) => sum + d.monoPages, 0);
    const colorPages = perDevice.reduce((sum, d) => sum + d.colorPages, 0);
    const fixedFee = Number(contract.fixedFee ?? 0);

    let usageCost = 0;
    let includedTotal: number | null = null;
    let overagePages: number | null = null;
    let billablePages: number | null = null;
    let minimumPages: number | null = null;
    // Per-channel revenue totals, fed to allocateUsageRevenue below to
    // attribute usageCost across devices - see that function's comment for
    // why this is an estimate, not a literal per-device bill. FLAT_RATE
    // leaves both at 0 (its fee isn't usage-based at all, so there's
    // nothing honest to attribute to any one printer - shown as "não
    // aplicável" in the UI rather than an arbitrary even split).
    let monoRevenueTotal = 0;
    let colorRevenueTotal = 0;

    switch (contract.pricingModel) {
      case 'FLAT_RATE':
        // Page count doesn't affect price - shown for visibility only.
        break;

      // Mono and color overage are billed separately, each against its own
      // allowance/rate. A device that can't report a real mono/color split
      // (see Metric.monoPageCount's schema comment) has all of its pages
      // counted as mono and none as color - so this degrades exactly to the
      // old "everything at the mono rate" behavior for a fleet with no split
      // data, and improves automatically as devices start reporting one.
      case 'ALLOWANCE_PLUS_OVERAGE': {
        const overageMono = Math.max(0, monoPages - (contract.includedPagesMono ?? 0));
        const overageColor = Math.max(0, colorPages - (contract.includedPagesColor ?? 0));
        includedTotal = (contract.includedPagesMono ?? 0) + (contract.includedPagesColor ?? 0);
        overagePages = overageMono + overageColor;
        monoRevenueTotal = overageMono * Number(contract.overagePriceMono ?? 0);
        colorRevenueTotal = overageColor * Number(contract.overagePriceColor ?? 0);
        usageCost = monoRevenueTotal + colorRevenueTotal;
        break;
      }

      case 'PER_PAGE': {
        const billableMono = Math.max(contract.minimumPagesMono ?? 0, monoPages);
        const billableColor = Math.max(contract.minimumPagesColor ?? 0, colorPages);
        minimumPages = (contract.minimumPagesMono ?? 0) + (contract.minimumPagesColor ?? 0);
        billablePages = billableMono + billableColor;
        monoRevenueTotal = billableMono * Number(contract.pricePerPageMono ?? 0);
        // Each printer's real color pages at its own rate; only the pages a
        // color minimum adds on top (no printer printed them) go at the
        // contract's rate.
        const contractColorRate = Number(contract.pricePerPageColor ?? 0);
        colorRevenueTotal =
          perDevice.reduce((sum, d) => sum + d.colorPages * (d.colorPagePriceOverride ?? contractColorRate), 0) +
          (billableColor - colorPages) * contractColorRate;
        usageCost = monoRevenueTotal + colorRevenueTotal;
        break;
      }

      // Each printer pays max(its minimum, its own usage) - computed per
      // device below, so here only the total is summed. A printer with no
      // reading at all in the period still pays its minimum, same as the
      // tenant's manual spreadsheets ("franquia" on a printer with no Fim).
      case 'PER_DEVICE_MINIMUM':
        break;
    }

    const perDeviceCharges =
      contract.pricingModel === 'PER_DEVICE_MINIMUM' ? perDeviceMinimumCharges(perDevice, contract) : null;
    if (perDeviceCharges) {
      usageCost = [...perDeviceCharges.values()].reduce((sum, c) => sum + c.charge, 0);
    }
    const revenueByDevice = perDeviceCharges
      ? new Map([...perDeviceCharges].map(([id, c]) => [id, c.charge]))
      : allocateUsageRevenue(
          // Color revenue split by each printer's color REVENUE, not page
          // count, so a printer with its own higher rate gets its share.
          perDevice.map((d) => ({
            ...d,
            colorPages: d.colorPages * (d.colorPagePriceOverride ?? Number(contract.pricePerPageColor ?? 1)),
          })),
          monoRevenueTotal,
          colorRevenueTotal,
        );
    const perDeviceWithRevenue = perDevice.map((d) => ({
      ...d,
      usageRevenue: revenueByDevice.get(d.deviceId) ?? 0,
      // PER_DEVICE_MINIMUM only: the printer paid its minimum ("franquia")
      // because its usage came out below it.
      minimumCharge: perDeviceCharges?.get(d.deviceId)?.minimum ?? null,
      minimumApplied: perDeviceCharges?.get(d.deviceId)?.minimumApplied ?? false,
    }));

    return {
      hasContract: true as const,
      periodStart,
      periodEnd,
      contract,
      perDevice: perDeviceWithRevenue,
      totalPages,
      monoPages,
      colorPages,
      fixedFee,
      includedTotal,
      overagePages,
      minimumPages,
      billablePages,
      // Money in cents, here - not left to the invoice column's rounding
      // (63.420 x 0,04725 = 2.996,595 used to reach previews unrounded).
      usageCost: toCents(usageCost),
      totalDue: toCents(fixedFee + usageCost),
    };
  }
}

// PER_DEVICE_MINIMUM: each printer's charge = max(minimum, mono x mono rate
// + color x color rate). Rounded to cents per printer, since that's what
// each line of the tenant's own invoice shows.
export function perDeviceMinimumCharges(
  perDevice: Array<{
    deviceId: string;
    monoPages: number;
    colorPages: number;
    minimumChargeOverride: number | null;
    colorPagePriceOverride?: number | null;
  }>,
  contract: { pricePerPageMono: unknown; pricePerPageColor: unknown; minimumChargePerDevice?: unknown },
): Map<string, { charge: number; minimum: number; minimumApplied: boolean }> {
  const monoRate = Number(contract.pricePerPageMono ?? 0);
  const colorRate = Number(contract.pricePerPageColor ?? 0);
  const defaultMinimum = Number(contract.minimumChargePerDevice ?? 0);
  const out = new Map<string, { charge: number; minimum: number; minimumApplied: boolean }>();
  for (const d of perDevice) {
    const minimum = d.minimumChargeOverride ?? defaultMinimum;
    const usage = Math.round((d.monoPages * monoRate + d.colorPages * (d.colorPagePriceOverride ?? colorRate)) * 100) / 100;
    out.set(d.deviceId, { charge: Math.max(minimum, usage), minimum, minimumApplied: usage < minimum });
  }
  return out;
}


// Half away from zero, like Postgres numeric(12,2) - so the value shown
// before an invoice exists is exactly the one the invoice stores.
export function toCents(value: number): number {
  return Math.sign(value) * Math.round((Math.abs(value) + Number.EPSILON) * 100) / 100;
}
