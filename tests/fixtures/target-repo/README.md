# fixture-ledger

A disposable target repository for Red-First's offline tests. It holds one real defect:
`sortedAmounts` sorts numbers without a comparator, so `sortedAmounts([10, 9])[0]` is `10` instead of `9`.
