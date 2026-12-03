// A cashier shift (POST /api/tenant/cashout response, GET /api/tenant/cashier-shifts row) uses
// cash_sales / expected_cash / actual_cash..., while the X-report printer reads the daily_reports
// field names (total_sales / closing_balance / actual_balance...). Printing a shift as-is left every
// line but the opening balance at $0.00, so map it to the report shape first.
export interface ShiftLike {
  date?: string;
  user_name?: string | null;
  opening_balance?: number | null;
  cash_sales?: number | null;
  cash_refunds?: number | null;
  cash_purchases?: number | null;
  cash_in?: number | null;
  cash_out?: number | null;
  expected_cash?: number | null;
  actual_cash?: number | null;
  difference?: number | null;
  notes?: string | null;
}

const num = (v: unknown) => Number(v) || 0;

export function shiftToReport(shift: ShiftLike) {
  const expected = num(shift.expected_cash);
  const actual = num(shift.actual_cash);
  return {
    date: shift.date,
    /** Printed as "Cashier: <name>" on the CASH OUT receipt (settlement reports leave it unset). */
    cashier: shift.user_name || null,
    opening_balance: num(shift.opening_balance),
    total_sales: num(shift.cash_sales),
    total_refunds: num(shift.cash_refunds),
    total_purchases: num(shift.cash_purchases),
    total_cash_in: num(shift.cash_in),
    total_cash_out: num(shift.cash_out),
    closing_balance: expected,
    actual_balance: actual,
    difference: shift.difference != null ? num(shift.difference) : actual - expected,
    notes: shift.notes || '',
  };
}
