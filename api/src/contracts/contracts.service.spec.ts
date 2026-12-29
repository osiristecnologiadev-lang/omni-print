import { Test } from '@nestjs/testing';
import { ContractsService, perDeviceMinimumCharges } from './contracts.service';
import { PrismaService } from '../prisma/prisma.service';
import { DevicePagesService } from '../common/device-pages.service';

// End-to-end coverage of resolveBilling's per-pricing-model math, using the
// exact real numbers validated by hand against real customer data this
// project's session history (see roadmap memory, Item 4) - a device with
// baseline pageCount 1000/mono 700/color 300 and latest 3000/1900/1100
// under ALLOWANCE_PLUS_OVERAGE landed on R$310, and 1,339 real pages under
// PER_PAGE with a 2,000-page minimum landed on R$110. Keeping those as
// regression tests locks in numbers that were already proven correct once.

function makeDevice(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'device-1',
    printerName: 'Test Printer',
    name: null,
    host: '10.0.0.1',
    customLabel: null,
    serialNumber: 'SN1',
    manualBaselineDate: null,
    manualBaselinePageCount: null,
    ...overrides,
  };
}

describe('ContractsService.resolveBilling', () => {
  let service: ContractsService;
  let prisma: {
    contract: { findFirst: jest.Mock };
    device: { findMany: jest.Mock };
    metric: { findFirst: jest.Mock; findMany: jest.Mock };
  };

  const periodStart = new Date('2026-09-01T00:00:00Z');
  const periodEnd = new Date('2026-09-30T23:59:59.999Z');

  beforeEach(async () => {
    prisma = {
      contract: { findFirst: jest.fn() },
      device: { findMany: jest.fn() },
      metric: { findFirst: jest.fn(), findMany: jest.fn() },
    };

    const moduleRef = await Test.createTestingModule({
      providers: [ContractsService, DevicePagesService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = moduleRef.get(ContractsService);
  });

  it('returns hasContract: false when nothing covers the period', async () => {
    prisma.contract.findFirst.mockResolvedValue(null);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result).toEqual({ hasContract: false, periodStart, periodEnd });
  });

  it('only bills devices not marked "fora do contrato"', async () => {
    prisma.contract.findFirst.mockResolvedValue({ pricingModel: 'PER_PAGE', pricePerPageMono: '0.047' });
    prisma.device.findMany.mockResolvedValue([]);

    await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(prisma.device.findMany).toHaveBeenCalledWith({
      where: { tenantId: 't1', customerId: 'c1', billingExcluded: false },
    });
  });

  it('ignores 0 readings from offline polls instead of billing the whole lifetime counter', async () => {
    // Real Rodovibe sequence (088WB07JC10S9CA, Sept 2026): first poll of the
    // month was offline and old agents sent page_count 0 for it.
    prisma.contract.findFirst.mockResolvedValue({ pricingModel: 'PER_PAGE', pricePerPageMono: '0.042' });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue(null);
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: new Date('2026-09-26T12:21:00Z'), pageCount: BigInt(0), monoPageCount: null, colorPageCount: null },
      { collectedAt: new Date('2026-09-26T12:25:00Z'), pageCount: BigInt(51368), monoPageCount: null, colorPageCount: null },
      { collectedAt: new Date('2026-09-28T11:59:00Z'), pageCount: BigInt(0), monoPageCount: null, colorPageCount: null },
      { collectedAt: new Date('2026-09-30T12:00:00Z'), pageCount: BigInt(51440), monoPageCount: null, colorPageCount: null },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(72);
      expect(result.perDevice[0].startReading).toBe(51368);
      expect(result.perDevice[0].endReading).toBe(51440);
    }
  });

  it('PER_DEVICE_MINIMUM charges each printer max(minimum, pages x rate) - real SE August numbers', async () => {
    // SE Distribuidora's manual August invoice (Multitoner): R$ 0,042/page,
    // R$ 200 "franquia" per printer. BRBSQ9D0GW printed 18,629 (R$ 782,42),
    // BRBSQ9N00D printed 1,665 (R$ 69,93 -> pays the R$ 200 franquia).
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_DEVICE_MINIMUM',
      fixedFee: null,
      pricePerPageMono: '0.042',
      pricePerPageColor: '0.042',
      minimumChargePerDevice: '200',
    });
    prisma.device.findMany.mockResolvedValue([
      makeDevice({ id: 'big', minimumChargeOverride: null }),
      makeDevice({ id: 'small', minimumChargeOverride: null }),
      makeDevice({ id: 'override', minimumChargeOverride: '250' }),
    ]);
    prisma.metric.findFirst.mockResolvedValue(null);
    prisma.metric.findMany.mockImplementation(({ where }: { where: { deviceId: string } }) => {
      const [start, end] = { big: [43247, 61876], small: [46288, 47953], override: [1000, 2000] }[where.deviceId as 'big']!;
      return Promise.resolve([
        { collectedAt: new Date('2026-09-01T01:00:00Z'), pageCount: BigInt(start), monoPageCount: null, colorPageCount: null },
        { collectedAt: periodEnd, pageCount: BigInt(end), monoPageCount: null, colorPageCount: null },
      ]);
    });

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      const byId = new Map(result.perDevice.map((d) => [d.deviceId, d]));
      expect(byId.get('big')!.usageRevenue).toBeCloseTo(782.42, 2);
      expect(byId.get('big')!.minimumApplied).toBe(false);
      expect(byId.get('small')!.usageRevenue).toBe(200);
      expect(byId.get('small')!.minimumApplied).toBe(true);
      // 1,000 pages = R$ 42 -> this printer's own R$ 250 minimum, not the contract's R$ 200.
      expect(byId.get('override')!.usageRevenue).toBe(250);
      expect(result.usageCost).toBeCloseTo(782.42 + 200 + 250, 2);
      expect(result.totalDue).toBeCloseTo(1232.42, 2);
    }
  });

  it('PER_PAGE bills each color printer at its own color rate - real Amecor prices', async () => {
    // Amecor (Multitoner, 2026-10): mono R$ 0,04725 everywhere, color R$ 0,75
    // by default but R$ 0,85 on one OKI. The OKI shapes come from Printwayy's
    // Oct closing (AK99000023: 750 mono + 504 color).
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.04725',
      pricePerPageColor: '0.75',
    });
    prisma.device.findMany.mockResolvedValue([
      makeDevice({ id: 'oki023', colorPagePriceOverride: '0.85' }),
      makeDevice({ id: 'oki86', colorPagePriceOverride: null }),
    ]);
    prisma.metric.findFirst.mockResolvedValue(null);
    prisma.metric.findMany.mockImplementation(({ where }: { where: { deviceId: string } }) => {
      const [m0, c0, m1, c1] = { oki023: [8468, 6385, 9218, 6889], oki86: [9830, 81939, 9839, 82112] }[where.deviceId as 'oki86']!;
      return Promise.resolve([
        { collectedAt: new Date('2026-09-01T01:00:00Z'), pageCount: BigInt(m0 + c0), monoPageCount: BigInt(m0), colorPageCount: BigInt(c0) },
        { collectedAt: periodEnd, pageCount: BigInt(m1 + c1), monoPageCount: BigInt(m1), colorPageCount: BigInt(c1) },
      ]);
    });

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      const mono = (750 + 9) * 0.04725;
      expect(result.usageCost).toBeCloseTo(mono + 504 * 0.85 + 173 * 0.75, 2);
      const byId = new Map(result.perDevice.map((d) => [d.deviceId, d]));
      expect(byId.get('oki023')!.usageRevenue).toBeCloseTo(750 * 0.04725 + 504 * 0.85, 2);
      expect(byId.get('oki86')!.usageRevenue).toBeCloseTo(9 * 0.04725 + 173 * 0.75, 2);
    }
  });

  it('PER_DEVICE_MINIMUM uses the printer own color rate too', () => {
    const charges = perDeviceMinimumCharges(
      [{ deviceId: 'd', monoPages: 100, colorPages: 100, minimumChargeOverride: null, colorPagePriceOverride: 0.85 }],
      { pricePerPageMono: '0.042', pricePerPageColor: '0.75', minimumChargePerDevice: '0' },
    );
    expect(charges.get('d')!.charge).toBeCloseTo(4.2 + 85, 2);
  });

  it('billEngineCounter bills the engine counter even when a printed-pages split exists', async () => {
    prisma.contract.findFirst.mockResolvedValue({ pricingModel: 'PER_PAGE', pricePerPageMono: '0.042', pricePerPageColor: '0.042' });
    prisma.device.findMany.mockResolvedValue([
      makeDevice({ billEngineCounter: true, manualBaselineDate: new Date('2026-08-31T12:00:00Z'), manualBaselinePageCount: BigInt(61876) }),
    ]);
    prisma.metric.findFirst.mockResolvedValue(null);
    // Real BRBSQ9D0GW shape: engine counter above the baseline, printed split
    // (only reported from 29/09) below it.
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: new Date('2026-09-08T12:00:00Z'), pageCount: BigInt(63706), monoPageCount: null, colorPageCount: null },
      { collectedAt: new Date('2026-09-29T12:00:00Z'), pageCount: BigInt(70100), monoPageCount: BigInt(59062), colorPageCount: BigInt(0) },
      { collectedAt: new Date('2026-09-30T12:00:00Z'), pageCount: BigInt(70544), monoPageCount: BigInt(59436), colorPageCount: BigInt(0) },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(70544 - 61876);
    }
  });

  it('FLAT_RATE ignores page count entirely', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'FLAT_RATE',
      fixedFee: '999.90',
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({ pageCount: BigInt(50000), monoPageCount: null, colorPageCount: null });
    prisma.metric.findMany.mockResolvedValue([{ collectedAt: periodEnd, pageCount: BigInt(99999), monoPageCount: null, colorPageCount: null }]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.usageCost).toBe(0);
      expect(result.totalDue).toBe(999.9);
    }
  });

  it('ALLOWANCE_PLUS_OVERAGE bills mono/color overage separately - real validated scenario (R$310)', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'ALLOWANCE_PLUS_OVERAGE',
      fixedFee: '200',
      includedPagesMono: 1000,
      includedPagesColor: 500,
      overagePriceMono: '0.10',
      overagePriceColor: '0.30',
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-08-31T00:00:00Z'),
      pageCount: BigInt(1000),
      monoPageCount: BigInt(700),
      colorPageCount: BigInt(300),
    });
    prisma.metric.findMany.mockResolvedValue([
      {
        collectedAt: periodEnd,
        pageCount: BigInt(3000),
        monoPageCount: BigInt(1900),
        colorPageCount: BigInt(1100),
      },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.monoPages).toBe(1200);
      expect(result.colorPages).toBe(800);
      expect(result.overagePages).toBe(500); // 200 mono over + 300 color over
      expect(result.usageCost).toBeCloseTo(110, 5); // 200*0.10 + 300*0.30
      expect(result.totalDue).toBeCloseTo(310, 5);
    }
  });

  it('attributes per-device usage revenue proportional to each device\'s own mono/color pages, summing to usageCost', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'ALLOWANCE_PLUS_OVERAGE',
      fixedFee: '200',
      includedPagesMono: 1000,
      includedPagesColor: 500,
      overagePriceMono: '0.10',
      overagePriceColor: '0.30',
    });
    prisma.device.findMany.mockResolvedValue([
      makeDevice({ id: 'device-a', serialNumber: 'SNA' }),
      makeDevice({ id: 'device-b', serialNumber: 'SNB' }),
    ]);
    prisma.metric.findFirst.mockResolvedValue(null); // no metric before the period for either device
    prisma.metric.findMany.mockImplementation(({ where }: { where: { deviceId: string } }) => {
      // Device A: 600 mono, 0 color. Device B: 600 mono, 800 color.
      // Combined: 1200 mono (200 over the 1000 allowance), 800 color (300
      // over the 500 allowance) - same overage totals as the R$310 test
      // above, just split across two devices instead of one.
      // Engine counter starts at 1000, not 0: a 0 page_count is treated as
      // "counter not read" (see DevicePagesService.pagesInPeriod).
      const anchor = { collectedAt: new Date('2026-09-01T01:00:00Z'), pageCount: BigInt(1000), monoPageCount: BigInt(0), colorPageCount: BigInt(0) };
      if (where.deviceId === 'device-a') {
        return Promise.resolve([
          anchor,
          { collectedAt: periodEnd, pageCount: BigInt(1600), monoPageCount: BigInt(600), colorPageCount: BigInt(0) },
        ]);
      }
      return Promise.resolve([
        anchor,
        { collectedAt: periodEnd, pageCount: BigInt(2400), monoPageCount: BigInt(600), colorPageCount: BigInt(800) },
      ]);
    });

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.usageCost).toBeCloseTo(110, 5);

      const a = result.perDevice.find((d) => d.deviceId === 'device-a')!;
      const b = result.perDevice.find((d) => d.deviceId === 'device-b')!;
      // A: 600/1200 mono share * (200*0.10) + 0 color share = 10
      expect(a.usageRevenue).toBeCloseTo(10, 5);
      // B: 600/1200 mono share * 20 + 800/800 color share * (300*0.30 = 90) = 10 + 90 = 100
      expect(b.usageRevenue).toBeCloseTo(100, 5);
      // Per-device revenue must reconcile exactly with the customer-level total.
      expect(a.usageRevenue + b.usageRevenue).toBeCloseTo(result.usageCost, 5);
    }
  });

  it('FLAT_RATE attributes zero usage revenue to every device, not an even split of the fee', async () => {
    prisma.contract.findFirst.mockResolvedValue({ pricingModel: 'FLAT_RATE', fixedFee: '999.90' });
    prisma.device.findMany.mockResolvedValue([makeDevice({ id: 'device-a' }), makeDevice({ id: 'device-b' })]);
    prisma.metric.findFirst.mockResolvedValue({ pageCount: BigInt(50000), monoPageCount: null, colorPageCount: null });
    prisma.metric.findMany.mockResolvedValue([{ collectedAt: periodEnd, pageCount: BigInt(99999), monoPageCount: null, colorPageCount: null }]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      for (const d of result.perDevice) {
        expect(d.usageRevenue).toBe(0);
      }
    }
  });

  it('PER_PAGE floors to the guaranteed minimum - real validated scenario (R$110)', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: '50',
      pricePerPageMono: '0.03',
      pricePerPageColor: '0.03',
      minimumPagesMono: 2000,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-08-31T00:00:00Z'),
      pageCount: BigInt(10000),
      monoPageCount: null,
      colorPageCount: null,
    });
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: periodEnd, pageCount: BigInt(10000 + 1339), monoPageCount: null, colorPageCount: null },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(1339);
      expect(result.billablePages).toBe(2000); // floored to the minimum, real pages (1339) were below it
      expect(result.usageCost).toBeCloseTo(60, 5); // 2000 * 0.03
      expect(result.totalDue).toBeCloseTo(110, 5); // 50 fixed + 60 usage
    }
  });

  it('PER_PAGE bills the real count once it exceeds the minimum', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.03',
      pricePerPageColor: '0.03',
      minimumPagesMono: 500,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({ collectedAt: new Date('2026-08-31T00:00:00Z'), pageCount: BigInt(10000), monoPageCount: null, colorPageCount: null });
    prisma.metric.findMany.mockResolvedValue([{ collectedAt: periodEnd, pageCount: BigInt(11339), monoPageCount: null, colorPageCount: null }]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.billablePages).toBe(1339); // above the 500 minimum, bills the real count
      expect(result.usageCost).toBeCloseTo(1339 * 0.03, 5);
    }
  });

  it('propagates a mid-period counter reset through to the billed total instead of undercounting to zero', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({ collectedAt: new Date('2026-08-31T00:00:00Z'), pageCount: BigInt(1000), monoPageCount: null, colorPageCount: null });
    // A genuine reset mid-period: 1000 -> 1500 -> 50 (reset) -> 300.
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: new Date('2026-09-10T00:00:00Z'), pageCount: BigInt(1500), monoPageCount: null, colorPageCount: null },
      { collectedAt: new Date('2026-09-20T00:00:00Z'), pageCount: BigInt(50), monoPageCount: null, colorPageCount: null },
      { collectedAt: periodEnd, pageCount: BigInt(300), monoPageCount: null, colorPageCount: null },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(800); // 500 + 50 (reset) + 250, not 0 or a negative delta
      expect(result.perDevice[0].counterReset).toBe(true);
    }
  });

  it('a manual "pages printed" baseline anchors the split pipeline, not the unrelated engine counter - real HPBF7A28 bug', async () => {
    // Real bug reported by the user: entered a manual baseline of 6,064
    // (their own "pages actually printed" figure from an old report) on a
    // device that also reports the vendor's mono/color split. Since the
    // baseline was spliced into the plain engine-counter sequence, the
    // engine pipeline computed 75,227 (real engine total) - 6,064 (a
    // *printed*-pages figure, not an engine one) = an "impossible"
    // 69,163-page month, while the actually-billed `pages` (driven by the
    // real split data alone, which the baseline never reached) silently
    // ignored the baseline and showed a near-zero delta instead.
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([
      makeDevice({
        manualBaselineDate: new Date('2026-08-31T00:00:00Z'),
        manualBaselinePageCount: BigInt(6064),
      }),
    ]);
    // No real metric at all before periodStart (monitoring started mid-month).
    prisma.metric.findFirst.mockResolvedValue(null);
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: new Date('2026-09-08T00:00:00Z'), pageCount: BigInt(75170), monoPageCount: BigInt(6119), colorPageCount: BigInt(0) },
      { collectedAt: periodEnd, pageCount: BigInt(75227), monoPageCount: BigInt(6124), colorPageCount: BigInt(0) },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      const d = result.perDevice[0];
      expect(d.pages).toBe(60); // (6119-6064) + (6124-6119) = 60, the baseline correctly anchors the PRINTED pipeline
      expect(d.usedManualBaseline).toBe(true);
      expect(d.enginePages).toBe(57); // 75227 - 75170, real engine data only - NOT 69,163
      expect(result.usageCost).toBeCloseTo(6, 5); // 60 * 0.10
    }
  });

  it('a manual baseline fills the gap when monitoring started after the period began', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    // No metric at all before periodStart (Sept 1) - monitoring only
    // started mid-month, same real situation this test guards against.
    prisma.metric.findFirst.mockResolvedValue(null);
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: new Date('2026-09-08T00:00:00Z'), pageCount: BigInt(200500), monoPageCount: null, colorPageCount: null },
      { collectedAt: periodEnd, pageCount: BigInt(205000), monoPageCount: null, colorPageCount: null },
    ]);

    // Known reading from a manual check on Sept 7, the day before the agent
    // started polling - earlier than the first real metric (Sept 8).
    prisma.device.findMany.mockResolvedValue([
      makeDevice({
        manualBaselineDate: new Date('2026-09-07T00:00:00Z'),
        manualBaselinePageCount: BigInt(200000),
      }),
    ]);
    const withBaseline = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);
    expect(withBaseline.hasContract).toBe(true);
    if (withBaseline.hasContract) {
      expect(withBaseline.totalPages).toBe(5000); // 200000 -> 205000, includes the Sept 7-8 gap
      expect(withBaseline.perDevice[0].usedManualBaseline).toBe(true);
      expect(withBaseline.perDevice[0].startReading).toBe(200000);
      expect(withBaseline.usageCost).toBeCloseTo(500, 5);
    }

    // Same device, no manual baseline - the same real metrics alone
    // undercount by exactly the manual entry's contribution (500 pages),
    // confirming the flag isn't a no-op.
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    const withoutBaseline = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);
    expect(withoutBaseline.hasContract).toBe(true);
    if (withoutBaseline.hasContract) {
      expect(withoutBaseline.totalPages).toBe(4500); // 200500 -> 205000 only
      expect(withoutBaseline.perDevice[0].usedManualBaseline).toBe(false);
    }
  });

  it('ignores a manual baseline dated after the first real reading, or after the period ends', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-08-31T00:00:00Z'),
      pageCount: BigInt(1000),
      monoPageCount: null,
      colorPageCount: null,
    });
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: periodEnd, pageCount: BigInt(1500), monoPageCount: null, colorPageCount: null },
    ]);

    // A real reading already exists before periodStart, so a manual entry
    // dated after it (even if still inside the period) shouldn't override
    // it or get spliced into the sequence.
    prisma.device.findMany.mockResolvedValue([
      makeDevice({
        manualBaselineDate: new Date('2026-09-15T00:00:00Z'),
        manualBaselinePageCount: BigInt(999999),
      }),
    ]);
    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(500); // 1000 -> 1500, real data only
      expect(result.perDevice[0].usedManualBaseline).toBe(false);
    }
  });

  it('splits a print run spanning midnight with no gap or double-count between the two months', async () => {
    // Real device history, unbroken: ...July 31 (1000) -> Aug 31 23:50
    // (1980) -> Sep 1 00:15 (2030, the poll that happened to land just
    // after midnight) -> Sep 15 (2200). The 50-page hop straddling
    // midnight (1980 -> 2030) is attributed entirely to September (the
    // reading that captured it has a September timestamp) - not lost, not
    // billed to both months, because August's own delta walk stops at the
    // same 1980 reading that September's walk starts from.
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);

    const augustStart = new Date('2026-08-01T00:00:00Z');
    const augustEnd = new Date('2026-08-31T23:59:59.999Z');
    const boundaryReading = { collectedAt: new Date('2026-08-31T23:50:00Z'), pageCount: BigInt(1980), monoPageCount: null, colorPageCount: null };

    prisma.metric.findFirst.mockResolvedValueOnce({
      collectedAt: new Date('2026-07-31T00:00:00Z'),
      pageCount: BigInt(1000),
      monoPageCount: null,
      colorPageCount: null,
    });
    prisma.metric.findMany.mockResolvedValueOnce([boundaryReading]);
    const august = await service.resolveBilling('t1', 'c1', augustStart, augustEnd);

    prisma.metric.findFirst.mockResolvedValueOnce(boundaryReading); // same reading, now used as September's baseline
    prisma.metric.findMany.mockResolvedValueOnce([
      { collectedAt: new Date('2026-09-01T00:15:00Z'), pageCount: BigInt(2030), monoPageCount: null, colorPageCount: null },
      { collectedAt: periodEnd, pageCount: BigInt(2200), monoPageCount: null, colorPageCount: null },
    ]);
    const september = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(august.hasContract).toBe(true);
    expect(september.hasContract).toBe(true);
    if (august.hasContract && september.hasContract) {
      expect(august.totalPages).toBe(980); // 1000 -> 1980
      expect(september.totalPages).toBe(220); // 1980 -> 2030 -> 2200, includes the midnight-spanning hop
      expect(august.totalPages + september.totalPages).toBe(1200); // = 2200 - 1000, the real total, exactly once
    }
  });

  it('does not double-count a prior period once real data covers the next period too - the exact "next month" scenario', async () => {
    // Same device/contract as the fill-the-gap test above, one month later.
    // By October, real polling has been running the whole time - there's
    // now a real reading before periodStart (Sept 30), so the September 7
    // manual entry must NOT be re-applied. If it were, October would walk
    // the delta all the way from the Sept manual baseline again, re-billing
    // every page September's own (already-generated) invoice already
    // charged for.
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    const octoberStart = new Date('2026-10-01T00:00:00Z');
    const octoberEnd = new Date('2026-10-31T23:59:59.999Z');
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-09-30T00:00:00Z'),
      pageCount: BigInt(205000), // where September's real data left off
      monoPageCount: null,
      colorPageCount: null,
    });
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: octoberEnd, pageCount: BigInt(206200), monoPageCount: null, colorPageCount: null },
    ]);
    prisma.device.findMany.mockResolvedValue([
      makeDevice({
        manualBaselineDate: new Date('2026-09-07T00:00:00Z'),
        manualBaselinePageCount: BigInt(200000),
      }),
    ]);

    const result = await service.resolveBilling('t1', 'c1', octoberStart, octoberEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(1200); // 205000 -> 206200, October's real usage only
      expect(result.perDevice[0].usedManualBaseline).toBe(false);
      expect(result.perDevice[0].startReading).toBe(205000); // not the old manual 200000
    }
  });

  it('bills off the "pages printed" counter instead of the engine counter when both are available and never diverge by a reset - the real HPBF7A28 scenario', async () => {
    // Real device found 2026-09-09: engine (mechanism) counter reads 75,222
    // while the vendor's own "pages actually printed" counter reads 6,119 -
    // not a reset, just two genuinely different metrics (see
    // Collector.collectMarkerSplit's comment). Billing should follow the
    // smaller, more accurate "printed" number, while still reporting the
    // engine number as supplementary info.
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-08-31T00:00:00Z'),
      pageCount: BigInt(75000),
      monoPageCount: BigInt(6000),
      colorPageCount: BigInt(0),
    });
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: periodEnd, pageCount: BigInt(75222), monoPageCount: BigInt(6119), colorPageCount: BigInt(0) },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(119); // 6119 - 6000, the "printed" delta
      expect(result.usageCost).toBeCloseTo(11.9, 5);
      const d = result.perDevice[0];
      expect(d.counterReset).toBe(false);
      expect(d.usedFallbackForReset).toBe(false);
      expect(d.enginePages).toBe(222); // 75222 - 75000, the engine delta, shown as extra info only
      expect(d.engineStartReading).toBe(75000);
      expect(d.engineEndReading).toBe(75222);
    }
  });

  it('falls back to the engine counter for just the one hop where the printed-pages counter got reset', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-08-31T00:00:00Z'),
      pageCount: BigInt(75000),
      monoPageCount: BigInt(6000),
      colorPageCount: BigInt(0),
    });
    prisma.metric.findMany.mockResolvedValue([
      // A technician reset the "printed" counter mid-month (6000 -> 12);
      // the engine counter kept climbing normally through the same hop.
      { collectedAt: new Date('2026-09-15T00:00:00Z'), pageCount: BigInt(75050), monoPageCount: BigInt(12), colorPageCount: BigInt(0) },
      { collectedAt: periodEnd, pageCount: BigInt(75090), monoPageCount: BigInt(52), colorPageCount: BigInt(0) },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      // hop 1 (reset, use engine's delta): 75050-75000 = 50
      // hop 2 (normal): 52-12 = 40
      expect(result.totalPages).toBe(90);
      const d = result.perDevice[0];
      expect(d.counterReset).toBe(true);
      expect(d.usedFallbackForReset).toBe(true);
      expect(d.enginePages).toBe(90); // 75090 - 75000, happens to match here but computed independently
    }
  });

  it('treats a simultaneous drop in both counters as a genuine device reset, not a fallback case', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-08-31T00:00:00Z'),
      pageCount: BigInt(75000),
      monoPageCount: BigInt(6000),
      colorPageCount: BigInt(0),
    });
    prisma.metric.findMany.mockResolvedValue([
      // Board swap / factory reset - both counters restart together.
      { collectedAt: periodEnd, pageCount: BigInt(30), monoPageCount: BigInt(20), colorPageCount: BigInt(0) },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(20); // trusts the post-reset "printed" reading directly
      const d = result.perDevice[0];
      expect(d.counterReset).toBe(true);
      expect(d.usedFallbackForReset).toBe(false);
    }
  });

  it('falls back to the engine counter for the whole period when no split data exists at all (non-HP device)', async () => {
    prisma.contract.findFirst.mockResolvedValue({
      pricingModel: 'PER_PAGE',
      fixedFee: null,
      pricePerPageMono: '0.10',
      pricePerPageColor: '0.10',
      minimumPagesMono: 0,
      minimumPagesColor: 0,
    });
    prisma.device.findMany.mockResolvedValue([makeDevice()]);
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2026-08-31T00:00:00Z'),
      pageCount: BigInt(1000),
      monoPageCount: null,
      colorPageCount: null,
    });
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: periodEnd, pageCount: BigInt(1339), monoPageCount: null, colorPageCount: null },
    ]);

    const result = await service.resolveBilling('t1', 'c1', periodStart, periodEnd);

    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      expect(result.totalPages).toBe(339);
      expect(result.perDevice[0].enginePages).toBe(339); // same source, both fields agree
    }
  });
});

