'use server';

import { revalidatePath } from 'next/cache';
import { parseBRNumber } from '@/lib/br-number';
import { redirect } from 'next/navigation';
import {
  assignDeviceCustomer,
  deleteManualReading,
  updateDeviceBillingExcluded,
  updateDeviceBillingTerms,
  updateDeviceLabel,
  updateDeviceManualBaseline,
} from '@/lib/api';

export async function assignCustomerAction(deviceId: string, formData: FormData) {
  const raw = String(formData.get('customerId') ?? '');

  try {
    await assignDeviceCustomer(deviceId, raw || null);
  } catch {
    redirect(`/devices/${deviceId}?customerError=1`);
  }
  revalidatePath(`/devices/${deviceId}`);
  revalidatePath('/');
  // No client JS on this form (plain Server Action submit), so there's no
  // in-place way to show a toast - redirecting with a query flag is the
  // standard no-JS-safe way to signal success back to the reloaded page.
  redirect(`/devices/${deviceId}?customerSaved=1`);
}

export async function updateLabelAction(deviceId: string, formData: FormData) {
  const raw = String(formData.get('customLabel') ?? '').trim();

  try {
    await updateDeviceLabel(deviceId, raw || null);
  } catch {
    redirect(`/devices/${deviceId}?labelError=1`);
  }
  revalidatePath(`/devices/${deviceId}`);
  revalidatePath('/');
  revalidatePath('/customers');
  redirect(`/devices/${deviceId}?labelSaved=1`);
}

export async function updateManualBaselineAction(deviceId: string, formData: FormData) {
  const rawDate = String(formData.get('manualBaselineDate') ?? '').trim();
  const rawCount = String(formData.get('manualBaselinePageCount') ?? '').trim();

  try {
    if (!rawDate || !rawCount) {
      await updateDeviceManualBaseline(deviceId, null, null);
    } else {
      await updateDeviceManualBaseline(deviceId, new Date(rawDate).toISOString(), Number(rawCount));
    }
  } catch {
    redirect(`/devices/${deviceId}?baselineError=1`);
  }
  revalidatePath(`/devices/${deviceId}`);
  revalidatePath(`/customers`);
  redirect(`/devices/${deviceId}?baselineSaved=1`);
}

// The form sends the value to switch TO (a hidden input), not a checkbox -
// an unchecked checkbox sends nothing, which would be ambiguous here.
export async function updateBillingExcludedAction(deviceId: string, formData: FormData) {
  const billingExcluded = formData.get('billingExcluded') === 'true';

  try {
    await updateDeviceBillingExcluded(deviceId, billingExcluded);
  } catch {
    redirect(`/devices/${deviceId}?billingError=1`);
  }
  revalidatePath(`/devices/${deviceId}`);
  revalidatePath('/');
  revalidatePath('/customers');
  revalidatePath('/contracts');
  redirect(`/devices/${deviceId}?billingSaved=1`);
}

export async function updateBillingTermsAction(deviceId: string, formData: FormData) {
  const rawMinimum = String(formData.get('minimumChargeOverride') ?? '').trim();
  // pt-BR input: "1.250,50" -> 1250.5
  const minimumChargeOverride = rawMinimum ? parseBRNumber(rawMinimum) : null;
  const rawColorPrice = String(formData.get('colorPagePriceOverride') ?? '').trim();
  const colorPagePriceOverride = rawColorPrice ? parseBRNumber(rawColorPrice) : null;
  const billEngineCounter = formData.get('billEngineCounter') === 'on';

  try {
    if (minimumChargeOverride != null && !Number.isFinite(minimumChargeOverride)) {
      throw new Error('invalid minimum');
    }
    if (colorPagePriceOverride != null && !Number.isFinite(colorPagePriceOverride)) {
      throw new Error('invalid color price');
    }
    await updateDeviceBillingTerms(deviceId, { minimumChargeOverride, colorPagePriceOverride, billEngineCounter });
  } catch {
    redirect(`/devices/${deviceId}?billingError=1`);
  }
  revalidatePath(`/devices/${deviceId}`);
  revalidatePath('/customers');
  redirect(`/devices/${deviceId}?billingTermsSaved=1`);
}

// Printers read by hand: take back a reading typed in wrong (the API keeps
// at least one - see ManualReadingsService.remove).
export async function deleteManualReadingAction(deviceId: string, readingId: string) {
  try {
    await deleteManualReading(deviceId, readingId);
  } catch (err) {
    const only = err instanceof Error && err.message.includes('failed: 400');
    redirect(`/devices/${deviceId}?readingError=${only ? 'only' : '1'}`);
  }
  revalidatePath(`/devices/${deviceId}`);
  redirect(`/devices/${deviceId}?readingDeleted=1`);
}
