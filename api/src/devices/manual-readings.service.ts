import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

// Printers read by hand - see Device.manualReadings. A typed reading is an
// ordinary metrics row, so billing reads it like any agent reading.
//
// The date convention matters for billing: a reading "of day D" is the
// counter the customer wrote down when closing on day D, so it is stored as
// the last second of D-1 (UTC, like the billing periods themselves - see
// billing-cycle.util). That way the reading of the closing day ends the
// period that ends on D-1 AND is the starting reading of the period that
// begins on D, exactly how the dealer's own closing sheet reads ("28/11 a
// 28/12": the 28/12 counter closes one month and opens the next).
export function readingInstant(day: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new BadRequestException('Data da leitura inválida.');
  }
  const midnight = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(midnight.getTime())) {
    throw new BadRequestException('Data da leitura inválida.');
  }
  return new Date(midnight.getTime() - 1000);
}

// The reading's own day back from its stored instant (inverse of
// readingInstant) - what the panel shows and what a user typed.
export function readingDay(at: Date): string {
  return new Date(at.getTime() + 1000).toISOString().slice(0, 10);
}

function formatDay(at: Date): string {
  const [y, m, d] = readingDay(at).split('-');
  return `${d}/${m}/${y}`;
}

const MANUAL_SOURCE = 'manual';

@Injectable()
export class ManualReadingsService {
  constructor(private readonly prisma: PrismaService) {}

  async createDevice(
    tenantId: string,
    input: { customerId: string; serialNumber: string; model?: string; customLabel?: string; pageCount: number; day: string },
    enteredBy: string,
  ) {
    const serial = input.serialNumber.trim().toUpperCase();
    if (!serial) {
      throw new BadRequestException('Informe o número de série.');
    }
    const customer = await this.prisma.customer.findFirst({ where: { id: input.customerId, tenantId } });
    if (!customer) {
      throw new NotFoundException('customer not found');
    }
    const existing = await this.prisma.device.findUnique({ where: { tenantId_serialNumber: { tenantId, serialNumber: serial } } });
    if (existing) {
      throw new ConflictException(`Já existe uma impressora com o serial ${serial} no OmniPrint.`);
    }
    const at = readingInstant(input.day);
    this.assertNotFuture(at);

    return this.prisma.$transaction(async (tx) => {
      const device = await tx.device.create({
        data: {
          tenantId,
          customerId: customer.id,
          serialNumber: serial,
          host: `manual:${serial}`,
          name: input.model?.trim() || serial,
          model: input.model?.trim() || null,
          customLabel: input.customLabel?.trim() || null,
          manualReadings: true,
          firstSeenAt: at,
        },
      });
      await tx.metric.create({ data: this.metricData(device.id, at, input.pageCount, enteredBy) });
      return device;
    });
  }

  async list(tenantId: string, customerScope: string | null, deviceId: string) {
    const device = await this.manualDevice(tenantId, customerScope, deviceId);
    const rows = await this.prisma.metric.findMany({
      where: { deviceId: device.id, pageCount: { gt: 0 } },
      orderBy: { collectedAt: 'desc' },
      select: { id: true, collectedAt: true, pageCount: true, raw: true },
    });
    return rows.map((r) => ({
      id: r.id,
      day: readingDay(r.collectedAt),
      collectedAt: r.collectedAt.toISOString(),
      pageCount: Number(r.pageCount),
      enteredBy: (r.raw as { enteredBy?: string } | null)?.enteredBy ?? null,
    }));
  }

  async add(tenantId: string, customerScope: string | null, deviceId: string, input: { pageCount: number; day: string }, enteredBy: string) {
    const device = await this.manualDevice(tenantId, customerScope, deviceId);
    const at = readingInstant(input.day);
    this.assertNotFuture(at);

    const sameDay = await this.prisma.metric.findFirst({ where: { deviceId: device.id, collectedAt: at } });
    if (sameDay) {
      throw new BadRequestException(`Já existe uma leitura em ${formatDay(at)}. Apague a antiga para lançar outra.`);
    }
    // A counter lower than the reading before it would read as the printer
    // being reset, and billing would then count the whole new number as
    // pages (see sumWithResetHandling) - a typo like 4.897 for 48.970 must
    // be refused here, not billed.
    const [before, after] = await Promise.all([
      this.prisma.metric.findFirst({
        where: { deviceId: device.id, collectedAt: { lt: at }, pageCount: { gt: 0 } },
        orderBy: { collectedAt: 'desc' },
      }),
      this.prisma.metric.findFirst({
        where: { deviceId: device.id, collectedAt: { gt: at }, pageCount: { gt: 0 } },
        orderBy: { collectedAt: 'asc' },
      }),
    ]);
    if (before && input.pageCount < Number(before.pageCount)) {
      throw new BadRequestException(
        `O contador ${fmt(input.pageCount)} é menor que a leitura anterior (${fmt(Number(before.pageCount))} em ${formatDay(before.collectedAt)}).`,
      );
    }
    if (after && input.pageCount > Number(after.pageCount)) {
      throw new BadRequestException(
        `O contador ${fmt(input.pageCount)} é maior que a leitura seguinte (${fmt(Number(after.pageCount))} em ${formatDay(after.collectedAt)}).`,
      );
    }
    const metric = await this.prisma.metric.create({ data: this.metricData(device.id, at, input.pageCount, enteredBy) });
    return { device, reading: { id: metric.id, day: readingDay(at), pageCount: input.pageCount } };
  }

  async remove(tenantId: string, customerScope: string | null, deviceId: string, readingId: string) {
    const device = await this.manualDevice(tenantId, customerScope, deviceId);
    const metric = await this.prisma.metric.findFirst({ where: { id: readingId, deviceId: device.id } });
    if (!metric) {
      throw new NotFoundException('reading not found');
    }
    const count = await this.prisma.metric.count({ where: { deviceId: device.id, pageCount: { gt: 0 } } });
    if (count <= 1) {
      throw new BadRequestException('Esta é a única leitura da impressora - lance a leitura certa antes de apagar esta.');
    }
    await this.prisma.metric.deleteMany({ where: { id: metric.id, collectedAt: metric.collectedAt } });
    return { device, reading: { id: metric.id, day: readingDay(metric.collectedAt), pageCount: Number(metric.pageCount) } };
  }

  private async manualDevice(tenantId: string, customerScope: string | null, deviceId: string) {
    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, tenantId, ...(customerScope ? { customerId: customerScope } : {}) },
    });
    if (!device) {
      throw new NotFoundException('device not found');
    }
    if (!device.manualReadings) {
      throw new BadRequestException('Esta impressora é lida pelo agente - não aceita leitura manual.');
    }
    return device;
  }

  private assertNotFuture(at: Date) {
    if (at.getTime() > Date.now()) {
      throw new BadRequestException('A data da leitura não pode ser no futuro.');
    }
  }

  private metricData(deviceId: string, at: Date, pageCount: number, enteredBy: string) {
    return {
      deviceId,
      collectedAt: at,
      online: true,
      pageCount: BigInt(pageCount),
      raw: { source: MANUAL_SOURCE, enteredBy },
    };
  }
}

function fmt(n: number): string {
  return n.toLocaleString('pt-BR');
}
