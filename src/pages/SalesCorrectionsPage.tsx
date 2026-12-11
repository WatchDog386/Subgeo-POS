import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Clock3, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { db } from '../db/db'
import { correctSale, refundSale, type SaleCorrectionLine } from '../db/sales'
import { useSettings } from '../db/settings'
import type { PaymentMethod, Product, Sale, SaleLine } from '../db/types'
import { computeTotals } from '../lib/cart'
import { money } from '../lib/money'
import { useSession } from '../session'
import { errorText, useToast } from '../components/ui'
import { Btn, Check, Dialog, Grid, Input, Rows, SearchBar, Select, type Col } from '../medapp/ui'

const DATE_RANGES = { today: 'Today', week: 'Last 7 days', month: 'Last 30 days', all: 'All time', custom: 'Custom dates' } as const
type DateRange = keyof typeof DATE_RANGES
type DraftLine = SaleCorrectionLine
const SALE_COLS: Col[] = [
  { key: 'receipt', label: 'Receipt', width: 115 },
  { key: 'date', label: 'Date / Time', width: 145 },
  { key: 'cashier', label: 'Cashier', width: 120 },
  { key: 'customer', label: 'Customer', width: 145 },
  { key: 'items', label: 'Items', width: 365 },
  { key: 'status', label: 'Status', width: 115 },
  { key: 'total', label: 'Total', width: 115, align: 'right' },
]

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
  const [selectedId, setSelectedId] = useState<string | number>()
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
  const selected = rows.find((sale) => (sale.id ?? sale.receiptNo) === selectedId)
  const staffOptions = [
    { value: 'all', label: 'All staff' },
    ...users.filter((u) => originalSales.some((sale) => sale.userId === u.id)).sort((a, b) => a.name.localeCompare(b.name)).map((u) => ({ value: String(u.id), label: u.name })),
  ]
  const dateOptions = Object.entries(DATE_RANGES).map(([value, label]) => ({ value, label }))
  const gridRows = rows.map((sale) => ({
    id: sale.id ?? sale.receiptNo,
    cells: {
      receipt: <span>{sale.receiptNo}{(sale.corrections?.length ?? 0) > 0 && <b style={{ color: '#936b00', marginLeft: 5 }}>[EDITED]</b>}</span>,
      date: new Date(sale.createdAt).toLocaleString('en-KE', { dateStyle: 'short', timeStyle: 'short' }),
      cashier: staffNames[sale.userId] ?? 'Unknown staff',
      customer: customerNames[sale.customerId ?? -1] ?? 'Walk-in',
      items: sale.lines.map((line) => `${line.qty} × ${line.name}`).join(', '),
      status: <span style={{ color: sale.status === 'refunded' ? '#b22222' : sale.status === 'partially_refunded' ? '#9a7200' : '#222', fontWeight: 600 }}>{sale.status.replaceAll('_', ' ').toUpperCase()}</span>,
      total: money(sale.total, settings.currency),
    },
  }))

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
    <div className="ma-panel-inner" style={{ paddingTop: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 18, height: 30, marginLeft: 10 }}>
        <span className="ma-title">Sales Corrections</span>
        <span className="ma-label">{rows.length} receipts · net {money(netTotal, settings.currency)}</span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 8, flexWrap: 'wrap' }}>
        <SearchBar value={search} onChange={setSearch} width={285} />
        <Select value={staffId} onChange={setStaffId} options={staffOptions} width={155} />
        <Select value={range} onChange={(value) => setRange(value as DateRange)} options={dateOptions} width={132} />
        {range === 'custom' && <>
          <span className="ma-label">From</span>
          <input className="ma-input" type="date" aria-label="Start date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} style={{ width: 140 }} />
          <span className="ma-label">To</span>
          <input className="ma-input" type="date" aria-label="End date" value={toDate} onChange={(e) => setToDate(e.target.value)} style={{ width: 140 }} />
        </>}
        <span style={{ borderLeft: '1px solid #c3c3c3', height: 20 }} />
        <Btn onClick={() => selected && setEditing(selected)} disabled={!selected || selected.status === 'refunded' || selected.status === 'voided'} title="Select a receipt to edit its items and settlement">
          <Pencil size={13} /> Edit sale
        </Btn>
        <Btn onClick={() => selected && setRefunding(selected)} disabled={!selected || selected.status === 'refunded' || selected.status === 'voided' || selected.lines.every((line) => line.qty <= (line.refundedQty ?? 0))} title="Create a linked full refund receipt">
          <Trash2 size={13} /> Void / refund
        </Btn>
        <span style={{ marginLeft: 'auto' }}><Rows n={rows.length} /></span>
      </div>

      <div style={{ marginTop: 5 }}>
        <Grid
          cols={SALE_COLS}
          rows={gridRows}
          height={550}
          selected={selectedId}
          onSelect={setSelectedId}
          onOpen={(id) => {
            const sale = rows.find((item) => (item.id ?? item.receiptNo) === id)
            if (sale) setEditing(sale)
          }}
        />
        {rows.length === 0 && <div className="ma-label" style={{ padding: '20px 8px', textAlign: 'center' }}>No sales match these filters.</div>}
      </div>
      <div className="ma-label" style={{ display: 'flex', justifyContent: 'space-between', marginTop: 7 }}>
        <span>Showing {rows.length} of {originalSales.length} receipts · double-click a row to edit</span>
        <span>Refund receipts remain linked to the original</span>
      </div>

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

  return <Dialog
    title={`Edit Sale — ${sale.receiptNo}`}
    onClose={onClose}
    width={980}
    sizable="sales-correction-editor"
    footer={<><Btn onClick={submit} disabled={saving || !reason.trim() || lines.every((entry) => entry.line.qty <= 0)}>{saving ? 'Saving…' : 'Save correction'}</Btn><Btn onClick={onClose} disabled={saving}>Cancel</Btn></>}
  >
    <div className="ma-box" style={{ padding: 7, marginBottom: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 'bold', fontSize: 11 }}><AlertTriangle size={14} color="#a22" /> Changes are saved in the audit history. Quantity changes adjust stock; price differences are recorded against a tender or customer account.</div>
    </div>

    {(sale.corrections?.length ?? 0) > 0 && <details className="ma-box" style={{ padding: 7, marginBottom: 8 }}>
      <summary style={{ cursor: 'pointer', fontSize: 11, fontWeight: 'bold' }}><Clock3 size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />Correction history ({sale.corrections!.length})</summary>
      <div style={{ maxHeight: 110, overflow: 'auto', marginTop: 6 }}>
        {[...sale.corrections!].reverse().map((correction, i) => <div key={`${correction.at}-${i}`} style={{ borderTop: '1px solid #c8c8c8', padding: '5px 2px', fontSize: 11 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}><b>{correction.userName ?? userName} · {new Date(correction.at).toLocaleString('en-KE')}</b><span>{money(correction.previousTotal, settings.currency)} → {money(correction.correctedTotal, settings.currency)}</span></div>
          <div style={{ color: '#555' }}>{correction.reason}</div>
        </div>)}
      </div>
    </details>}

    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
      <span className="ma-bold-label">Receipt items</span>
      <Select value={productId} onChange={setProductId} width={360} options={[
        { value: '', label: 'Add product from inventory…' },
        ...availableProducts.map((product) => ({ value: String(product.id), label: `${product.name} · ${money(product.price, settings.currency)}${product.trackStock ? ` · stock ${product.stock}` : ''}` })),
      ]} />
      <Btn onClick={addProduct} disabled={!productId}><Plus size={13} /> Add product</Btn>
      <span className="ma-label">Set quantity to zero or remove a line to remove it from this receipt.</span>
    </div>

    <div className="ma-grid" style={{ height: 245, marginBottom: 8 }}>
      <table style={{ width: '100%', minWidth: 720 }}>
        <colgroup><col style={{ width: 250 }} /><col style={{ width: 75 }} /><col style={{ width: 120 }} /><col style={{ width: 120 }} /><col style={{ width: 145 }} /><col style={{ width: 70 }} /></colgroup>
        <thead><tr><th>Item</th><th>Qty</th><th>Unit price</th><th>Line discount</th><th className="r">Line total</th><th>Action</th></tr></thead>
        <tbody>{lines.map(({ line }, index) => <tr key={`${lines[index].sourceIndex ?? 'new'}-${index}`}>
          <td><Input value={line.name} onChange={(value) => patchLine(index, { name: value })} width="98%" /></td>
          <td><Input value={String(line.qty)} onChange={(value) => patchLine(index, { qty: Number(value) })} type="number" width={62} style={{ textAlign: 'right' }} /></td>
          <td><MoneyInput value={line.unitPrice} currency={settings.currency} onChange={(value) => patchLine(index, { unitPrice: value })} /></td>
          <td><MoneyInput value={line.discount} currency={settings.currency} onChange={(value) => patchLine(index, { discount: value })} /></td>
          <td className="r">{money(Math.max(0, line.qty * line.unitPrice - line.discount), settings.currency)}</td>
          <td><Btn disabled={(line.refundedQty ?? 0) > 0} onClick={() => setLines((current) => current.filter((_, i) => i !== index))}>Remove</Btn></td>
        </tr>)}</tbody>
      </table>
    </div>

    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
      <div className="ma-box" style={{ padding: 8 }}>
        <div className="ma-bold-label" style={{ marginBottom: 6 }}>Correction details</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <span className="ma-label">Receipt discount</span>
          <MoneyInput value={discount} currency={settings.currency} onChange={setDiscount} />
        </div>
        <div className="ma-label" style={{ marginBottom: 3 }}>Reason for correction</div>
        <textarea className="ma-input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Wrong item, incorrect quantity, exchange…" style={{ width: '100%', height: 42, padding: 4, resize: 'vertical' }} />
        <div style={{ marginTop: 7 }}><Check checked={restock} onChange={setRestock}>Return reduced quantities to stock</Check></div>
        <div className="ma-label" style={{ marginTop: 3, marginLeft: 20 }}>Turn off for damaged, missing or non-returned items.</div>
      </div>
      <div className="ma-box" style={{ padding: 8 }}>
        <div className="ma-bold-label" style={{ marginBottom: 6 }}>Settlement</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, padding: '2px 0' }}><span>Previous total</span><b>{money(sale.total, settings.currency)}</b></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, padding: '2px 0' }}><span>Corrected total</span><b>{money(totals.total, settings.currency)}</b></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, borderTop: '1px solid #c8c8c8', paddingTop: 5, marginTop: 4, fontSize: 12, fontWeight: 'bold', color: amountDelta < 0 ? '#a22' : amountDelta > 0 ? '#286b34' : '#222' }}>
          <span>{amountDelta < 0 ? <><ArrowDownRight size={13} /> Refund due</> : amountDelta > 0 ? <><ArrowUpRight size={13} /> Additional payment</> : 'No payment change'}</span>
          <span>{money(Math.abs(amountDelta), settings.currency)}</span>
        </div>
        {amountDelta !== 0 && <div style={{ marginTop: 7 }}>
          <div className="ma-label">{amountDelta < 0 ? 'Refund / credit adjustment' : 'Collect difference via'}</div>
          <Select value={method} onChange={(value) => setMethod(value as PaymentMethod)} width={190} options={METHODS.filter((option) => option.value !== 'account' || Boolean(sale.customerId))} />
          <span className="ma-label" style={{ display: 'block', marginTop: 4 }}>{method === 'account' ? `Customer balance ${amountDelta > 0 ? 'increases' : 'decreases'} by ${money(Math.abs(amountDelta), settings.currency)}.` : 'Records the tender adjustment on this receipt.'}</span>
        </div>}
        {settledInAccount && <div className="ma-label" style={{ marginTop: 7, whiteSpace: 'normal' }}>Existing account payments stay on the customer ledger. Select Customer account if this difference also belongs there.</div>}
      </div>
    </div>
  </Dialog>
}