describe('ContractsService.currentPeriodPreview', () => {
  let service: ContractsService;
  let prisma: {
    customer: { findFirst: jest.Mock };
    contract: { findFirst: jest.Mock; findMany: jest.Mock };
    invoice: { findFirst: jest.Mock };
  };

  beforeEach(async () => {
    prisma = {
      customer: { findFirst: jest.fn() },
      contract: { findFirst: jest.fn(), findMany: jest.fn() },
      invoice: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    const moduleRef = await Test.createTestingModule({
      providers: [ContractsService, DevicePagesService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = moduleRef.get(ContractsService);
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-09-15T12:00:00Z'));
  });

  afterEach(() => jest.useRealTimers());

  it('calls resolveBilling with the current month-to-date window, not the full month', async () => {
    prisma.customer.findFirst.mockResolvedValue({ id: 'c1' });
    const spy = jest.spyOn(service, 'resolveBilling').mockResolvedValue({ hasContract: false, periodStart: new Date(), periodEnd: new Date() });

    await service.currentPeriodPreview('t1', 'c1');

    expect(spy).toHaveBeenCalledWith('t1', 'c1', new Date('2026-09-01T00:00:00.000Z'), new Date('2026-09-15T12:00:00Z'));
  });

  it("follows the customer's closing day: day 10 on 15/09 is already the 10/09 - 09/10 period", async () => {
    prisma.customer.findFirst.mockResolvedValue({ id: 'c1', billingCycleDay: 10 });
    const spy = jest.spyOn(service, 'resolveBilling').mockResolvedValue({ hasContract: false, periodStart: new Date(), periodEnd: new Date() });

    await service.currentPeriodPreview('t1', 'c1');

    expect(spy).toHaveBeenCalledWith('t1', 'c1', new Date('2026-09-10T00:00:00.000Z'), new Date('2026-09-15T12:00:00Z'));
  });

  it('throws when the customer does not belong to this tenant', async () => {
    prisma.customer.findFirst.mockResolvedValue(null);
    await expect(service.currentPeriodPreview('t1', 'missing')).rejects.toThrow();
  });
});

describe('ContractsService.portfolioCurrentPeriodPreview', () => {
  let service: ContractsService;
  let prisma: {
    customer: { findFirst: jest.Mock };
    contract: { findFirst: jest.Mock; findMany: jest.Mock };
    invoice: { findFirst: jest.Mock };
  };

  beforeEach(async () => {
    prisma = {
      customer: { findFirst: jest.fn() },
      contract: { findFirst: jest.fn(), findMany: jest.fn() },
      invoice: { findFirst: jest.fn().mockResolvedValue(null) },
    };

    const moduleRef = await Test.createTestingModule({
      providers: [ContractsService, DevicePagesService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = moduleRef.get(ContractsService);
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-09-15T12:00:00Z'));
  });

  afterEach(() => jest.useRealTimers());

  it('sums totalDue across every customer with an active contract, sorted highest first', async () => {
    prisma.contract.findMany.mockResolvedValue([
      { customerId: 'a', customer: { id: 'a', name: 'Customer A' } },
      { customerId: 'b', customer: { id: 'b', name: 'Customer B' } },
    ]);

    jest
      .spyOn(service, 'resolveBilling')
      .mockImplementation(async (_tenantId, customerId) =>
        customerId === 'a'
          ? ({ hasContract: true, totalDue: 100, totalPages: 500 } as never)
          : ({ hasContract: true, totalDue: 250, totalPages: 900 } as never),
      );

    const result = await service.portfolioCurrentPeriodPreview('t1');

    expect(result.totalAccrued).toBe(350);
    expect(result.byCustomer).toEqual([
      { customerId: 'b', customerName: 'Customer B', periodStart: '2026-09-01T00:00:00.000Z', totalDue: 250, totalPages: 900 },
      { customerId: 'a', customerName: 'Customer A', periodStart: '2026-09-01T00:00:00.000Z', totalDue: 100, totalPages: 500 },
    ]);
  });

  it('a customer whose contract stopped covering today contributes zero, not an error', async () => {
    prisma.contract.findMany.mockResolvedValue([{ customerId: 'a', customer: { id: 'a', name: 'Customer A' } }]);
    jest.spyOn(service, 'resolveBilling').mockResolvedValue({ hasContract: false, periodStart: new Date(), periodEnd: new Date() });

    const result = await service.portfolioCurrentPeriodPreview('t1');

    expect(result.totalAccrued).toBe(0);
    expect(result.byCustomer[0].totalDue).toBe(0);
  });

  it('returns zero totals when there are no active contracts at all', async () => {
    prisma.contract.findMany.mockResolvedValue([]);
    const result = await service.portfolioCurrentPeriodPreview('t1');
    expect(result.totalAccrued).toBe(0);
    expect(result.byCustomer).toEqual([]);
  });
});

describe('ContractsService.periodFor', () => {
  let service: ContractsService;
  let prisma: { invoice: { findFirst: jest.Mock } };

  beforeEach(async () => {
    prisma = { invoice: { findFirst: jest.fn().mockResolvedValue(null) } };
    const moduleRef = await Test.createTestingModule({
      providers: [ContractsService, DevicePagesService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = moduleRef.get(ContractsService);
  });

  const iso = (p: { periodStart: Date; periodEnd: Date }) => [p.periodStart.toISOString(), p.periodEnd.toISOString()];

  it("steady state: the previous invoice ends right before, nothing moves", async () => {
    prisma.invoice.findFirst.mockResolvedValue({ periodEnd: new Date('2026-09-27T23:59:59.999Z') });
    expect(iso(await service.periodFor({ id: 'c1', billingCycleDay: 28 }, 2026, 10))).toEqual([
      '2026-09-28T00:00:00.000Z',
      '2026-10-27T23:59:59.999Z',
    ]);
  });

  it('switching day 1 -> 28 after September was invoiced: October starts 01/10, no double billing', async () => {
    prisma.invoice.findFirst.mockResolvedValue({ periodEnd: new Date('2026-09-30T23:59:59.999Z') });
    expect(iso(await service.periodFor({ id: 'c1', billingCycleDay: 28 }, 2026, 10))).toEqual([
      '2026-10-01T00:00:00.000Z',
      '2026-10-27T23:59:59.999Z',
    ]);
  });

  it('switching day 28 -> 1 after October was invoiced: November starts 28/10, no unbilled days', async () => {
    prisma.invoice.findFirst.mockResolvedValue({ periodEnd: new Date('2026-10-27T23:59:59.999Z') });
    expect(iso(await service.periodFor({ id: 'c1', billingCycleDay: 1 }, 2026, 11))).toEqual([
      '2026-10-28T00:00:00.000Z',
      '2026-11-30T23:59:59.999Z',
    ]);
  });

  it('a month with no invoice in between (no contract) is not stitched over', async () => {
    prisma.invoice.findFirst.mockResolvedValue({ periodEnd: new Date('2026-08-31T23:59:59.999Z') });
    expect(iso(await service.periodFor({ id: 'c1', billingCycleDay: 1 }, 2026, 10))).toEqual([
      '2026-10-01T00:00:00.000Z',
      '2026-10-31T23:59:59.999Z',
    ]);
  });
});

describe('toCents', () => {
  it('rounds half away from zero, like the invoice column', () => {
    const { toCents } = jest.requireActual('./contracts.service');
    expect(toCents(2996.595)).toBe(2996.6);
    expect(toCents(1.005)).toBe(1.01);
    expect(toCents(0.004)).toBe(0);
    expect(toCents(1750)).toBe(1750);
  });
});

// Real case 2026-12-29: Cartório's color HP 4203 went silent at 47 on 13/11
// (moved IP), came back on 29/12 at 726 (18 mono / 708 color); the dealer
// had already billed 0 -> 213 up to 27/11, recorded as a manual baseline.
describe('manual baseline newer than the last real reading', () => {
  let service: ContractsService;
  let prisma: { contract: { findFirst: jest.Mock }; device: { findMany: jest.Mock }; metric: { findFirst: jest.Mock; findMany: jest.Mock } };
  const janStart = new Date('2026-12-28T04:00:00Z');
  const janEnd = new Date('2027-01-28T03:59:59.999Z');
  const device4203 = {
    id: 'dev-4203',
    printerName: null,
    name: 'HPBB636E',
    host: '192.168.0.63',
    customLabel: null,
    serialNumber: null,
    manualBaselineDate: new Date('2026-11-28T02:59:59Z'),
    manualBaselinePageCount: BigInt(213),
    colorPagePriceOverride: '0.95',
  };

  beforeEach(async () => {
    prisma = {
      contract: { findFirst: jest.fn().mockResolvedValue({ pricingModel: 'PER_PAGE', pricePerPageMono: '0.06', pricePerPageColor: '0.06' }) },
      device: { findMany: jest.fn().mockResolvedValue([device4203]) },
      metric: {
        findFirst: jest.fn().mockResolvedValue({
          collectedAt: new Date('2026-11-13T21:03:01Z'),
          pageCount: BigInt(47),
          monoPageCount: BigInt(2),
          colorPageCount: BigInt(45),
        }),
        findMany: jest.fn().mockResolvedValue([
          { collectedAt: new Date('2026-12-29T16:05:24Z'), pageCount: BigInt(726), monoPageCount: BigInt(18), colorPageCount: BigInt(708) },
        ]),
      },
    };
    const moduleRef = await Test.createTestingModule({
      providers: [ContractsService, DevicePagesService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = moduleRef.get(ContractsService);
  });

  it('resumes from the manual baseline instead of re-billing from the stale reading', async () => {
    const result = await service.resolveBilling('t1', 'c1', janStart, janEnd);
    expect(result.hasContract).toBe(true);
    if (result.hasContract) {
      const d = result.perDevice[0];
      expect(d.pages).toBe(726 - 213);
      expect(d.usedManualBaseline).toBe(true);
      expect(d.startReading).toBe(213);
      // 213 split like the first real reading (708/726 color): 208 color, 5 mono.
      expect(d.colorPages).toBe(708 - 208);
      expect(d.monoPages).toBe(18 - 5);
    }
  });

  it('is ignored once a real reading newer than it exists before the period', async () => {
    prisma.metric.findFirst.mockResolvedValue({
      collectedAt: new Date('2027-01-27T20:00:00Z'),
      pageCount: BigInt(1500),
      monoPageCount: BigInt(40),
      colorPageCount: BigInt(1460),
    });
    prisma.metric.findMany.mockResolvedValue([
      { collectedAt: new Date('2027-02-20T12:00:00Z'), pageCount: BigInt(1800), monoPageCount: BigInt(50), colorPageCount: BigInt(1750) },
    ]);
    const result = await service.resolveBilling('t1', 'c1', new Date('2027-01-28T04:00:00Z'), new Date('2027-02-28T03:59:59.999Z'));
    if (result.hasContract) {
      expect(result.perDevice[0].pages).toBe(300);
      expect(result.perDevice[0].usedManualBaseline).toBe(false);
    }
  });

  it('never replaces a real reading when the manual date is inside the period', async () => {
    prisma.device.findMany.mockResolvedValue([{ ...device4203, manualBaselineDate: new Date('2027-01-05T12:00:00Z') }]);
    const result = await service.resolveBilling('t1', 'c1', janStart, janEnd);
    if (result.hasContract) {
      expect(result.perDevice[0].pages).toBe(726 - 47);
      expect(result.perDevice[0].usedManualBaseline).toBe(false);
    }
  });
});
