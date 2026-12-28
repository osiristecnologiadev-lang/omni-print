// Which "leitura anterior/atual" to SHOW next to a billed page count.
//
// Billing prefers HP's "pages printed" counter (see DevicePagesService), but
// the number on the printer's own display/config page - the one the dealer
// (Multitoner) writes down and bills by - is the total engine counter. On
// printers whose "printed" counter was reset at some point (board swap etc.)
// the two differ by tens of thousands while counting the exact same pages in
// a period (checked 2026-12-28 on every invoice since November: 24 such
// printers, delta identical on all of them). Showing the "printed" counter
// there read as a "partial" count to the dealer.
//
// So: show the total counter whenever it explains the billed pages exactly
// (end - start == pages). Otherwise keep the readings `pages` was computed
// from, so Fim - Início never stops matching Quantidade.
export interface ReadingsLike {
  pages: number;
  startReading?: number | null;
  endReading?: number | null;
  enginePages?: number | null;
  engineStartReading?: number | null;
  engineEndReading?: number | null;
}

export function totalCounterReadings<T extends ReadingsLike>(d: T): { startReading: number | null; endReading: number | null; usedTotalCounter: boolean } {
  const s = d.engineStartReading;
  const e = d.engineEndReading;
  if (s != null && e != null && Number(e) - Number(s) === d.pages && d.enginePages === d.pages) {
    return { startReading: Number(s), endReading: Number(e), usedTotalCounter: true };
  }
  return { startReading: d.startReading ?? null, endReading: d.endReading ?? null, usedTotalCounter: false };
}
