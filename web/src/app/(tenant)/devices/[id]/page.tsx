import Link from 'next/link';
import { HelpTip } from '@/components/HelpTip';
import { notFound } from 'next/navigation';
import {
  listManualReadings,
  getDevice,
  getDeviceMetrics,
  getDevicePageTrend,
  getDeviceSupplyTrend,
  getDeviceSupplyForecast,
  getDeviceCurrentMonthPages,
  getCurrentPeriodBilling,
  getCustomers,
  getSession,
  getViewerTimeZone,
  type Metric,
} from '@/lib/api';
import { displayPageCount, engineDisplayPageCount } from '@/lib/pages';
import { deviceAddressLabel, printerModelLabel } from '@/lib/printer-model';
import { deriveHealth, deviceHealth } from '@/lib/health';
import { StatusBadge } from '@/components/StatusBadge';
import { SupplyBar } from '@/components/SupplyBar';
import { SupplyForecastFacts } from '@/components/SupplyForecastFacts';
import { Panel, PanelSection } from '@/components/Panel';
import { SubmitButton } from '@/components/SubmitButton';
import { Banner } from '@/components/Banner';
import { ConfirmSubmit } from '@/components/ConfirmSubmit';
import { TrendChart } from '@/components/TrendChart';
import {
  assignCustomerAction,
  deleteManualReadingAction,
  updateBillingExcludedAction,
  updateBillingTermsAction,
  updateLabelAction,
  updateManualBaselineAction,
} from './actions';

const fieldClass =
  'rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink outline-none transition-colors focus:border-accent';
const integer = new Intl.NumberFormat('pt-BR');
const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

function formatShortDate(dateStr: string): string {
  const [, month, day] = dateStr.split('-');
  return `${day}/${month}`;
}

// Server Components render on the server (UTC) - without an explicit
// timeZone this would always show UTC regardless of who's actually
// looking at the page. See getViewerTimeZone's comment.
function formatDateTime(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium', timeZone }).format(new Date(iso));
}

function formatPageCount(value: number | string | null): string {
  if (value == null) return '—';
  return new Intl.NumberFormat('pt-BR').format(Number(value));
}

// Just "DD/MM" - used as a short "desde ..." caption under a page-count
// figure, to make clear which two figures start counting from different
// dates (the manual baseline date vs. a device's first real reading) rather
// than looking like directly comparable totals for the same window.
function formatShortReadingDate(iso: string | null, timeZone?: string): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', timeZone }).format(new Date(iso));
}

function formatUptime(ticks: string | null): string {
  if (ticks == null) return '—';
  const totalSeconds = Number(ticks) / 100; // SNMP TimeTicks are hundredths of a second
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  return `${days}d ${hours}h`;
}

