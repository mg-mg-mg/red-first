// A tiny ledger helper with a real defect: the comparator compares numbers as strings,
// so [10, 9] is sorted to [10, 9] (the same order a missing comparator would give).
export function sortedAmounts(xs) {
  return [...xs].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
}

export function totalAmount(xs) {
  return xs.reduce((sum, x) => sum + x, 0);
}