function MoneyInput({ value, currency, onChange }: { value: number; currency: string; onChange: (cents: number) => void }) {
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><span style={{ fontSize: 10, color: '#555' }}>{currency}</span><Input value={(value / 100).toFixed(2)} onChange={(next) => onChange(Math.max(0, Math.round(Number(next) * 100)))} type="number" width={78} style={{ textAlign: 'right' }} /></span>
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
  return <Dialog title={`Full Refund — ${sale.receiptNo}`} onClose={onClose} width={480} footer={<><Btn onClick={() => onSubmit(method, restock, reason)} disabled={saving || !reason.trim()}><RotateCcw size={13} /> {saving ? 'Processing…' : 'Create refund receipt'}</Btn><Btn onClick={onClose} disabled={saving}>Cancel</Btn></>}>
    <div className="ma-box" style={{ padding: 8, marginBottom: 10, fontSize: 11 }}><b>This marks the original receipt as refunded and creates a linked negative refund receipt.</b><div style={{ marginTop: 4 }}>Both records remain available for audit. Refund amount estimate: <b>{money(refundTotal, currency)}</b>.</div></div>
    <div className="ma-label" style={{ marginBottom: 4 }}>Refund through</div>
    <Select value={method} onChange={(value) => setMethod(value as PaymentMethod)} width={200} options={METHODS.filter((option) => option.value !== 'account' || Boolean(sale.customerId))} />
    <div style={{ marginTop: 10 }}><Check checked={restock} onChange={setRestock}>Return refunded items to stock</Check></div>
    <div className="ma-label" style={{ marginTop: 10, marginBottom: 3 }}>Reason</div>
    <textarea className="ma-input" placeholder="Duplicate sale, returned goods, wrong receipt…" value={reason} onChange={(e) => setReason(e.target.value)} style={{ width: '100%', height: 52, padding: 4, resize: 'vertical' }} />
  </Dialog>
}