export default async function DevicePage(props: PageProps<'/devices/[id]'>) {
  const { id } = await props.params;
  const searchParams = await props.searchParams;
  const customerSaved = searchParams?.customerSaved === '1';
  const customerError = searchParams?.customerError === '1';
  const labelSaved = searchParams?.labelSaved === '1';
  const labelError = searchParams?.labelError === '1';
  const baselineSaved = searchParams?.baselineSaved === '1';
  const baselineError = searchParams?.baselineError === '1';
  const billingSaved = searchParams?.billingSaved === '1';
  const billingError = searchParams?.billingError === '1';
  const billingTermsSaved = searchParams?.billingTermsSaved === '1';
  const readingDeleted = searchParams?.readingDeleted === '1';
  const readingError = searchParams?.readingError;

  const device = await getDevice(id);
  if (!device) {
    notFound();
  }

  const [metrics, session, pageTrend, supplyTrend, supplyForecast, currentMonthPages, tz] = await Promise.all([
    getDeviceMetrics(id, 50),
    getSession(),
    getDevicePageTrend(id, 30),
    getDeviceSupplyTrend(id, 30),
    getDeviceSupplyForecast(id, 90),
    getDeviceCurrentMonthPages(id),
    getViewerTimeZone(),
  ]);
  const manualReadings = device.manualReadings ? await listManualReadings(id) : [];
  const forecastByDescription = new Map(supplyForecast.map((f) => [f.description, f]));
  const isTenantWide = session != null && !session.customerId;
  const customers = isTenantWide ? await getCustomers() : [];
  // Contract/billing data is tenant-wide-admin-only (same access rule as
  // the contract page itself) - a customer-scoped login viewing their own
  // device never sees this. Only fetched when there's actually a customer
  // to have a contract with; billing is the exact same "current month"
  // call the contract page already uses, so this device's own revenue is
  // just its entry in that response's perDevice array - no new backend
  // endpoint needed.
  const billing = isTenantWide && device.customerId ? await getCurrentPeriodBilling(device.customerId) : null;
  const deviceRevenue = billing?.hasContract ? billing.perDevice.find((d) => d.deviceId === device.id) : undefined;
  const pageTrendData = pageTrend.map((p) => ({ label: formatShortDate(p.date), value: p.pages }));
  const supplyTrendData = supplyTrend
    .filter((p): p is { date: string; percent: number } => p.percent != null)
    .map((p) => ({ label: formatShortDate(p.date), value: p.percent }));

  const health = deviceHealth(device);
  const latest = metrics[0];
  const boundAssignCustomer = assignCustomerAction.bind(null, device.id);
  const boundUpdateLabel = updateLabelAction.bind(null, device.id);
  const boundUpdateManualBaseline = updateManualBaselineAction.bind(null, device.id);
  const boundUpdateBillingExcluded = updateBillingExcludedAction.bind(null, device.id);
  const boundUpdateBillingTerms = updateBillingTermsAction.bind(null, device.id);
  const agentReportedName = device.printerName ?? device.name ?? device.host;

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <Link href="/dashboard" className="text-sm text-ink-muted transition-colors hover:text-accent">
        ← Voltar
      </Link>

      {customerSaved && <Banner tone="success" className="mt-4">Cliente atualizado.</Banner>}
      {customerError && <Banner tone="error" className="mt-4">Não foi possível atualizar o cliente. Tente novamente.</Banner>}
      {labelSaved && <Banner tone="success" className="mt-4">Apelido salvo.</Banner>}
      {labelError && <Banner tone="error" className="mt-4">Não foi possível salvar o apelido. Tente novamente.</Banner>}
      {baselineSaved && <Banner tone="success" className="mt-4">Leitura inicial salva.</Banner>}
      {baselineError && <Banner tone="error" className="mt-4">Não foi possível salvar a leitura inicial. Tente novamente.</Banner>}
      {billingSaved && (
        <Banner tone="success" className="mt-4">
          {device.billingExcluded
            ? 'Impressora marcada como fora do contrato - não entra mais no faturamento.'
            : 'Impressora voltou a entrar no faturamento do contrato.'}
        </Banner>
      )}
      {billingTermsSaved && <Banner tone="success" className="mt-4">Condições de cobrança da impressora salvas.</Banner>}
      {readingDeleted && <Banner tone="success" className="mt-4">Leitura apagada.</Banner>}
      {readingError && (
        <Banner tone="error" className="mt-4">
          {readingError === 'only'
            ? 'Esta é a única leitura da impressora - lance a leitura certa antes de apagar esta.'
            : 'Não foi possível apagar a leitura. Tente novamente.'}
        </Banner>
      )}
      {billingError && (
        <Banner tone="error" className="mt-4">
          Não foi possível alterar o faturamento desta impressora. É preciso ter a permissão de contratos.
        </Banner>
      )}

      {isTenantWide && device.reviewPending && (
        <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/40">
          <h2 className="text-sm font-semibold text-amber-900 dark:text-amber-200">Impressora nova para revisar<HelpTip term="revisar" /></h2>
          <p className="mt-1 text-sm text-amber-900/90 dark:text-amber-200/90">
            O agente{device.customer ? ` de ${device.customer.name}` : ''} encontrou esta impressora fora da rede dele (numa rede
            compartilhada ela pode ser de outra empresa) ou ainda sem conseguir ler o contador dela - por isso entrou{' '}
            <strong>fora do contrato</strong> e ainda não é cobrada.
            Confira o cliente logo abaixo (troque se não for dele) e decida:
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <form action={boundUpdateBillingExcluded}>
              <input type="hidden" name="billingExcluded" value="false" />
              <SubmitButton variant="primary" size="sm" pendingLabel="Salvando...">
                Confirmar e incluir no contrato
              </SubmitButton>
            </form>
            <form action={boundUpdateBillingExcluded}>
              <input type="hidden" name="billingExcluded" value="true" />
              <SubmitButton variant="secondary" size="sm" pendingLabel="Salvando...">
                Manter fora do contrato
              </SubmitButton>
            </form>
          </div>
        </div>
      )}

      <header className="mt-4 mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-balance text-ink">{device.customLabel ?? agentReportedName}</h1>
          <p className="mt-1 text-sm text-ink-muted">
            {printerModelLabel(device) ? <span className="font-medium text-ink">{printerModelLabel(device)} · </span> : null}
            {deviceAddressLabel(device.host)}
            {device.serialNumber ? ` · S/N ${device.serialNumber}` : ''}
          </p>
          {device.customLabel && (
            <p className="mt-0.5 text-sm text-ink-muted">Nome informado pelo agente: {agentReportedName}</p>
          )}
          {!isTenantWide && device.customer && <p className="mt-2 text-xs text-ink-muted">Cliente: {device.customer.name}</p>}
        </div>
        <StatusBadge health={health} />
      </header>

      {device.manualReadings && (
        <PanelSection
          title="Leituras manuais"
          hint="Esta impressora não é lida por agente: o contador é informado pelo cliente e lançado na página do cliente (aba Impressoras)."
          className="mb-6"
        >
          <div className="px-5 pt-3">
            {device.customerId && (
              <Link href={`/customers/${device.customerId}?tab=impressoras`} className="text-sm text-accent hover:underline">
                Lançar nova leitura →
              </Link>
            )}
          </div>
          <table className="mt-2 w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-ink-faint">
                <th className="px-5 py-2 font-medium">Dia da leitura</th>
                <th className="px-5 py-2 font-medium">Contador</th>
                <th className="px-5 py-2 font-medium">Lançada por</th>
                <th className="px-5 py-2" />
              </tr>
            </thead>
            <tbody>
              {manualReadings.map((r) => {
                const [y, m, d] = r.day.split('-');
                return (
                  <tr key={r.id} className="border-b border-line last:border-0">
                    <td className="px-5 py-2 text-ink">{`${d}/${m}/${y}`}</td>
                    <td className="px-5 py-2 text-ink">{integer.format(r.pageCount)}</td>
                    <td className="px-5 py-2 text-ink-soft">{r.enteredBy ?? '—'}</td>
                    <td className="px-5 py-2 text-right">
                      {isTenantWide && manualReadings.length > 1 && (
                        <form action={deleteManualReadingAction.bind(null, device.id, r.id)}>
                          <ConfirmSubmit
                            label="Apagar"
                            size="sm"
                            question={`Apagar a leitura de ${d}/${m}/${y} (${integer.format(r.pageCount)})? A cobrança passa a usar as outras leituras.`}
                            confirmLabel="Sim, apagar leitura"
                            pendingLabel="Apagando..."
                          />
                        </form>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </PanelSection>
      )}

      {/* Usability review 2026-11-10: apelido and cliente used to be two
          cramped inline forms under the title. One small panel, labelled. */}
      {isTenantWide && (
        <Panel className="mb-6">
          <h2 className="mb-3 text-sm font-medium text-ink-muted">Identificação</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <form action={boundUpdateLabel} className="flex flex-col gap-1">
              <label htmlFor="customLabel" className="text-xs text-ink-muted">
                Apelido <span className="text-ink-faint">(como a sua equipe chama esta impressora)</span>
              </label>
              <div className="flex gap-2">
                <input
                  id="customLabel"
                  name="customLabel"
                  defaultValue={device.customLabel ?? ''}
                  placeholder="ex.: Recepção 2º andar"
                  className={`min-w-0 flex-1 ${fieldClass}`}
                />
                <SubmitButton variant="secondary" size="sm" pendingLabel="Salvando...">
                  Salvar
                </SubmitButton>
              </div>
            </form>
            <form action={boundAssignCustomer} className="flex flex-col gap-1">
              <label htmlFor="customerId" className="text-xs text-ink-muted">
                Cliente <span className="text-ink-faint">(de quem é esta impressora)</span>
              </label>
              <div className="flex gap-2">
                <select id="customerId" name="customerId" defaultValue={device.customerId ?? ''} className={`min-w-0 flex-1 ${fieldClass}`}>
                  <option value="">Sem cliente</option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <SubmitButton variant="secondary" size="sm" pendingLabel="Salvando...">
                  Salvar
                </SubmitButton>
              </div>
            </form>
          </div>
        </Panel>
      )}

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <Panel>
          <h2 className="mb-3 text-sm font-medium text-ink-muted">Suprimentos</h2>
          {latest?.supplies && latest.supplies.length > 0 ? (
            <div className="space-y-3">
              {latest.supplies
                .filter((s) => s.class === 'supply')
                .map((s, i) => {
                  const raw = forecastByDescription.get(s.description);
                  const forecast = raw && {
                    ...raw,
                    leftoverPercent: raw.replacement?.leftoverPercent ?? null,
                    replacedAt: raw.replacement?.at ?? null,
                  };
                  return (
                    <div key={i}>
                      <SupplyBar supply={s} forecast={forecast ?? undefined} />
                      {forecast && (
                        <div className="mt-0.5 pl-4">
                          <SupplyForecastFacts forecast={forecast} />
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          ) : (
            <p className="text-sm text-ink-faint">Sem dados de suprimento.</p>
          )}
        </Panel>

        <Panel>
          <h2 className="mb-3 text-sm font-medium text-ink-muted">Informações</h2>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-ink-muted">Páginas impressas<HelpTip term="paginasImpressas" /></dt>
              <dd className="tabular-nums font-medium text-ink">{formatPageCount(displayPageCount(latest ?? null))}</dd>
            </div>
            {latest && engineDisplayPageCount(latest) != null && displayPageCount(latest) !== engineDisplayPageCount(latest) && (
              <div className="flex justify-between gap-4">
                <dt className="text-ink-muted">Contador do mecanismo<HelpTip term="contadorMecanismo" /></dt>
                <dd className="tabular-nums text-ink-faint">{formatPageCount(engineDisplayPageCount(latest))}</dd>
              </div>
            )}
            <div className="flex justify-between gap-4">
              <dt className="text-ink-muted">
                Impresso no período (até agora)
                {currentMonthPages.counterReset && (
                  <span
                    title={
                      currentMonthPages.usedFallbackForReset
                        ? 'O contador de páginas impressas reiniciou neste mês - esse trecho foi calculado pelo contador do mecanismo.'
                        : 'Contador reiniciado neste mês - páginas já recalculadas corretamente.'
                    }
                    className="ml-1 text-amber-600 dark:text-amber-400"
                  >
                    *
                  </span>
                )}
                {currentMonthPages.usedManualBaseline && (
                  <span
                    title="Leitura anterior informada manualmente - monitoramento começou depois do início do mês."
                    className="ml-1 text-accent"
                  >
                    †
                  </span>
                )}
              </dt>
              <dd className="text-right">
                <div className="tabular-nums font-medium text-ink">{formatPageCount(currentMonthPages.pages)}</div>
                <div className="text-xs text-ink-faint">desde {formatShortReadingDate(currentMonthPages.startReadingAt, tz)}</div>
              </dd>
            </div>
            {currentMonthPages.enginePages !== currentMonthPages.pages && (
              <div className="flex justify-between gap-4">
                <dt className="text-ink-muted">Mecanismo, no período<HelpTip term="contadorMecanismo" /></dt>
                <dd className="text-right">
                  <div className="tabular-nums text-ink-faint">{formatPageCount(currentMonthPages.enginePages)}</div>
                  <div className="text-xs text-ink-faint">
                    desde {formatShortReadingDate(currentMonthPages.engineStartReadingAt, tz)}
                  </div>
                </dd>
              </div>
            )}
            {isTenantWide && device.customerId && (
              <div className="flex justify-between gap-4">
                <dt className="text-ink-muted">Receita estimada no período<HelpTip term="receitaEstimada" /></dt>
                <dd className="text-right">
                  {device.billingExcluded ? (
                    <span className="text-ink-faint">fora do contrato</span>
                  ) : !billing?.hasContract ? (
                    <span className="text-ink-faint">sem contrato ativo</span>
                  ) : billing.contract.pricingModel === 'FLAT_RATE' ? (
                    <span className="text-ink-faint">não aplicável (mensalidade fixa)</span>
                  ) : (
                    <span
                      className="tabular-nums font-medium text-ink"
                      title="Rateio proporcional pelo uso desta impressora, não um valor cobrado por dispositivo."
                    >
                      ≈ {currency.format(deviceRevenue?.usageRevenue ?? 0)}
                    </span>
                  )}
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-4">
              <dt className="text-ink-muted">Tempo ligada</dt>
              <dd className="text-ink">{formatUptime(latest?.uptimeTicks ?? null)}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-muted">Painel</dt>
              <dd className="text-ink">{latest?.consoleDisplay || '—'}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-muted">Descrição (SNMP)</dt>
              <dd className="max-w-[60%] text-right text-ink">{latest?.sysDescr || '—'}</dd>
            </div>
          </dl>
        </Panel>
      </div>

      {isTenantWide && (
        <Panel className="mt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="mb-1 text-sm font-medium text-ink-muted">
                Faturamento:{' '}
                {device.billingExcluded ? (
                  <span className="text-amber-600 dark:text-amber-400">fora do contrato</span>
                ) : (
                  <span className="text-ink">entra no contrato</span>
                )}
                <HelpTip term={device.billingExcluded ? 'foraDoContrato' : 'entraNoContrato'} />
              </h2>
              <p className="text-xs text-ink-faint">
                {device.billingExcluded
                  ? 'Esta impressora continua monitorada (status, suprimentos, páginas), mas não entra na fatura do cliente.'
                  : 'Marque como fora do contrato uma impressora que o agente encontrou mas que você não atende (ex.: outra unidade do cliente) - ela segue monitorada, só não entra na fatura.'}
              </p>
            </div>
            <form action={boundUpdateBillingExcluded}>
              <input type="hidden" name="billingExcluded" value={device.billingExcluded ? 'false' : 'true'} />
              <SubmitButton variant="secondary" size="sm" pendingLabel="Salvando...">
                {device.billingExcluded ? 'Incluir no contrato' : 'Marcar como fora do contrato'}
              </SubmitButton>
            </form>
          </div>
          {!device.billingExcluded && (
            <form action={boundUpdateBillingTerms} className="mt-4 flex flex-wrap items-end gap-4 border-t border-line pt-4">
              <div>
                <label htmlFor="minimumChargeOverride" className="block text-xs text-ink-muted">
                  Mínimo desta impressora (R$)
                  <HelpTip term="minimoProprio" />
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  id="minimumChargeOverride"
                  name="minimumChargeOverride"
                  defaultValue={device.minimumChargeOverride ? String(Number(device.minimumChargeOverride)).replace('.', ',') : ''}
                  placeholder="padrão do contrato"
                  className={`mt-1 w-36 ${fieldClass}`}
                />
              </div>
              <div>
                <label htmlFor="colorPagePriceOverride" className="block text-xs text-ink-muted">
                  Preço da página colorida (R$)
                  <HelpTip term="precoCorProprio" />
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  id="colorPagePriceOverride"
                  name="colorPagePriceOverride"
                  defaultValue={device.colorPagePriceOverride ? String(Number(device.colorPagePriceOverride)).replace('.', ',') : ''}
                  placeholder="padrão do contrato"
                  className={`mt-1 w-36 ${fieldClass}`}
                />
              </div>
              <label className="flex items-center gap-2 text-xs text-ink-muted">
                <input type="checkbox" name="billEngineCounter" defaultChecked={device.billEngineCounter} />
                Cobrar pelo contador total (mecanismo)
                <HelpTip term="cobrarPeloMecanismo" />
              </label>
              <SubmitButton variant="secondary" size="sm" pendingLabel="Salvando...">
                Salvar
              </SubmitButton>
              <p className="w-full text-xs text-ink-faint">
                Mínimo: só para contratos &quot;Mínimo por impressora&quot; - em branco usa o do contrato. Preço colorido:
                para contratos por página ou mínimo por impressora, quando esta impressora tem preço próprio. Contador total:
                use quando você cobra esta impressora pelo contador do mecanismo, não pelo de páginas impressas.
              </p>
            </form>
          )}
        </Panel>
      )}

      {isTenantWide && (
        <Panel className="mt-6">
          <h2 className="mb-1 text-sm font-medium text-ink-muted">Leitura inicial manual<HelpTip term="leituraInicialManual" /></h2>
          <p className="mb-4 text-xs text-ink-faint">
            Se este dispositivo já imprimia antes do monitoramento começar, informe aqui a contagem de páginas que ele
            já tinha em uma data conhecida - o faturamento passa a contar a partir desse ponto em vez de só a partir da
            primeira coleta real.
          </p>
          <form action={boundUpdateManualBaseline} className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="manualBaselineDate" className="block text-xs text-ink-muted">
                Data da leitura
              </label>
              <input
                type="date"
                id="manualBaselineDate"
                name="manualBaselineDate"
                defaultValue={device.manualBaselineDate ? device.manualBaselineDate.slice(0, 10) : ''}
                className={`mt-1 ${fieldClass}`}
              />
            </div>
            <div>
              <label htmlFor="manualBaselinePageCount" className="block text-xs text-ink-muted">
                Páginas até essa data
              </label>
              <input
                type="number"
                min={0}
                id="manualBaselinePageCount"
                name="manualBaselinePageCount"
                defaultValue={device.manualBaselinePageCount ?? ''}
                placeholder="ex.: 200000"
                className={`mt-1 w-40 ${fieldClass}`}
              />
            </div>
            <SubmitButton variant="secondary" size="sm" pendingLabel="Salvando...">
              Salvar
            </SubmitButton>
            {device.manualBaselineDate && (
              <p className="w-full text-xs text-ink-faint">
                Deixe os dois campos em branco e salve para remover a leitura manual.
              </p>
            )}
          </form>
        </Panel>
      )}

      <div className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2">
        <Panel>
          <h2 className="mb-1 text-sm font-medium text-ink-muted">Páginas por dia</h2>
          <p className="mb-4 text-xs text-ink-faint">Últimos 30 dias.</p>
          <TrendChart data={pageTrendData} formatValue={(v) => integer.format(Math.round(v))} />
        </Panel>
        <Panel>
          <h2 className="mb-1 text-sm font-medium text-ink-muted">Suprimento mais baixo</h2>
          <p className="mb-4 text-xs text-ink-faint">Menor nível entre os consumíveis, últimos 30 dias.</p>
          <TrendChart data={supplyTrendData} formatValue={(v) => `${Math.round(v)}%`} />
        </Panel>
      </div>

      <PanelSection title="Histórico de coletas" className="mt-6">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface-2 text-xs uppercase tracking-wide text-ink-muted">
              <tr>
                <th className="px-5 py-2 font-medium">Coletado em</th>
                <th className="px-5 py-2 font-medium">Status</th>
                <th className="px-5 py-2 font-medium">Páginas</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {metrics.slice(0, HISTORY_VISIBLE).map((m) => (
                <HistoryRow key={m.id} m={m} tz={tz} />
              ))}
            </tbody>
          </table>
        </div>
        {/* The full history pushed the rest of the page out of sight - the
            latest readings are what people look for; the rest on demand. */}
        {metrics.length > HISTORY_VISIBLE && (
          <details className="border-t border-line">
            <summary className="cursor-pointer px-5 py-3 text-sm text-accent hover:underline">
              Ver as outras {metrics.length - HISTORY_VISIBLE} coletas
            </summary>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <tbody className="divide-y divide-line">
                  {metrics.slice(HISTORY_VISIBLE).map((m) => (
                    <HistoryRow key={m.id} m={m} tz={tz} />
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </PanelSection>
    </main>
  );
}

const HISTORY_VISIBLE = 10;

function HistoryRow({ m, tz }: { m: Metric; tz: string | undefined }) {
  return (
    <tr>
      <td className="px-5 py-2 text-ink-muted">{formatDateTime(m.collectedAt, tz)}</td>
      <td className="px-5 py-2">
        <StatusBadge health={deriveHealth(m)} />
      </td>
      <td className="px-5 py-2 tabular-nums text-ink-muted">{formatPageCount(displayPageCount(m))}</td>
    </tr>
  );
}
