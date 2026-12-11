import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Clock3, Pencil, Plus, RotateCcw, Search, Trash2 } from 'lucide-react'
import { db } from '../db/db'
import { correctSale, refundSale, type SaleCorrectionLine } from '../db/sales'
import { useSettings } from '../db/settings'
import type { PaymentMethod, Product, Sale, SaleLine } from '../db/types'
import { computeTotals } from '../lib/cart'
import { money } from '../lib/money'
import { useSession } from '../session'
import { Badge, Empty, ListPanel, Modal, PageHeader, errorText, useToast } from '../components/ui'

const DATE_RANGES = { today: 'Today', week: 'Last 7 days', month: 'Last 30 days', all: 'All time', custom: 'Custom dates' } as const
type DateRange = keyof typeof DATE_RANGES
type DraftLine = SaleCorrectionLine

function dayStart(date: string): number | undefined {
  if (!date) return undefined
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year, month - 1, day).getTime()
}

function dateEnd(date: string): number | undefined {
  const start = dayStart(date)
  return start === undefined ? undefined : start + 86_400_000
}

function startForRange(range: Exclude<DateRange, 'custom'>): number {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  if (range === 'today') return today.getTime()
  if (range === 'week') return today.getTime() - 6 * 86_400_000
  if (range === 'month') return today.getTime() - 29 * 86_400_000
  return 0
}

const STATUS_TONE = { completed: 'green', refunded: 'red', partially_refunded: 'amber', voided: 'slate' } as const
const METHODS: { value: PaymentMethod; label: string }[] = [
  { value: 'cash', label: 'Cash' },
  { value: 'mpesa', label: 'M-Pesa' },
  { value: 'paybill', label: 'Paybill' },
  { value: 'card', label: 'Card' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'account', label: 'Customer account' },
]

