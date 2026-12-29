'use client';

import Link from 'next/link';
import { useActionState } from 'react';
import { Banner } from '@/components/Banner';
import { buttonClasses } from '@/components/Button';
import {
  addManualReadingsAction,
  createManualDeviceAction,
  type CreateManualDeviceState,
  type ManualBatchState,
} from './manual-readings-actions';

export interface ManualDeviceRow {
  id: string;
  label: string;
  serialNumber: string | null;
  billingExcluded: boolean;
  // Last typed reading: the day it was read (YYYY-MM-DD) and the counter.
  lastDay: string | null;
  lastCount: number | null;
}

const INPUT =
  'rounded-lg border border-line bg-surface px-3 py-1.5 text-sm text-ink outline-none transition-colors focus:border-accent';

function formatDay(day: string | null): string {
  if (!day) return '—';
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}

// Printers no agent can read (USB on a PC without the agent, off the
// network): the customer sends their counters each month and they're typed
// in here - all at once, since they arrive together. Billing reads them
// exactly like agent readings (see the API's Device.manualReadings).
export function ManualReadingsPanel({
  customerId,
  devices,
  today,
  canCreate,
}: {
  customerId: string;
  devices: ManualDeviceRow[];
  today: string;
  canCreate: boolean;
}) {
  const initialBatch: ManualBatchState = { day: today, values: {}, errors: {}, saved: 0, error: null };
  const [batch, batchAction, batchPending] = useActionState(addManualReadingsAction.bind(null, customerId), initialBatch);
  const initialCreate: CreateManualDeviceState = { created: null, error: null };
  const [created, createAction, createPending] = useActionState(createManualDeviceAction.bind(null, customerId), initialCreate);

  const empty = devices.length === 0;
  return (
    <section className={empty ? 'mb-4' : 'mb-6 rounded-xl border border-line bg-surface p-5'}>
      {!empty && <h2 className="text-sm font-medium text-ink">Leituras manuais</h2>}
      <p className={`mt-0.5 mb-3 text-xs text-ink-faint ${empty ? 'hidden' : ''}`}>
        Impressoras que nenhum agente consegue ler (USB num computador sem agente, fora da rede). Digite o contador
        total que o cliente enviar, com o dia em que ele foi lido - a leitura do dia do fechamento fecha o mês e abre
        o seguinte. A fatura só é gerada sozinha depois que todas estiverem lançadas.
      </p>

      {devices.length > 0 && (
        <form action={batchAction} className="mb-5">
          {batch.saved > 0 && (
            <Banner tone="success">
              {batch.saved === 1 ? '1 leitura salva.' : `${batch.saved} leituras salvas.`}
              {Object.keys(batch.errors).length > 0 && ' Confira as que ficaram com erro abaixo.'}
            </Banner>
          )}
          {batch.error && <Banner tone="error">{batch.error}</Banner>}
          <label className="mb-3 flex items-center gap-2 text-sm text-ink-soft">
            Dia da leitura
            <input type="date" name="day" required max={today} defaultValue={batch.day} key={batch.day} className={INPUT} />
          </label>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line text-left text-xs text-ink-faint">
                  <th className="py-2 pr-3 font-medium">Impressora</th>
                  <th className="py-2 pr-3 font-medium">Série</th>
                  <th className="py-2 pr-3 font-medium">Última leitura</th>
                  <th className="py-2 font-medium">Contador novo</th>
                </tr>
              </thead>
              <tbody>
                {devices.map((d) => (
                  <tr key={d.id} className="border-b border-line last:border-0 align-top">
                    <td className="py-2 pr-3">
                      <Link href={`/devices/${d.id}`} className="text-ink hover:text-accent">
                        {d.label}
                      </Link>
                      {d.billingExcluded && <span className="ml-2 text-xs text-ink-faint">(fora do contrato)</span>}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs text-ink-soft">{d.serialNumber ?? '—'}</td>
                    <td className="py-2 pr-3 text-ink-soft">
                      {d.lastCount !== null ? `${d.lastCount.toLocaleString('pt-BR')} em ${formatDay(d.lastDay)}` : '—'}
                    </td>
                    <td className="py-2">
                      <input
                        name={`count:${d.id}`}
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder="ex.: 280.512"
                        defaultValue={batch.values[d.id] ?? ''}
                        // A fresh key after each save empties the fields
                        // that went through and keeps the failed ones.
                        key={`${d.id}:${batch.saved}:${batch.values[d.id] ?? ''}`}
                        className={`${INPUT} w-36`}
                      />
                      {batch.errors[d.id] && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{batch.errors[d.id]}</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button type="submit" disabled={batchPending} className={`mt-3 ${buttonClasses('primary', 'sm')}`}>
            {batchPending ? 'Salvando...' : 'Salvar leituras'}
          </button>
        </form>
      )}

      {canCreate && (
        <details className="rounded-lg border border-dashed border-line p-4">
          <summary className="cursor-pointer text-sm text-ink">Adicionar impressora com leitura manual</summary>
          <form action={createAction} className="mt-3 grid gap-3 sm:grid-cols-2">
            <p className="text-xs text-ink-faint sm:col-span-2">
              Para uma impressora que nenhum agente consegue ler. Ela entra na cobrança a partir desta leitura, e todo
              mês o contador que o cliente enviar é lançado aqui. Se um agente passar a encontrá-la (mesmo número de
              série), ele assume as leituras sozinho.
            </p>
            {created.created && (
              <Banner tone="success" className="sm:col-span-2">
                {created.created} cadastrada - já entra na cobrança a partir dessa leitura.
              </Banner>
            )}
            {created.error && (
              <Banner tone="error" className="sm:col-span-2">
                {created.error}
              </Banner>
            )}
            <label className="flex flex-col gap-1 text-xs text-ink-soft">
              Número de série *
              <input name="serialNumber" required className={`${INPUT} font-mono uppercase`} placeholder="BRDSP4814J" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-ink-soft">
              Nome / local
              <input name="customLabel" className={INPUT} placeholder="USB - Recepção" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-ink-soft">
              Modelo
              <input name="model" className={INPUT} placeholder="HP LaserJet M404" />
            </label>
            <span />
            <label className="flex flex-col gap-1 text-xs text-ink-soft">
              Contador total *
              <input name="pageCount" required inputMode="numeric" autoComplete="off" className={INPUT} placeholder="274.416" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-ink-soft">
              Dia da leitura *
              <input type="date" name="day" required max={today} defaultValue={today} className={INPUT} />
            </label>
            <div className="sm:col-span-2">
              <button type="submit" disabled={createPending} className={buttonClasses('secondary', 'sm')}>
                {createPending ? 'Cadastrando...' : 'Cadastrar impressora'}
              </button>
            </div>
          </form>
        </details>
      )}
    </section>
  );
}
