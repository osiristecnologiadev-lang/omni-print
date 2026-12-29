import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ContractsService } from '../contracts/contracts.service';
import { competenciaKey, lastClosedCycle } from '../common/billing-cycle.util';

// The due date is the first billingDay AFTER the period closes (clamped to
// each month's actual length - e.g. billingDay 31 in a 30-day month becomes
// the 30th). For a calendar-month period that's always the following month,
// as before; with a closing day (period ending 27/10) a billingDay of 30
// falls in the same month (30/10), which is the whole point of that setup.
export function dueDateFor(billingDay: number, periodEnd: Date): Date {
  for (let offset = 0; ; offset++) {
    const monthIndex = periodEnd.getUTCMonth() + offset; // Date.UTC rolls this into January of next year when needed
    const daysInMonth = new Date(Date.UTC(periodEnd.getUTCFullYear(), monthIndex + 1, 0)).getUTCDate();
    const due = new Date(Date.UTC(periodEnd.getUTCFullYear(), monthIndex, Math.min(billingDay, daysInMonth), 23, 59, 59, 999));
    if (due > periodEnd) {
      return due;
    }
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly contractsService: ContractsService,
  ) {}

  async list(tenantId: string, customerId: string) {
    await this.contractsService.requireCustomer(tenantId, customerId);
    return this.prisma.invoice.findMany({
      where: { tenantId, customerId },
      orderBy: { periodStart: 'desc' },
    });
  }

  // Every customer's invoices in one list - the "Faturas" screen. Optional
  // filters: status, and the competência (year/month the period ENDS in,
  // the same month the invoice is billed for).
  listAll(tenantId: string, filter: { status?: 'PENDING' | 'PAID' | 'CANCELLED'; year?: number; month?: number }) {
    let periodEnd: { gte: Date; lt: Date } | undefined;
    if (filter.year && filter.month) {
      periodEnd = {
        gte: new Date(Date.UTC(filter.year, filter.month - 1, 1)),
        lt: new Date(Date.UTC(filter.year, filter.month, 1)),
      };
    }
    return this.prisma.invoice.findMany({
      where: { tenantId, ...(filter.status ? { status: filter.status } : {}), ...(periodEnd ? { periodEnd } : {}) },
      orderBy: [{ periodEnd: 'desc' }, { number: 'desc' }],
      select: {
        id: true,
        number: true,
        customerId: true,
        customer: { select: { name: true } },
        periodStart: true,
        periodEnd: true,
        dueDate: true,
        status: true,
        totalPages: true,
        totalDue: true,
        paidAt: true,
        paidAmount: true,
      },
    });
  }

  async get(tenantId: string, customerId: string, invoiceId: string) {
    const invoice = await this.prisma.invoice.findFirst({ where: { id: invoiceId, tenantId, customerId } });
    if (!invoice) {
      throw new NotFoundException('invoice not found');
    }
    return invoice;
  }

  // Idempotent by design: both the nightly cron and a manual re-trigger call
  // this, and @@unique([customerId, periodStart]) on Invoice guarantees a
  // second call for the same month returns the existing row rather than
  // double-billing. Every number is snapshotted onto the row at generation
  // time (see Invoice's schema comment) - editing the contract afterward
  // never changes an invoice that's already been generated.
  //
  // replaceCancelled (manual "Gerar" only): a CANCELLED month gets a fresh
  // snapshot in place of the cancelled one - otherwise cancel + generate
  // hands back the cancelled row and the month can never be billed again
  // (found for real: SE's October 2026 invoice charged 4 ghost devices). The
  // nightly cron never passes it, so a deliberate cancel doesn't come back.
  async generate(
    tenantId: string,
    customerId: string,
    year: number,
    month: number,
    opts: { replaceCancelled?: boolean } = {},
  ) {
    const customer = await this.contractsService.requireCustomer(tenantId, customerId);
    const { periodStart, periodEnd } = await this.contractsService.periodFor(customer, year, month);

    // An invoice is a frozen snapshot and only one exists per month - one
    // generated before the month closes bills a partial month forever, and
    // the 2AM cron can't replace it (found for real: Rodovibe's September
    // invoice generated on 24/09). "So far this month" belongs to the
    // contract page / Páginas por impressora report instead.
    if (periodEnd.getTime() > Date.now()) {
      throw new BadRequestException('period not closed yet - invoices can only be generated after the period ends');
    }

    const existing = await this.prisma.invoice.findUnique({
      where: { customerId_periodStart: { customerId, periodStart } },
    });
    const replacing = existing?.status === 'CANCELLED' && opts.replaceCancelled === true;
    if (existing && !replacing) {
      return existing;
    }

    const billing = await this.contractsService.resolveBilling(tenantId, customerId, periodStart, periodEnd);
    if (!billing.hasContract) {
      throw new NotFoundException('no contract covers this period');
    }

    const dueDate = dueDateFor(billing.contract.billingDay, periodEnd);
    const snapshot = {
      contractId: billing.contract.id,
      periodEnd,
      dueDate,
      pricingModel: billing.contract.pricingModel,
      totalPages: billing.totalPages,
      monoPages: billing.monoPages,
      colorPages: billing.colorPages,
      perDevice: billing.perDevice as unknown as Prisma.InputJsonValue,
      fixedFee: billing.fixedFee,
      usageCost: billing.usageCost,
      totalDue: billing.totalDue,
    };

    if (replacing && existing) {
      return this.prisma.invoice.update({
        where: { id: existing.id },
        data: { ...snapshot, status: 'PENDING', paidAt: null, paidAmount: null, generatedAt: new Date() },
      });
    }

    try {
      return await this.prisma.invoice.create({
        data: { tenantId, customerId, periodStart, ...snapshot },
      });
    } catch (err) {
      // Lost a race with another request/the cron generating the same
      // period concurrently - fetch what won instead of erroring out.
      if (isUniqueConstraintError(err)) {
        const raced = await this.prisma.invoice.findUnique({
          where: { customerId_periodStart: { customerId, periodStart } },
        });
        if (raced) {
          return raced;
        }
      }
      throw err;
    }
  }

  async markPaid(tenantId: string, customerId: string, invoiceId: string, paidAmount?: number) {
    const invoice = await this.get(tenantId, customerId, invoiceId);
    if (invoice.status === 'CANCELLED') {
      throw new ForbiddenException('cannot mark a cancelled invoice as paid');
    }
    return this.prisma.invoice.update({
      where: { id: invoiceId },
      data: {
        status: 'PAID',
        paidAt: new Date(),
        paidAmount: paidAmount ?? invoice.totalDue,
      },
    });
  }

  async cancel(tenantId: string, customerId: string, invoiceId: string) {
    const invoice = await this.get(tenantId, customerId, invoiceId);
    if (invoice.status === 'PAID') {
      throw new ForbiddenException('cannot cancel an invoice that was already paid');
    }
    return this.prisma.invoice.update({ where: { id: invoiceId }, data: { status: 'CANCELLED' } });
  }

  // Tenant-wide billing signals for a dashboard/banner: contracts ending
  // within 30 days, and invoices past their due date still unpaid.
  async alerts(tenantId: string) {
    const now = new Date();
    const soon = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const [expiringContracts, overdueInvoices] = await Promise.all([
      this.prisma.contract.findMany({
        where: { tenantId, status: 'ACTIVE', endDate: { not: null, lte: soon, gte: now } },
        include: { customer: true },
        orderBy: { endDate: 'asc' },
      }),
      this.prisma.invoice.findMany({
        where: { tenantId, status: 'PENDING', dueDate: { lt: now } },
        include: { customer: true },
        orderBy: { dueDate: 'asc' },
      }),
    ]);

    return { expiringContracts, overdueInvoices };
  }

  // Tenant-wide usage/revenue report - distinct from the per-customer
  // invoice list (InvoicesController) and the live billing preview
  // (ContractsService.resolveBilling): this is a portfolio-level view built
  // entirely from already-generated, already-snapshotted Invoice rows (no
  // live recomputation against Metric history), so it's cheap and always
  // reflects exactly what was actually billed. `months` counts back from
  // the current calendar month inclusive (months=6 means this month plus
  // the 5 before it). Invoices are grouped by competência (the month their
  // period ends in - see common/billing-cycle.util.ts), so a 28/09 - 27/10
  // invoice counts as October, like a plain 01/10 - 31/10 one.
  async usageRevenueReport(tenantId: string, months: number) {
    const now = new Date();
    const windowStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));

    const invoices = await this.prisma.invoice.findMany({
      where: { tenantId, periodEnd: { gte: windowStart }, status: { not: 'CANCELLED' } },
      include: { customer: { select: { id: true, name: true } } },
      orderBy: { periodStart: 'asc' },
    });

    // Keyed by competência ("YYYY-MM-01") so months with zero invoices still
    // aren't silently skipped, just absent from the map and backfilled as
    // zero below.
    const byMonth = new Map<string, { totalDue: number; paidAmount: number; totalPages: number }>();
    const byCustomer = new Map<
      string,
      { customerId: string; customerName: string; totalDue: number; paidAmount: number; outstanding: number; totalPages: number; invoiceCount: number }
    >();

    let totalRevenue = 0;
    let totalPaid = 0;
    let totalOutstanding = 0;
    let totalPages = 0;

    for (const inv of invoices) {
      const due = Number(inv.totalDue);
      const paid = inv.paidAmount != null ? Number(inv.paidAmount) : inv.status === 'PAID' ? due : 0;
      const outstanding = inv.status === 'PENDING' ? due : 0;

      totalRevenue += due;
      totalPaid += paid;
      totalOutstanding += outstanding;
      totalPages += inv.totalPages;

      const monthKey = competenciaKey(inv.periodEnd);
      const month = byMonth.get(monthKey) ?? { totalDue: 0, paidAmount: 0, totalPages: 0 };
      month.totalDue += due;
      month.paidAmount += paid;
      month.totalPages += inv.totalPages;
      byMonth.set(monthKey, month);

      const customer = byCustomer.get(inv.customerId) ?? {
        customerId: inv.customerId,
        customerName: inv.customer.name,
        totalDue: 0,
        paidAmount: 0,
        outstanding: 0,
        totalPages: 0,
        invoiceCount: 0,
      };
      customer.totalDue += due;
      customer.paidAmount += paid;
      customer.outstanding += outstanding;
      customer.totalPages += inv.totalPages;
      customer.invoiceCount += 1;
      byCustomer.set(inv.customerId, customer);
    }

    // Backfill every month in the window, even ones with zero invoices, so
    // a revenue trend chart doesn't show a misleading gap vs. a real zero.
    const monthly: Array<{ month: string; totalDue: number; paidAmount: number; totalPages: number }> = [];
    for (let i = 0; i < months; i++) {
      const d = new Date(Date.UTC(windowStart.getUTCFullYear(), windowStart.getUTCMonth() + i, 1));
      const key = d.toISOString().slice(0, 10);
      const bucket = byMonth.get(key) ?? { totalDue: 0, paidAmount: 0, totalPages: 0 };
      monthly.push({ month: key, ...bucket });
    }

    return {
      months,
      windowStart: windowStart.toISOString(),
      totalRevenue,
      totalPaid,
      totalOutstanding,
      totalPages,
      monthly,
      byCustomer: [...byCustomer.values()].sort((a, b) => b.totalDue - a.totalDue),
    };
  }

  // Runs once a day: as soon as a period fully closes (the calendar month,
  // or the customer's own cycle - see Customer.billingCycleDay), generate
  // the invoice for every customer whose contract covered it - so by the time
  // the contract's own billingDay arrives, the PDF already exists instead of
  // being computed for the first time under pressure. Safe to fail per
  // customer: one bad row shouldn't block everyone else's invoice.
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async generateDueInvoices() {
    const now = new Date();

    const customers = await this.prisma.customer.findMany({
      where: { contracts: { some: {} } },
      select: { id: true, tenantId: true, billingCycleDay: true },
    });

    for (const customer of customers) {
      const { year, month } = lastClosedCycle(now, customer.billingCycleDay);
      try {
        // Printers read by hand: the customer sends their counters a few
        // days after closing, and an invoice is frozen once generated - so
        // wait for the readings instead of billing them 0 pages. Fechamento
        // shows what's missing; "Gerar fatura" in the panel still works.
        const { periodStart, periodEnd } = await this.contractsService.periodFor(customer, year, month);
        const missing = await this.contractsService.manualReadingsMissing(customer.id, periodStart, periodEnd);
        if (missing.length) {
          this.logger.log(`customer ${customer.id} ${year}-${month}: waiting for ${missing.length} manual reading(s) before generating the invoice`);
          continue;
        }
        await this.generate(customer.tenantId, customer.id, year, month);
      } catch (err) {
        if (err instanceof NotFoundException) {
          continue; // no contract covered that period for this customer - nothing to bill
        }
        this.logger.error(`failed to generate invoice for customer ${customer.id} (${year}-${month})`, err as Error);
      }
    }
  }
}