export default function SalesCorrectionsPage() {
  const settings = useSettings()
  const { user, shift } = useSession()
  const toast = useToast()
  const sales = useLiveQuery(() => db.sales.toArray(), [], [] as Sale[])
  const users = useLiveQuery(() => db.users.toArray(), [], [])
  const customers = useLiveQuery(() => db.customers.toArray(), [], [])
  const products = useLiveQuery(() => db.products.toArray(), [], [])
  const [range, setRange] = useState<DateRange>('today')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [staffId, setStaffId] = useState('all')
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<Sale | null>(null)
  const [refunding, setRefunding] = useState<Sale | null>(null)
  const [saving, setSaving] = useState(false)

  const staffNames = useMemo(() => Object.fromEntries(users.map((u) => [u.id ?? -1, u.name])), [users])
  const customerNames = useMemo(() => Object.fromEntries(customers.map((c) => [c.id ?? -1, c.name])), [customers])
  const searchTerm = search.trim().toLocaleLowerCase()
  const originalSales = sales.filter((sale) => !sale.refundOf)
  const rows = originalSales.filter((sale) => {
    const after = range === 'custom' ? dayStart(fromDate) : startForRange(range)
    const before = range === 'custom' ? dateEnd(toDate) : undefined
    if (after !== undefined && sale.createdAt < after) return false
    if (before !== undefined && sale.createdAt >= before) return false
    if (range === 'custom' && !fromDate && toDate && sale.createdAt >= before!) return false
    if (staffId !== 'all' && sale.userId !== Number(staffId)) return false
    if (!searchTerm) return true
    return (
      sale.receiptNo.toLocaleLowerCase().includes(searchTerm) ||
      (customerNames[sale.customerId ?? -1] ?? '').toLocaleLowerCase().includes(searchTerm) ||
      (staffNames[sale.userId] ?? '').toLocaleLowerCase().includes(searchTerm) ||
      sale.lines.some((line) => `${line.name} ${line.sku ?? ''} ${line.serial ?? ''}`.toLocaleLowerCase().includes(searchTerm))
    )
  }).sort((a, b) => b.createdAt - a.createdAt)
  const netTotal = rows.reduce((sum, sale) => sum + sale.total, 0)

  const saveCorrection = async (sale: Sale, lines: DraftLine[], discount: number, restockReductions: boolean, method: PaymentMethod, reason: string) => {
    if (!user?.id || saving) return
    setSaving(true)
    try {
      const updated = await correctSale(sale.id!, { lines, discount, restockReductions, settlementMethod: method, userId: user.id, reason })
      setEditing(null)
      toast(`Sale ${updated.receiptNo} corrected`)
    } catch (error) {
      toast(errorText(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const completeRefund = async (sale: Sale, method: PaymentMethod, restock: boolean, reason: string) => {
    if (!user?.id || saving) return
    setSaving(true)
    try {
      const qtyByLine = Object.fromEntries(sale.lines.map((line, i) => [i, Math.max(0, line.qty - (line.refundedQty ?? 0))]))
      const refund = await refundSale(sale.id!, { qtyByLine, restock, method, userId: user.id, shiftId: shift?.id, reason })
      setRefunding(null)
      toast(`Full refund ${refund.receiptNo} created · ${money(-refund.total, settings.currency)}`)
    } catch (error) {
      toast(errorText(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mx-auto max-w-[1600px] space-y-4 p-4 lg:p-6">
      <PageHeader
        title="Sales corrections"
        subtitle="Find a receipt by cashier, date or item. Corrections update stock and settlement records and keep an audit history."
      />

      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3" aria-label="Sales totals">
        <Metric label="Receipts shown" value={rows.length.toLocaleString('en-KE')} detail={range === 'custom' ? 'Selected dates' : DATE_RANGES[range]} />
        <Metric label="Net sales shown" value={money(netTotal, settings.currency)} detail="After recorded receipt corrections" />
        <Metric label="Staff represented" value={new Set(rows.map((sale) => sale.userId)).size.toLocaleString('en-KE')} detail={staffId === 'all' ? 'All cashiers' : staffNames[Number(staffId)] ?? 'Selected cashier'} />
      </section>

      <ListPanel
        title="Receipt register"
        toolbar={
          <>
            <label className="relative min-w-[210px] flex-1 sm:max-w-xs">
              <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input className="input border-0 bg-white pl-9 text-sm shadow-none" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Receipt, cashier, customer, item…" />
            </label>
            <select className="input w-auto min-w-[155px] border-0 bg-white text-sm shadow-none" value={staffId} onChange={(e) => setStaffId(e.target.value)} aria-label="Filter sales by cashier">
              <option value="all">All staff</option>
              {users.filter((u) => originalSales.some((sale) => sale.userId === u.id)).sort((a, b) => a.name.localeCompare(b.name)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
            <select className="input w-auto min-w-[140px] border-0 bg-white text-sm shadow-none" value={range} onChange={(e) => setRange(e.target.value as DateRange)} aria-label="Filter sales by date">
              {Object.entries(DATE_RANGES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            {range === 'custom' && (
              <div className="flex gap-2">
                <input className="input w-auto min-w-[135px] border-0 bg-white text-sm shadow-none" type="date" aria-label="Start date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
                <input className="input w-auto min-w-[135px] border-0 bg-white text-sm shadow-none" type="date" aria-label="End date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
              </div>
            )}
          </>
        }
        footer={<><span>Showing <strong>{rows.length}</strong> of {originalSales.length} sales</span><span className="text-xs text-slate-500">Refund receipts stay linked to their original sale</span></>}
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px]">
            <thead className="table-head">
              <tr><th>Receipt</th><th>Date & time</th><th>Cashier</th><th>Customer</th><th>Items</th><th>Status</th><th className="text-right">Total</th><th className="text-right">Actions</th></tr>
            </thead>
            <tbody>
              {rows.map((sale) => {
                const canEdit = sale.status !== 'refunded' && sale.status !== 'voided'
                return <tr key={sale.id} className="table-row">
                  <td className="font-mono font-semibold">{sale.receiptNo}{(sale.corrections?.length ?? 0) > 0 && <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-sans font-bold text-amber-800">EDITED</span>}</td>
                  <td>{new Date(sale.createdAt).toLocaleString('en-KE', { dateStyle: 'short', timeStyle: 'short' })}</td>
                  <td className="font-medium">{staffNames[sale.userId] ?? 'Unknown staff'}</td>
                  <td>{customerNames[sale.customerId ?? -1] ?? <span className="text-slate-400">Walk-in</span>}</td>
                  <td className="max-w-[260px] truncate">{sale.lines.map((line) => `${line.qty} × ${line.name}`).join(', ')}</td>
                  <td><Badge tone={STATUS_TONE[sale.status]}>{sale.status.replace('_', ' ')}</Badge></td>
                  <td className={`text-right font-semibold tabular-nums ${sale.total < 0 ? 'text-red-600' : ''}`}>{money(sale.total, settings.currency)}</td>
                  <td className="text-right">
                    <div className="inline-flex gap-1.5">
                      <button className="btn-ghost h-8 px-2.5 text-xs" disabled={!canEdit} onClick={() => setEditing(sale)} title={canEdit ? 'Edit receipt items and settlement' : 'This sale cannot be edited'}><Pencil size={14} /> Edit</button>
                      <button className="btn-ghost h-8 px-2.5 text-xs text-red-700 hover:bg-red-50" disabled={!canEdit || sale.lines.every((line) => line.qty <= (line.refundedQty ?? 0))} onClick={() => setRefunding(sale)} title="Create a full refund receipt"><Trash2 size={14} /> Void</button>
                    </div>
                  </td>
                </tr>
              })}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && <Empty>No sales match these filters.</Empty>}
      </ListPanel>

      {editing && <SaleEditor
        key={editing.id}
        sale={editing}
        products={products.filter((p) => p.active && p.archivedAt === undefined)}
        userName={user?.name ?? 'Admin'}
        saving={saving}
        onClose={() => setEditing(null)}
        onSave={(lines, discount, restock, method, reason) => void saveCorrection(editing, lines, discount, restock, method, reason)}
      />}
      {refunding && <FullRefundModal sale={refunding} currency={settings.currency} vatRate={settings.vatRate} pricesIncludeVat={settings.pricesIncludeVat} saving={saving} onClose={() => setRefunding(null)} onSubmit={(method, restock, reason) => void completeRefund(refunding, method, restock, reason)} />}
    </div>
  )
}

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return <div className="rounded-xl border border-mc-line bg-white px-4 py-3 shadow-sm"><div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-mc-muted">{label}</div><div className="mt-1 text-xl font-bold tabular-nums text-mc-ink">{value}</div><div className="mt-0.5 truncate text-xs text-mc-muted">{detail}</div></div>
}

function SaleEditor({ sale, products, userName, saving, onClose, onSave }: {
  sale: Sale
  products: Product[]
  userName: string
  saving: boolean
  onClose: () => void
  onSave: (lines: DraftLine[], discount: number, restock: boolean, method: PaymentMethod, reason: string) => void
}) {
  const settings = useSettings()
  const [lines, setLines] = useState<DraftLine[]>(() => sale.lines.map((line, sourceIndex) => ({ sourceIndex, line: { ...line } })))
  const [discount, setDiscount] = useState(sale.discount)
  const [restock, setRestock] = useState(true)
  const [method, setMethod] = useState<PaymentMethod>(() => sale.payments.find((p) => p.amount > 0)?.method ?? 'cash')
  const [reason, setReason] = useState('')
  const [productId, setProductId] = useState('')
  const totals = computeTotals(lines.map((entry) => entry.line), discount, settings.vatRate, settings.pricesIncludeVat)
  const amountDelta = totals.total - sale.total
  const availableProducts = products
  const settledInAccount = sale.payments.some((payment) => payment.method === 'account' && payment.amount > 0)

  const patchLine = (index: number, update: Partial<SaleLine>) => setLines((current) => current.map((entry, i) => {
    if (i !== index) return entry
    const next = { ...entry.line, ...update }
    if (update.qty !== undefined) {
      next.discount = entry.line.qty > 0 ? Math.min(next.discount, Math.round(entry.line.discount * Math.max(0, next.qty) / entry.line.qty)) : 0
    }
    if (update.unitPrice !== undefined) next.discount = Math.min(next.discount, Math.max(0, next.qty * next.unitPrice))
    return { ...entry, line: next }
  }))
  const addProduct = () => {
    const product = products.find((p) => String(p.id) === productId)
    if (!product) return
    setLines((current) => [...current, { line: { productId: product.id, name: product.name, sku: product.sku, qty: 1, unitPrice: product.price, unitCost: product.cost, discount: 0, taxable: product.taxable } }])
    setProductId('')
  }
  const submit = () => {
    if (!reason.trim()) return
    onSave(lines.filter((entry) => entry.line.qty > 0), discount, restock, method, reason)
  }

  return <Modal
    title={`Edit sale ${sale.receiptNo}`}
    onClose={onClose}
    wide
    footer={<><button className="btn-ghost" onClick={onClose} disabled={saving}>Cancel</button><button className="btn-primary" onClick={submit} disabled={saving || !reason.trim() || lines.every((entry) => entry.line.qty <= 0)}>{saving ? 'Saving…' : 'Save correction'}</button></>}
  >
    <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
      <div className="flex items-center gap-2 font-semibold"><AlertTriangle size={15} /> Receipt changes are permanent and recorded in the audit log.</div>
      <div className="mt-1 text-amber-900/80">Stock changes follow quantity differences. Any price difference is recorded as a payment or customer-account adjustment.</div>
    </div>

    {(sale.corrections?.length ?? 0) > 0 && <details className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 font-semibold text-slate-700"><Clock3 size={14} /> Correction history ({sale.corrections!.length})</summary>
      <div className="mt-2 space-y-2">
        {[...sale.corrections!].reverse().map((correction, i) => <div key={`${correction.at}-${i}`} className="border-t border-slate-200 pt-2">
          <div className="flex flex-wrap justify-between gap-2"><b>{correction.userName ?? userName} · {new Date(correction.at).toLocaleString('en-KE')}</b><span>{money(correction.previousTotal, settings.currency)} → {money(correction.correctedTotal, settings.currency)} {correction.amountDelta ? `(${correction.amountDelta > 0 ? '+' : ''}${money(correction.amountDelta, settings.currency)})` : ''}</span></div>
          <div className="mt-0.5 text-slate-600">{correction.reason}</div>
        </div>)}
      </div>
    </details>}

    <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
      <div><div className="text-sm font-semibold text-slate-800">Receipt items</div><div className="text-xs text-slate-500">Set quantity to zero or remove a line to delete it from this receipt.</div></div>
      <div className="flex gap-2">
        <select className="input h-9 min-w-[210px] text-sm" value={productId} onChange={(e) => setProductId(e.target.value)} aria-label="Add a stocked product">
          <option value="">Add product from inventory…</option>
          {availableProducts.map((product) => <option key={product.id} value={product.id}>{product.name} · {money(product.price, settings.currency)}{product.trackStock ? ` · stock ${product.stock}` : ''}</option>)}
        </select>
        <button type="button" className="btn-ghost h-9 px-3" onClick={addProduct} disabled={!productId}><Plus size={15} /> Add</button>
      </div>
    </div>
    <div className="max-h-[44vh] overflow-auto rounded-lg border border-slate-200">
      <table className="w-full min-w-[720px]">
        <thead className="table-head sticky top-0"><tr><th>Item name</th><th className="w-24">Quantity</th><th className="w-32">Unit price</th><th className="w-32">Line discount</th><th className="text-right">Line total</th><th className="w-12"></th></tr></thead>
        <tbody>
          {lines.map(({ line }, index) => <tr key={`${lines[index].sourceIndex ?? 'new'}-${index}`} className="table-row">
            <td><div className="flex items-center gap-2"><input className="input min-w-[180px]" value={line.name} onChange={(e) => patchLine(index, { name: e.target.value })} aria-label="Item name" />{line.refundedQty ? <span className="shrink-0 text-[10px] text-amber-700">{line.refundedQty} returned</span> : null}</div></td>
            <td><input className="input w-20" type="number" min={line.refundedQty ?? 0} step="any" value={line.qty} onChange={(e) => patchLine(index, { qty: Number(e.target.value) })} aria-label={`Quantity for ${line.name}`} /></td>
            <td><MoneyInput value={line.unitPrice} currency={settings.currency} onChange={(value) => patchLine(index, { unitPrice: value })} /></td>
            <td><MoneyInput value={line.discount} currency={settings.currency} onChange={(value) => patchLine(index, { discount: value })} /></td>
            <td className="text-right font-semibold tabular-nums">{money(Math.max(0, line.qty * line.unitPrice - line.discount), settings.currency)}</td>
            <td><button type="button" title="Remove item" disabled={(line.refundedQty ?? 0) > 0} onClick={() => setLines((current) => current.filter((_, i) => i !== index))} className="rounded p-1.5 text-slate-500 hover:bg-red-50 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-30"><Trash2 size={15} /></button></td>
          </tr>)}
        </tbody>
      </table>
    </div>

    <div className="mt-4 grid gap-4 md:grid-cols-2">
      <div className="space-y-3">
        <label className="block"><span className="label">Receipt discount ({settings.currency})</span><MoneyInput value={discount} currency={settings.currency} onChange={setDiscount} /></label>
        <label className="block"><span className="label">Reason for correction</span><textarea className="input min-h-20 resize-y" placeholder="Wrong item, incorrect quantity, exchange…" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <label className="flex items-start gap-2 text-xs text-slate-700"><input className="mt-0.5" type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} /><span><b>Return reduced quantities to stock</b><span className="block text-slate-500">Turn this off for damaged, missing or non-returned items.</span></span></label>
      </div>
      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
        <div className="flex justify-between py-1 text-sm"><span>Previous total</span><b>{money(sale.total, settings.currency)}</b></div>
        <div className="flex justify-between py-1 text-sm"><span>Corrected total</span><b>{money(totals.total, settings.currency)}</b></div>
        <div className={`flex items-center justify-between border-t border-slate-200 pt-2 text-sm font-bold ${amountDelta < 0 ? 'text-red-700' : amountDelta > 0 ? 'text-emerald-800' : 'text-slate-700'}`}>
          <span className="flex items-center gap-1">{amountDelta < 0 ? <ArrowDownRight size={16} /> : amountDelta > 0 ? <ArrowUpRight size={16} /> : null}{amountDelta < 0 ? 'Refund due' : amountDelta > 0 ? 'Additional payment' : 'No payment change'}</span>
          <span>{money(Math.abs(amountDelta), settings.currency)}</span>
        </div>
        {amountDelta !== 0 && <label className="mt-3 block"><span className="label">{amountDelta < 0 ? 'Refund / credit adjustment' : 'Collect difference via'}</span><select className="input" value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
          {METHODS.filter((option) => option.value !== 'account' || Boolean(sale.customerId)).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select><span className="mt-1 block text-[11px] text-slate-500">{method === 'account' ? `Customer balance ${amountDelta > 0 ? 'increases' : 'decreases'} by ${money(Math.abs(amountDelta), settings.currency)}.` : 'Records the tender adjustment on this receipt.'}</span></label>}
        {settledInAccount && <div className="mt-3 rounded bg-white px-2.5 py-2 text-[11px] text-slate-600">Existing account payments stay on the customer ledger. Choose “Customer account” above if this price difference also belongs on the account.</div>}
      </div>
    </div>
  </Modal>
}

function MoneyInput({ value, currency, onChange }: { value: number; currency: string; onChange: (cents: number) => void }) {
  return <div className="relative"><span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">{currency}</span><input className="input w-full pl-12 text-right tabular-nums" type="number" min="0" step="0.01" value={(value / 100).toFixed(2)} onChange={(e) => onChange(Math.max(0, Math.round(Number(e.target.value) * 100)))} /></div>
}

function FullRefundModal({ sale, currency, vatRate, pricesIncludeVat, saving, onClose, onSubmit }: {
  sale: Sale
  currency: string
  vatRate: number
  pricesIncludeVat: boolean
  saving: boolean
  onClose: () => void
  onSubmit: (method: PaymentMethod, restock: boolean, reason: string) => void
}) {
  const [method, setMethod] = useState<PaymentMethod>(() => sale.payments.find((p) => p.amount > 0)?.method ?? 'cash')
  const [restock, setRestock] = useState(true)
  const [reason, setReason] = useState('')
  const refundLines = sale.lines.flatMap((line) => {
    const qty = Math.max(0, line.qty - (line.refundedQty ?? 0))
    if (qty <= 0) return []
    return [{ ...line, qty, discount: Math.round((line.discount * qty) / line.qty), refundedQty: undefined }]
  })
  const refundGross = refundLines.reduce((sum, line) => sum + line.qty * line.unitPrice - line.discount, 0)
  const cartDiscount = sale.subtotal ? Math.round((sale.discount * refundGross) / sale.subtotal) : 0
  const refundTotal = computeTotals(refundLines, cartDiscount, vatRate, pricesIncludeVat).total
  return <Modal title={`Full refund · ${sale.receiptNo}`} onClose={onClose} footer={<><button className="btn-ghost" onClick={onClose} disabled={saving}>Cancel</button><button className="btn-danger" onClick={() => onSubmit(method, restock, reason)} disabled={saving || !reason.trim()}><RotateCcw size={15} /> {saving ? 'Processing…' : 'Create refund receipt'}</button></>}>
    <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-900"><b>This marks the original receipt as refunded and creates a linked negative refund receipt.</b><div className="mt-1 text-xs text-red-800">Both records remain available for audit. Refund amount estimate: {money(refundTotal, currency)}.</div></div>
    <label className="block"><span className="label">Refund through</span><select className="input" value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>{METHODS.filter((option) => option.value !== 'account' || Boolean(sale.customerId)).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
    <label className="mt-3 flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} /> Return refunded items to stock</label>
    <label className="mt-3 block"><span className="label">Reason</span><textarea className="input min-h-20 resize-y" placeholder="Duplicate sale, returned goods, wrong receipt…" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
  </Modal>
}
