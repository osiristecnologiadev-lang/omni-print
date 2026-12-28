import { totalCounterReadings } from './total-counter-readings';

// Real case (Cartório, invoice #22): "printed" counter 20.273 -> 21.799, total
// counter on the printer's display 54.373 -> 55.899, same 1.526 pages.
describe('totalCounterReadings', () => {
  it('shows the total counter when it explains the billed pages', () => {
    expect(
      totalCounterReadings({ pages: 1526, startReading: 20273, endReading: 21799, enginePages: 1526, engineStartReading: 54373, engineEndReading: 55899 }),
    ).toEqual({ startReading: 54373, endReading: 55899, usedTotalCounter: true });
  });

  it('keeps the billed readings when the total counter counted a different amount', () => {
    expect(
      totalCounterReadings({ pages: 5, startReading: 6119, endReading: 6124, enginePages: 57, engineStartReading: 75170, engineEndReading: 75227 }),
    ).toEqual({ startReading: 6119, endReading: 6124, usedTotalCounter: false });
  });

  it('keeps the billed readings when there is no total counter (old invoices, no reading)', () => {
    expect(totalCounterReadings({ pages: 0, startReading: null, endReading: null })).toEqual({
      startReading: null,
      endReading: null,
      usedTotalCounter: false,
    });
  });

  it('keeps the billed readings when only the delta matches but the window does not (manual baseline)', () => {
    expect(
      totalCounterReadings({ pages: 61, startReading: 6064, endReading: 6125, enginePages: 12, engineStartReading: 75215, engineEndReading: 75227 }),
    ).toMatchObject({ startReading: 6064, usedTotalCounter: false });
  });
});
