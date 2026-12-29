import { BadRequestException, ConflictException } from '@nestjs/common';
import { ManualReadingsService, readingDay, readingInstant } from './manual-readings.service';
import type { PrismaService } from '../prisma/prisma.service';

describe('readingInstant / readingDay', () => {
  it('stores the reading of day D at the last second of D-1 (UTC)', () => {
    // Cartório closes on the 28th: the 28/12 counter must close the period
    // that ends 27/12 23:59:59.999Z and open the one starting 28/12 00:00Z.
    expect(readingInstant('2026-12-28').toISOString()).toBe('2026-12-27T23:59:59.000Z');
    expect(readingDay(readingInstant('2026-12-28'))).toBe('2026-12-28');
  });

  it('refuses something that is not a date', () => {
    expect(() => readingInstant('28/12/2026')).toThrow(BadRequestException);
    expect(() => readingInstant('2026-13-45')).toThrow(BadRequestException);
  });
});

describe('ManualReadingsService', () => {
  const manualDevice = { id: 'd1', tenantId: 't1', customerId: 'c1', manualReadings: true, serialNumber: 'BRDSP4814J', host: 'manual:BRDSP4814J' };
  let prisma: any;
  let service: ManualReadingsService;

  beforeEach(() => {
    prisma = {
      device: { findFirst: jest.fn().mockResolvedValue(manualDevice), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
      customer: { findFirst: jest.fn().mockResolvedValue({ id: 'c1' }) },
      metric: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn(),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'm1', ...data })),
        count: jest.fn(),
        deleteMany: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma));
    service = new ManualReadingsService(prisma as unknown as PrismaService);
  });

  describe('add', () => {
    it('stores an ordinary metrics row marked as manual', async () => {
      await service.add('t1', null, 'd1', { pageCount: 280000, day: '2026-12-29' }, 'admin@x');
      expect(prisma.metric.create).toHaveBeenCalledWith({
        data: {
          deviceId: 'd1',
          collectedAt: new Date('2026-12-28T23:59:59.000Z'),
          online: true,
          pageCount: BigInt(280000),
          raw: { source: 'manual', enteredBy: 'admin@x' },
        },
      });
    });

    it('refuses a counter lower than the reading before it (would bill as a reset)', async () => {
      prisma.metric.findFirst
        .mockResolvedValueOnce(null) // same day
        .mockResolvedValueOnce({ pageCount: BigInt(274416), collectedAt: readingInstant('2026-12-28') }) // before
        .mockResolvedValueOnce(null); // after
      await expect(service.add('t1', null, 'd1', { pageCount: 27441, day: '2026-12-29' }, 'a')).rejects.toThrow(
        /menor que a leitura anterior \(274\.416 em 28\/12\/2026\)/,
      );
      expect(prisma.metric.create).not.toHaveBeenCalled();
    });

    it('refuses a counter higher than a later reading', async () => {
      prisma.metric.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ pageCount: BigInt(1000), collectedAt: readingInstant('2026-12-20') });
      await expect(service.add('t1', null, 'd1', { pageCount: 2000, day: '2026-12-10' }, 'a')).rejects.toThrow(/maior que a leitura seguinte/);
    });

    it('refuses a second reading on the same day', async () => {
      prisma.metric.findFirst.mockResolvedValueOnce({ id: 'old' });
      await expect(service.add('t1', null, 'd1', { pageCount: 1, day: '2026-12-10' }, 'a')).rejects.toThrow(/Já existe uma leitura/);
    });

    it('refuses a future date', async () => {
      await expect(service.add('t1', null, 'd1', { pageCount: 1, day: '2999-01-01' }, 'a')).rejects.toThrow(/futuro/);
    });

    it('refuses a printer the agent reads', async () => {
      prisma.device.findFirst.mockResolvedValue({ ...manualDevice, manualReadings: false });
      await expect(service.add('t1', null, 'd1', { pageCount: 1, day: '2026-12-10' }, 'a')).rejects.toThrow(/lida pelo agente/);
    });

    it("keeps a customer-scoped user inside their own customer's devices", async () => {
      await service.add('t1', 'c1', 'd1', { pageCount: 1, day: '2026-12-10' }, 'a');
      expect(prisma.device.findFirst).toHaveBeenCalledWith({ where: { id: 'd1', tenantId: 't1', customerId: 'c1' } });
    });
  });

  describe('createDevice', () => {
    it('creates the device in billing with host manual:<serial> and its first reading', async () => {
      prisma.device.create.mockResolvedValue({ id: 'new' });
      await service.createDevice(
        't1',
        { customerId: 'c1', serialNumber: ' brdsp4814j ', customLabel: 'USB Sr. David', pageCount: 274416, day: '2026-12-28' },
        'admin@x',
      );
      expect(prisma.device.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: 't1',
          customerId: 'c1',
          serialNumber: 'BRDSP4814J',
          host: 'manual:BRDSP4814J',
          customLabel: 'USB Sr. David',
          manualReadings: true,
        }),
      });
      expect(prisma.device.create.mock.calls[0][0].data.billingExcluded).toBeUndefined();
      expect(prisma.metric.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ deviceId: 'new', pageCount: BigInt(274416), collectedAt: new Date('2026-12-27T23:59:59.000Z') }),
      });
    });

    it('refuses a serial that already exists (the agent already reads it)', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: 'other' });
      await expect(
        service.createDevice('t1', { customerId: 'c1', serialNumber: 'X1', pageCount: 1, day: '2026-12-28' }, 'a'),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('remove', () => {
    it('refuses to delete the only reading', async () => {
      prisma.metric.findFirst.mockResolvedValue({ id: 'm1', collectedAt: new Date(), pageCount: BigInt(5) });
      prisma.metric.count.mockResolvedValue(1);
      await expect(service.remove('t1', null, 'd1', 'm1')).rejects.toThrow(/única leitura/);
      expect(prisma.metric.deleteMany).not.toHaveBeenCalled();
    });

    it('deletes by id and collectedAt (hypertable key)', async () => {
      const at = readingInstant('2026-12-28');
      prisma.metric.findFirst.mockResolvedValue({ id: 'm1', collectedAt: at, pageCount: BigInt(5) });
      prisma.metric.count.mockResolvedValue(2);
      await service.remove('t1', null, 'd1', 'm1');
      expect(prisma.metric.deleteMany).toHaveBeenCalledWith({ where: { id: 'm1', collectedAt: at } });
    });
  });
});
