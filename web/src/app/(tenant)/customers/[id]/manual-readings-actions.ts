'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { addManualReading, createManualDevice } from '@/lib/api';

// Printers read by hand (Device.manualReadings) - see ManualReadingsPanel.

// "274.416", "274 416" and "274416" all mean the same counter - people copy
// it from a spreadsheet or an e-mail.
function parseCounter(raw: FormDataEntryValue | null): number | null {
  const digits = String(raw ?? '').replace(/[\s.,]/g, '');
  if (!digits) return null;
  return /^\d+$/.test(digits) ? Number(digits) : NaN;
}

// apiMutate's error is "API <method> <path> failed: <status> <body>"; the
// service's own 400/409 messages are already Portuguese.
function apiErrorMessage(err: unknown): string | null {
  const raw = err instanceof Error ? err.message : '';
  const match = raw.match(/failed: (?:400|404|409) ([\s\S]*)$/);
  if (!match) return null;
  try {
    const body = JSON.parse(match[1]) as { message?: unknown };
    return typeof body.message === 'string' ? body.message : null;
  } catch {
    return null;
  }
}

export interface ManualBatchState {
  day: string;
  // What's still in each field: only the ones that failed keep their value.
  values: Record<string, string>;
  errors: Record<string, string>;
  saved: number;
  error: string | null;
}

// One form for all of a customer's hand-read printers: the customer sends
// the counters together, once a month, so they're typed in together.
export async function addManualReadingsAction(
  customerId: string,
  prev: ManualBatchState,
  formData: FormData,
): Promise<ManualBatchState> {
  const day = String(formData.get('day') ?? '');
  const values: Record<string, string> = {};
  const errors: Record<string, string> = {};
  let saved = 0;
  let any = false;

  for (const [key, raw] of formData.entries()) {
    if (!key.startsWith('count:')) continue;
    const deviceId = key.slice('count:'.length);
    const pageCount = parseCounter(raw);
    if (pageCount === null) continue;
    any = true;
    if (Number.isNaN(pageCount) || pageCount <= 0) {
      values[deviceId] = String(raw);
      errors[deviceId] = 'Digite só o número do contador.';
      continue;
    }
    try {
      await addManualReading(deviceId, pageCount, day);
      saved++;
    } catch (err) {
      unstable_rethrow(err);
      values[deviceId] = String(raw);
      errors[deviceId] = apiErrorMessage(err) ?? 'Não foi possível salvar esta leitura.';
    }
  }

  if (saved > 0) {
    revalidatePath(`/customers/${customerId}`);
  }
  return {
    day,
    values,
    errors,
    saved,
    error: any ? null : 'Digite o contador de pelo menos uma impressora.',
  };
}

export interface CreateManualDeviceState {
  created: string | null;
  error: string | null;
}

export async function createManualDeviceAction(
  customerId: string,
  _prev: CreateManualDeviceState,
  formData: FormData,
): Promise<CreateManualDeviceState> {
  const serialNumber = String(formData.get('serialNumber') ?? '').trim();
  const customLabel = String(formData.get('customLabel') ?? '').trim();
  const model = String(formData.get('model') ?? '').trim();
  const day = String(formData.get('day') ?? '');
  const pageCount = parseCounter(formData.get('pageCount'));
  if (!serialNumber) {
    return { created: null, error: 'Informe o número de série.' };
  }
  if (pageCount === null || Number.isNaN(pageCount) || pageCount <= 0) {
    return { created: null, error: 'Informe o contador atual (só o número).' };
  }
  try {
    const device = await createManualDevice({
      customerId,
      serialNumber,
      pageCount,
      day,
      ...(customLabel ? { customLabel } : {}),
      ...(model ? { model } : {}),
    });
    revalidatePath(`/customers/${customerId}`);
    return { created: device.customLabel ?? device.serialNumber ?? serialNumber, error: null };
  } catch (err) {
    unstable_rethrow(err);
    return { created: null, error: apiErrorMessage(err) ?? 'Não foi possível cadastrar a impressora.' };
  }
}
