// A tiny ledger helper with a real defect: Array.prototype.sort without a comparator
// orders numbers as strings, so [10, 9] stays [10, 9] (SonarQube JS rule S2871).
export function sortedAmounts(xs) {
  return [...xs].sort();
}

export function totalAmount(xs) {
  return xs.reduce((sum, x) => sum + x, 0);
}
