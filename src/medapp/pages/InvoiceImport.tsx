// Pur/GRN (Direct Invoice) → "Upload Supplier Invoice (PDF)".
// Reads full item details from supplier invoices, or names and quantities from
// order documents; matches lines to existing medicines, then lets the buyer
// review costs before receiving stock and filing the PDF on an MRN document.
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/db'
import { api, useSyncState } from '../../db/sync'
import { logActivity } from '../../db/logs'
import type { DocLine, DocRecord, Product, Supplier } from '../../db/types'
import { toCents } from '../../lib/money'
import { invoiceDate, type ParsedInvoice } from '../../lib/invoiceParse'
import * as XLSX from 'xlsx'
import { useSession } from '../../session'
import { useToast } from '../../components/ui'
import { amt, dmy, getKv, nextDocNo, setKv } from '../data'
import { Btn, Check, Dialog, Input } from '../ui'

export type ImportLine = {
  key: number
  include: boolean
  code: string
  name: string
  qty: string
  cost: string
  /** Matched medicine; undefined = create a new one. */
  productId?: number
  /** Cross-chemist catalogue matches offered for this invoice line. */
  catalogMatches?: BranchMedicineMatch[]
  /** Selected catalogue identity when this chemist does not have the medicine yet. */
  catalogMatch?: BranchMedicineMatch
  /** Buyer explicitly chose to create a separate item. */
  forceNew?: boolean
  /** Cross-chemist lookup succeeded (or returned no candidates). */
  catalogSearched?: boolean
  /** Selling price of one unit (KES); blank = keep the current one / from the markup. */
  price: string
  /** Whole-sale price per unit (KES); blank = keep the current branch price. */
  whole: string
  /** Best Price (KES): the lowest it may be sold for; blank = keep / none. */
  best: string
  priceTouched?: boolean
  wholeTouched?: boolean
  bestTouched?: boolean
  vat: boolean
  /** Pieces in one pack on the invoice, and how many pieces are sold at a time. */
  perPack: string
  sellBy: number
  /** Where Pcs/Pack came from: the description, this medicine's last invoice, typed, or not found. */
  from: 'invoice' | 'medicine' | 'branch' | 'typed' | 'none'
  /**
   * A medicine stocked before pack sizes were recorded (counted per pack):
   * turn its old stock into units and its prices into per-unit prices first.
   */
  convert: boolean
}

/** A saved medicine from another chemist, returned by the admin catalogue matcher. */
type BranchMedicineMatch = {
  id: number
  branchId: number
  branchNumber: number
  branchName: string
  branchCode: string
  isHq: boolean
  sku: string
  barcode?: string
  name: string
  categoryId?: number
  brand?: string
  partNumber?: string
  fitment: string[]
  reorderLevel: number
  maxStock?: number
  taxable: boolean
  serialized: boolean
  trackStock: boolean
  price: number
  minPrice?: number
  updatedAt: number
  packSize?: number
  sellBy?: number
  wholeCents?: number
  uom: string
  score: number
  auto: boolean
  matchReason: string
}

type BranchMedicineMatchResponse = { results: { key: number; candidates: BranchMedicineMatch[] }[] }

/** One line from a chemist's exported stock report (XLS/XLSX). */
export type StockReportLine = {
  key: number
  include: boolean
  /** Item code on the report (may be blank). */
  code: string
  /** Product name (required). */
  name: string
  /** Unit of measure (may be blank). */
  uom: string
  /** Stock on hand before this transfer (may be blank). */
  opening: string
  /** Qty received from the other chemist (added to stock). */
  received: string
  /** Qty issued (informational). */
  issued: string
  /** Closing stock (informational, or used to set stock when received is blank). */
  closing: string
  /** Retail selling price per unit. */
  retail: string
  /** Whole-sale selling price per unit. */
  whole: string
  /** Best Price (lowest it may be sold for). */
  best: string
  retailTouched?: boolean
  wholeTouched?: boolean
  bestTouched?: boolean
  /** Matched medicine; undefined = create a new one. */
  productId?: number
}

type InvoiceReviewForm = { vendor: string; invoiceNo: string; expense?: string; markup?: string; q: string; lines: ImportLine[] }
type StockReviewForm = { vendor: string; invoiceNo: string; expense?: string; q: string; lines: StockReportLine[] }
type UploadReview =
  | { kind: 'invoice' | 'order'; file: { name: string; data: string }; inv: ParsedInvoice; form?: InvoiceReviewForm }
  | { kind: 'stock'; file: { name: string; data: string }; stock: StockReportLine[]; form?: StockReviewForm }
type SavedUploadReview =
  | { kind: 'invoice' | 'order'; fileName: string; inv: ParsedInvoice; form?: InvoiceReviewForm }
  | { kind: 'stock'; fileName: string; stock: StockReportLine[]; form?: StockReviewForm }
type SavedUploadDraft = { version: 1; savedAt: number; review: SavedUploadReview }

// These keys are NOT prefixed `_local:`, so the draft syncs to the server and
// the other tills on this chemist can resume the same unfinished upload.
const UPLOAD_DRAFT_KEY = 'medapp:invoiceUploadDraft'
const UPLOAD_DRAFT_FILE_KEY = 'medapp:invoiceUploadFile'
// Older builds saved the draft under local-only keys; migrate them on load so
// an upload already sitting on this device is shared too.
const LEGACY_UPLOAD_DRAFT_KEY = '_local:invoiceUploadDraft'
const LEGACY_UPLOAD_DRAFT_FILE_KEY = '_local:invoiceUploadFile'
const UPLOAD_DRAFT_EVENT = 'medapp:invoice-upload-draft-changed'

function notifyUploadDraftChanged() {
  window.dispatchEvent(new Event(UPLOAD_DRAFT_EVENT))
}

let legacyDraftMigrated: Promise<void> | null = null
let legacyDraftDb: unknown = null
function migrateLegacyUploadDraft(): Promise<void> {
  // `db` is a live binding that changes when the admin switches chemist, so
  // redo the migration for each database the till opens.
  if (legacyDraftDb === db && legacyDraftMigrated) return legacyDraftMigrated
  legacyDraftDb = db
  const target = db
  legacyDraftMigrated = (async () => {
    try {
      await target.transaction('rw', target.kv, async () => {
        const [oldMeta, oldFile, newMeta, newFile] = await Promise.all([
          target.kv.get(LEGACY_UPLOAD_DRAFT_KEY),
          target.kv.get(LEGACY_UPLOAD_DRAFT_FILE_KEY),
          target.kv.get(UPLOAD_DRAFT_KEY),
          target.kv.get(UPLOAD_DRAFT_FILE_KEY),
        ])
        if (!oldMeta && !oldFile) return
        // Keep a draft that already synced from another till.
        if (oldMeta && !newMeta) await target.kv.put({ key: UPLOAD_DRAFT_KEY, value: oldMeta.value })
        if (oldFile && !newFile) await target.kv.put({ key: UPLOAD_DRAFT_FILE_KEY, value: oldFile.value })
        await target.kv.delete(LEGACY_UPLOAD_DRAFT_KEY)
        await target.kv.delete(LEGACY_UPLOAD_DRAFT_FILE_KEY)
      })
      notifyUploadDraftChanged()
    } catch {
      legacyDraftMigrated = null
    }
  })()
  return legacyDraftMigrated
}

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()

export type HqPriceDefault = { sku: string; name: string; price: number; minPrice?: number; whole?: number }
const HQ_PRICE_DEFAULTS_KEY = 'medapp:hq-price-defaults'

export function useHqPriceDefaults(): HqPriceDefault[] {
  const cached = useLiveQuery(async () => (await db.kv.get(HQ_PRICE_DEFAULTS_KEY))?.value as HqPriceDefault[] | undefined, [], undefined)
  const [remote, setRemote] = useState<HqPriceDefault[]>()
  useEffect(() => {
    let live = true
    void api<HqPriceDefault[]>('/price-defaults/hq')
      .then((rows) => {
        const usable = rows.filter((p) => p && p.sku && p.name && Number.isFinite(p.price) && p.price > 0)
        if (!live) return
        setRemote(usable)
        void db.kv.put({ key: HQ_PRICE_DEFAULTS_KEY, value: usable }).catch(() => {})
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  return remote ?? cached ?? []
}

export function matchHqPrice(defaults: HqPriceDefault[], code: string | undefined, name: string): HqPriceDefault | undefined {
  const c = (code ?? '').trim().toUpperCase()
  if (c) {
    const byCode = defaults.find((p) => p.sku.trim().toUpperCase() === c)
    if (byCode) return byCode
  }
  const n = norm(name)
  return n ? defaults.find((p) => norm(p.name) === n) : undefined
}

export function medicineDocFor(product: Product | undefined, docs: DocRecord[] | undefined): DocRecord | undefined {
  if (!product || !docs) return undefined
  const sku = product.sku.trim().toUpperCase()
  const name = product.name.trim().toUpperCase()
  return docs.find((d) => (d.values.docNo ?? '').trim().toUpperCase() === sku)
    ?? docs.find((d) => (d.values.name ?? '').trim().toUpperCase() === name)
}

export function moneyFieldCents(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined
  const amount = Number(value.replace(/,/g, '').trim())
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) : undefined
}

/** Find the column index by trying several likely header names (case-insensitive). */
function colIdx(headers: unknown[], ...names: string[]): number {
  const upper = headers.map((h) => String(h ?? '').replace(/\uFEFF/g, '').replace(/[\r\n]+/g, ' ').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim())
  for (const name of names) {
    const n = name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()
    const i = upper.findIndex((h) => h === n || h.includes(n))
    if (i >= 0) return i
  }
  return -1
}

/** Parse a stock report XLS/XLSX into StockReportLine[] with flexible column detection. */
export function parseStockReportXls(data: string): StockReportLine[] {
  const workbook = XLSX.read(data, { type: 'binary' })
  let rows: unknown[][] = []
  let headerRow = -1
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName]
    if (!sheet) continue
    const sheetRows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1 })
    const candidate = sheetRows.findIndex((row) => colIdx(row, 'PRODUCT NAME', 'NAME', 'ITEM', 'MEDICINE', 'PRODUCT') >= 0)
    if (candidate >= 0) {
      rows = sheetRows
      headerRow = candidate
      break
    }
  }
  if (headerRow < 0 || rows.length <= headerRow + 1) return []
  const headers = rows[headerRow]
  const iName = colIdx(headers, 'PRODUCT NAME', 'NAME', 'ITEM', 'MEDICINE', 'PRODUCT')
  const iCode = colIdx(headers, 'PRODUCT CODE', 'CODE', 'SKU', 'ITEM CODE', 'BARCODE')
  const iUom = colIdx(headers, 'UOM', 'UNIT', 'UNIT OF MEASURE')
  const iOpening = colIdx(headers, 'OPENING STOCK', 'OPENING', 'OPEN STOCK')
  const iReceived = colIdx(headers, 'RECEIVED', 'RECEIPT', 'IN', 'STOCK IN')
  const iIssued = colIdx(headers, 'ISSUED', 'ISSUE', 'OUT', 'STOCK OUT')
  const iClosing = colIdx(headers, 'CLOSING STOCK', 'CLOSING', 'CLOSE STOCK', 'BALANCE')
  const iRetail = colIdx(headers, 'RETAIL', 'RETAIL SALE', 'SELLING PRICE', 'SALE PRICE', 'PRICE')
  const iWhole = colIdx(headers, 'WHOLE', 'WHOLE SALE', 'WHOLESALE', 'TRADE PRICE')
  const iBest = colIdx(headers, 'BEST PRICE', 'BEST', 'MIN PRICE', 'MINIMUM PRICE')

  if (iName < 0) throw new Error('Excel sheet must have a "Product Name" column')

  const out: StockReportLine[] = []
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r]
    const get = (i: number) => (i >= 0 && i < row.length ? String(row[i] ?? '').trim() : '')
    const name = get(iName)
    if (!name) continue
    out.push({
      key: r,
      include: true,
      code: iCode >= 0 ? get(iCode) : '',
      name: name.toUpperCase(),
      uom: iUom >= 0 ? get(iUom) : '',
      opening: iOpening >= 0 ? get(iOpening) : '',
      received: iReceived >= 0 ? get(iReceived) : '',
      issued: iIssued >= 0 ? get(iIssued) : '',
      closing: iClosing >= 0 ? get(iClosing) : '',
      retail: iRetail >= 0 ? get(iRetail) : '',
      whole: iWhole >= 0 ? get(iWhole) : '',
      best: iBest >= 0 ? get(iBest) : '',
    })
  }
  return out
}

/** Receive the checked stock-report lines into stock and file one MRN. */
export async function receiveStockReport(input: {
  lines: {
    code?: string
    name: string
    uom: string
    qty: number
    costCents: number
    priceCents?: number
    wholeCents?: number
    bestCents?: number
    priceTouched?: boolean
    wholeTouched?: boolean
    bestTouched?: boolean
    productId?: number
    taxable: boolean
  }[]
  vendor: string
  invoiceNo: string
  invoiceDate?: string
  totalCents: number
  expense: string
  receivedBy: string
  userId?: number
}): Promise<{ docNo: string; added: number; updated: number; docId: number }> {
  if (!input.lines.length) throw new Error('No lines to receive')
  if (!input.vendor.trim()) throw new Error('Type or pick the Vendor Name')
  return db.transaction('rw', [db.products, db.movements, db.suppliers, db.docs, db.kv], async () => {
    const vendor = input.vendor.trim().toUpperCase()
    let supplier: Supplier | undefined = (await db.suppliers.toArray()).find((s) => s.name.toUpperCase() === vendor)
    if (!supplier) {
      const id = (await db.suppliers.add({ name: vendor, notes: 'Added from a stock report import' })) as number
      supplier = await db.suppliers.get(id)
    }
    const docNo = await nextDocNo('MRN')
    const now = Date.now()
    let added = 0
    let updated = 0
    const docLines: DocLine[] = []
    for (const l of input.lines) {
      if (l.qty <= 0) throw new Error(`${l.name}: quantity must be above 0`)
      let p = l.productId !== undefined ? await db.products.get(l.productId) : undefined
      if (p) {
        if (p.archivedAt !== undefined) throw new Error(`${p.name} is in the recycle bin; restore it before receiving stock`)
        await db.products.update(p.id!, {
          stock: p.stock + l.qty,
          cost: l.costCents,
          supplierId: p.supplierId ?? supplier?.id,
          ...(l.priceCents && l.priceCents > 0 ? { price: l.priceCents } : {}),
          ...(l.bestCents && l.bestCents > 0 ? { minPrice: l.bestCents } : {}),
          updatedAt: now,
        })
        p = await db.products.get(p.id!)
        updated++
      } else {
        if (!l.priceCents || l.priceCents <= 0) throw new Error(`${l.name}: set a selling price (Retail) for this new medicine`)
        let sku = (l.code ?? '').trim().toUpperCase()
        if (!sku || (await db.products.where('sku').equals(sku).first())) sku = `${sku || 'MED'}-${now.toString(36).toUpperCase()}-${added}`
        const id = (await db.products.add({
          sku,
          name: l.name.trim().toUpperCase(),
          barcode: sku,
          fitment: [],
          cost: l.costCents,
          price: l.priceCents,
          minPrice: l.bestCents && l.bestCents > 0 ? l.bestCents : undefined,
          stock: l.qty,
          reorderLevel: 0,
          supplierId: supplier?.id,
          taxable: l.taxable,
          serialized: false,
          trackStock: true,
          active: true,
          createdAt: now,
          updatedAt: now,
        } as Product)) as number
        p = await db.products.get(id)
        added++
      }
      await db.movements.add({ productId: p!.id!, change: l.qty, reason: 'receive', reference: docNo, note: `Stock report import ${input.invoiceNo}`.trim(), userId: input.userId, at: now })
      docLines.push({
        productId: p!.id,
        name: p!.name,
        sku: p!.sku,
        qty: l.qty,
        cost: l.costCents,
        rate: p!.price,
        vatPct: 0,
        vat: 0,
        discount: 0,
        total: Math.round(l.qty * l.costCents),
        best: l.bestCents && l.bestCents > 0 ? l.bestCents : undefined,
      })
      // Remember the medicine-form details (UOM, whole sale price) from the report.
      const docs = await db.docs.where('slug').equals('medicine').toArray()
      const code = p!.sku.trim().toUpperCase()
      const doc = docs.find((d) => (d.values.docNo ?? '').trim().toUpperCase() === code) ?? docs.find((d) => (d.values.name ?? '').trim().toUpperCase() === p!.name.trim().toUpperCase())
      const values: Record<string, string> = {
        ...(doc?.values ?? { docNo: p!.sku, name: p!.name.toUpperCase(), type: 'S' }),
        uom: l.uom.trim().toUpperCase(),
        whole: l.wholeCents !== undefined ? (l.wholeCents / 100).toFixed(2) : doc?.values.whole ?? '',
        cost: (l.costCents / 100).toFixed(2),
        retail: (p!.price / 100).toFixed(2),
      }
      if (doc) await db.docs.update(doc.id, { values, updatedAt: now })
      else await db.docs.add({ slug: 'medicine', docNo: p!.sku, values, createdAt: now, updatedAt: now, createdBy: input.userId } as unknown as DocRecord)
    }
    const values: Record<string, string> = {
      docNo,
      mrnDate: dmy(now),
      invoice: input.invoiceNo.trim(),
      vendorName: vendor,
      total: (input.totalCents / 100).toFixed(2),
      expense: input.expense.trim().toUpperCase(),
      receivedBy: input.receivedBy.toUpperCase(),
      status: 'GOOD RECEIVED',
      phoneNo: supplier?.contactPhone || supplier?.phone || '',
      ...(input.invoiceDate ? { invoiceDate: input.invoiceDate } : {}),
    }
    const docId = (await db.docs.add({ slug: 'pur-grn-direct-invoice', docNo, values, lines: docLines, createdAt: now, updatedAt: now, createdBy: input.userId } as DocRecord)) as number
    return { docNo, added, updated, docId }
  })
}

/** Medicine already in stock for an invoice line: same item code, else same name. */
export function matchProduct(products: Product[], code: string | undefined, name: string): Product | undefined {
  const available = products.filter((p) => p.archivedAt === undefined)
  const n = norm(name)
  // Prefer the full medicine name before checking a supplier's code. Suppliers
  // can reuse a code for a different strength or pack.
  const byName = n ? available.find((p) => norm(p.name) === n) : undefined
  if (byName) return byName
  const c = (code ?? '').trim().toUpperCase()
  if (c) {
    const byCode = available.find((p) => p.sku.trim().toUpperCase() === c || (p.barcode ?? '').trim().toUpperCase() === c)
    if (byCode && n && norm(byCode.name) === n) return byCode
  }
  return undefined
}

function branchMatchKey(match: BranchMedicineMatch): string {
  return `${match.branchId}:${match.id}`
}

function localProductForMatch(match: BranchMedicineMatch, products: Product[]): Product | undefined {
  const sku = match.sku.trim().toUpperCase()
  const name = norm(match.name)
  return products.find((p) => p.archivedAt === undefined && norm(p.name) === name)
    ?? products.find((p) => p.archivedAt === undefined && p.sku.trim().toUpperCase() === sku && norm(p.name) === name)
}

function branchUnitPrice(cents: number | undefined, sourceSellBy: number | undefined, targetSellBy: number): number | undefined {
  if (!cents || cents <= 0) return undefined
  return Math.round(cents * (targetSellBy / Math.max(1, sourceSellBy ?? 1)))
}

/**
 * Pieces in one pack, read from an invoice description: "(100S)", "30'S",
 * "10X10", "PACK OF 3", "100 TABS". Volumes and strengths (60ML, 500MG) are
 * not counts. 1 when nothing is found.
 */
export function packSizeFrom(name: string): number {
  const t = ` ${name.toUpperCase()} `
  const ok = (n: number) => Number.isInteger(n) && n > 1 && n <= 5000
  const mult = t.match(/\b(\d{1,3})\s*[X×]\s*(\d{1,3})\b(?!\s*(?:ML|MG|G|GM|L|MCG|IU|%))/)
  if (mult && ok(Number(mult[1]) * Number(mult[2]))) return Number(mult[1]) * Number(mult[2])
  const packOf = t.match(/PACK\s+OF\s+(\d{1,4})\b/)
  if (packOf && ok(Number(packOf[1]))) return Number(packOf[1])
  const s = t.match(/\b(\d{1,4})\s*'?\s*S\b/)
  if (s && ok(Number(s[1]))) return Number(s[1])
  const unit = t.match(/\b(\d{1,4})\s*(?:TABS?|TABLETS|CAPS?|CAPSULES|PCS|PIECES|SACHETS|VIALS|AMPOULES|AMPS|PESSARIES|SUPPOSITORIES)\b/)
  if (unit && ok(Number(unit[1]))) return Number(unit[1])
  return 1
}

/** Sell-by choices for a pack: each, a pair, … the whole pack (only sizes that divide the pack). */
export function sellByChoices(perPack: number): { value: number; label: string }[] {
  const out: { value: number; label: string }[] = [{ value: 1, label: 'Each (1)' }]
  if (perPack >= 4 && perPack % 2 === 0) out.push({ value: 2, label: 'Pair (2)' })
  for (const n of [3, 5, 10]) if (perPack > n && perPack % n === 0) out.push({ value: n, label: `${n} pcs` })
  if (perPack > 1) out.push({ value: perPack, label: `Whole pack (${perPack})` })
  return out
}

/**
 * What one invoice line puts in stock. packs × perPack pieces, sold sellBy at a
 * time: units = packs × perPack ÷ sellBy, and one unit costs
 * packCost ÷ (perPack ÷ sellBy).
 */
export function lineUnits(packs: number, perPack: number, sellBy: number, packCostCents: number): { units: number; unitCost: number; error?: string } {
  if (!(packs > 0)) return { units: 0, unitCost: 0, error: 'Qty must be above 0' }
  if (!Number.isInteger(perPack) || perPack < 1) return { units: 0, unitCost: 0, error: 'Pcs/Pack must be a whole number, 1 or more' }
  if (!Number.isInteger(sellBy) || sellBy < 1 || sellBy > perPack || perPack % sellBy !== 0) return { units: 0, unitCost: 0, error: `Sell By must divide the ${perPack} pcs in a pack` }
  const perUnit = perPack / sellBy
  const units = packs * perUnit
  if (!Number.isInteger(units)) return { units: 0, unitCost: 0, error: 'Qty × Pcs/Pack must come to whole units' }
  return { units, unitCost: Math.round(packCostCents / perUnit) }
}

/** Selling price from cost and markup %, rounded up to the next whole shilling. */
export const priceFromMarkup = (costKes: number, markupPct: number) => Math.ceil(costKes * (1 + markupPct / 100))

/**
 * Receive the checked lines into stock and file the MRN. One transaction:
 * either everything is received or nothing is.
 */
export async function receiveInvoice(input: {
  /**
   * qty / costCents: units put in stock and the cost of one unit. When the
   * invoice is in packs, packs × perPack pieces sold sellBy at a time
   * (lineUnits) — kept on the line and on the medicine for next time.
   */
  lines: {
    code?: string
    name: string
    qty: number
    costCents: number
    /** New medicine: its selling price per unit. Matched: a new selling price (blank = keep). */
    priceCents?: number
    wholeCents?: number
    bestCents?: number
    priceTouched?: boolean
    wholeTouched?: boolean
    bestTouched?: boolean
    productId?: number
    /** Another chemist's catalogue identity, used to create the same medicine locally. */
    template?: BranchMedicineMatch
    uom?: string
    forceNew?: boolean
    vat: boolean
    packs?: number
    perPack?: number
    sellBy?: number
    packCostCents?: number
    /** Old stock was counted per pack: multiply it by this (units per pack) and divide its prices. */
    convertFactor?: number
  }[]
  vendor: string
  invoiceNo: string
  invoiceDate?: string
  totalCents: number
  expense: string
  receivedBy: string
  userId?: number
  attachment?: { name: string; data: string }
}): Promise<{ docNo: string; added: number; updated: number; docId: number }> {
  if (!input.lines.length) throw new Error('No lines to receive')
  if (!input.vendor.trim()) throw new Error('Type or pick the Vendor Name')
  return db.transaction('rw', [db.products, db.movements, db.suppliers, db.docs, db.kv], async () => {
    const vendor = input.vendor.trim().toUpperCase()
    let supplier: Supplier | undefined = (await db.suppliers.toArray()).find((s) => s.name.toUpperCase() === vendor)
    if (!supplier) {
      const id = (await db.suppliers.add({ name: vendor, notes: 'Added from an uploaded supplier invoice' })) as number
      supplier = await db.suppliers.get(id)
    }
    const docNo = await nextDocNo('MRN')
    const now = Date.now()
    let added = 0
    let updated = 0
    const docLines: DocLine[] = []
    for (const l of input.lines) {
      if (l.qty <= 0) throw new Error(`${l.name}: quantity must be above 0`)
      let p = l.productId !== undefined ? await db.products.get(l.productId) : undefined
      if (!p) {
        const available = await db.products.toArray()
        const targetName = norm(l.template?.name ?? l.name)
        const templateSku = l.template?.sku.trim().toUpperCase()
        p = available.find((candidate) => candidate.archivedAt === undefined && norm(candidate.name) === targetName)
          ?? (templateSku ? available.find((candidate) => candidate.archivedAt === undefined && candidate.sku.trim().toUpperCase() === templateSku && norm(candidate.name) === targetName) : undefined)
          ?? (!l.template && !l.forceNew ? matchProduct(available, l.code, l.name) : undefined)
      }
      const existingAtStart = !!p
      const priceWasEdited = l.priceTouched ?? (l.productId !== undefined)
      const bestWasEdited = l.bestTouched ?? (l.productId !== undefined)
      const wholeWasEdited = l.wholeTouched ?? (l.productId !== undefined)
      if (p) {
        if (p.archivedAt !== undefined) throw new Error(`${p.name} is in the recycle bin; restore it before receiving stock`)
        // Old stock in packs → units, and its prices per unit, before adding this delivery.
        const f = l.convertFactor && l.convertFactor > 1 ? l.convertFactor : 1
        if (f > 1) {
          await db.products.update(p.id!, { stock: p.stock * f, price: Math.round(p.price / f), ...(p.minPrice ? { minPrice: Math.round(p.minPrice / f) } : {}), updatedAt: now })
          await db.movements.add({ productId: p.id!, change: p.stock * (f - 1), reason: 'adjust', reference: docNo, note: `${p.stock} pack(s) counted as ${p.stock * f} units (${f} per pack)`, userId: input.userId, at: now })
          p = (await db.products.get(p.id!))!
        }
        await db.products.update(p.id!, {
          stock: p.stock + l.qty,
          cost: l.costCents,
          supplierId: p.supplierId ?? supplier?.id,
          ...(priceWasEdited && l.priceCents && l.priceCents > 0 ? { price: l.priceCents } : {}),
          ...(bestWasEdited && l.bestCents && l.bestCents > 0 ? { minPrice: l.bestCents } : {}),
          updatedAt: now,
        })
        p = await db.products.get(p.id!)
        updated++
      } else {
        if (!l.priceCents || l.priceCents <= 0) throw new Error(`${l.name}: set a selling price (or a markup %) for this new medicine`)
        let sku = (l.template?.sku ?? l.code ?? '').trim().toUpperCase()
        const skuCollision = sku ? (await db.products.toArray()).some((product) => product.sku.trim().toUpperCase() === sku) : false
        if (!sku || skuCollision) sku = `${sku || 'MED'}-${now.toString(36).toUpperCase()}-${added}`
        const id = (await db.products.add({
          sku,
          name: (l.template?.name ?? l.name).trim().toUpperCase(),
          barcode: l.template?.barcode || l.code?.trim() || sku,
          categoryId: l.template?.categoryId,
          brand: l.template?.brand,
          partNumber: l.template?.partNumber,
          fitment: l.template?.fitment ?? [],
          cost: l.costCents,
          price: l.priceCents,
          minPrice: l.bestCents && l.bestCents > 0 ? l.bestCents : undefined,
          stock: l.qty,
          // Reorder and maximum levels belong to the receiving chemist.
          reorderLevel: 0,
          supplierId: supplier?.id,
          taxable: l.vat,
          serialized: l.template?.serialized ?? false,
          trackStock: l.template?.trackStock ?? true,
          active: true,
          createdAt: now,
          updatedAt: now,
        } as Product)) as number
        p = await db.products.get(id)
        added++
      }
      await db.movements.add({ productId: p!.id!, change: l.qty, reason: 'receive', reference: docNo, note: `${vendor} invoice ${input.invoiceNo}`.trim(), userId: input.userId, at: now })
      const total = l.packs && l.packCostCents !== undefined ? Math.round(l.packs * l.packCostCents) : Math.round(l.qty * l.costCents)
      docLines.push({
        productId: p!.id,
        name: p!.name,
        sku: p!.sku,
        qty: l.qty,
        cost: l.costCents,
        rate: p!.price,
        vatPct: 0,
        vat: 0,
        discount: 0,
        total,
        best: l.bestCents && l.bestCents > 0 ? l.bestCents : undefined,
        ...(l.perPack && l.perPack > 1 ? { packs: l.packs, perPack: l.perPack, sellBy: l.sellBy ?? 1 } : {}),
      })
      // Remember how this medicine comes and is sold (Medicine form: Pack Size).
      if (l.perPack && l.perPack >= 1) {
        const docs = await db.docs.where('slug').equals('medicine').toArray()
        const code = p!.sku.trim().toUpperCase()
        const doc = docs.find((d) => (d.values.docNo ?? '').trim().toUpperCase() === code) ?? docs.find((d) => (d.values.name ?? '').trim().toUpperCase() === p!.name.trim().toUpperCase())
        const values: Record<string, string> = {
          ...(doc?.values ?? { docNo: p!.sku, name: p!.name.toUpperCase(), type: 'S' }),
          packSize: String(l.perPack),
          sellBy: String(l.sellBy ?? 1),
          ...(l.uom?.trim() ? { uom: l.uom.trim().toUpperCase() } : {}),
          cost: (l.costCents / 100).toFixed(2),
          retail: (p!.price / 100).toFixed(2),
          ...(l.wholeCents !== undefined && (!existingAtStart || wholeWasEdited) ? { whole: (l.wholeCents / 100).toFixed(2) } : {}),
        }
        if (doc) await db.docs.update(doc.id, { values, updatedAt: now })
        else await db.docs.add({ slug: 'medicine', docNo: p!.sku, values, createdAt: now, updatedAt: now, createdBy: input.userId } as unknown as DocRecord)
      }
    }
    const values: Record<string, string> = {
      docNo,
      mrnDate: dmy(now),
      invoice: input.invoiceNo.trim(),
      vendorName: vendor,
      total: (input.totalCents / 100).toFixed(2),
      expense: input.expense.trim().toUpperCase(),
      receivedBy: input.receivedBy.toUpperCase(),
      status: 'GOOD RECEIVED',
      phoneNo: supplier?.contactPhone || supplier?.phone || '',
      ...(input.invoiceDate ? { invoiceDate: input.invoiceDate } : {}),
      ...(input.attachment ? { attachment: input.attachment.data, attachmentName: input.attachment.name } : {}),
    }
    const docId = (await db.docs.add({ slug: 'pur-grn-direct-invoice', docNo, values, lines: docLines, createdAt: now, updatedAt: now, createdBy: input.userId } as DocRecord)) as number
    return { docNo, added, updated, docId }
  })
}

const MARKUP_KEY = 'medapp:import-markup'

/** Pick a supplier invoice PDF, an order PDF, or a stock report spreadsheet. */
export function useInvoiceUpload(onDone?: () => void) {
  const toast = useToast()
  const invoiceInput = useRef<HTMLInputElement | null>(null)
  const orderInput = useRef<HTMLInputElement | null>(null)
  const stockInput = useRef<HTMLInputElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState<UploadReview | null>(null)
  const reviewRef = useRef<UploadReview | null>(null)
  const [savedDraft, setSavedDraft] = useState<UploadReview | null>(null)
  const [draftLoaded, setDraftLoaded] = useState(false)
  const [draftPrompt, setDraftPrompt] = useState(false)
  const lastSeenSavedAt = useRef<number | undefined>(undefined)
  const savedDraftSig = useRef('')
  const sync = useSyncState()
  const replaceReview = (next: UploadReview | null) => {
    reviewRef.current = next
    setReview(next)
  }
  const saveReviewDraft = async (next: UploadReview, includeFile = false) => {
    const savedReview: SavedUploadReview = next.kind === 'stock'
      ? { kind: 'stock', fileName: next.file.name, stock: next.stock, form: next.form }
      : { kind: next.kind, fileName: next.file.name, inv: next.inv, form: next.form }
    const value: SavedUploadDraft = { version: 1, savedAt: Date.now(), review: savedReview }
    await db.transaction('rw', db.kv, async () => {
      if (includeFile) await db.kv.put({ key: UPLOAD_DRAFT_FILE_KEY, value: next.file })
      await db.kv.put({ key: UPLOAD_DRAFT_KEY, value })
    })
    setSavedDraft(next)
    notifyUploadDraftChanged()
  }
  const clearDraft = async () => {
    await db.transaction('rw', db.kv, async () => {
      await db.kv.delete(UPLOAD_DRAFT_KEY)
      await db.kv.delete(UPLOAD_DRAFT_FILE_KEY)
    })
    setSavedDraft(null)
    notifyUploadDraftChanged()
  }
  const refreshSavedDraft = async (prompt: boolean) => {
    const [meta, fileRow] = await Promise.all([db.kv.get(UPLOAD_DRAFT_KEY), db.kv.get(UPLOAD_DRAFT_FILE_KEY)])
    const value = meta?.value as SavedUploadDraft | undefined
    const file = fileRow?.value as { name?: string; data?: string } | undefined
    if (value?.version === 1 && value.review && file?.name && file.data) {
      const restored = { ...value.review, file: { name: file.name, data: file.data } } as UploadReview
      const changed = value.savedAt !== lastSeenSavedAt.current
      lastSeenSavedAt.current = value.savedAt
      const sig = `${value.savedAt}|${file.name}|${file.data.length}`
      if (sig !== savedDraftSig.current) {
        savedDraftSig.current = sig
        setSavedDraft(restored)
      }
      if (prompt && changed && !reviewRef.current) setDraftPrompt(true)
      return
    }
    lastSeenSavedAt.current = undefined
    savedDraftSig.current = ''
    setSavedDraft(null)
    if (!reviewRef.current) setDraftPrompt(false)
  }
  useEffect(() => {
    let live = true
    void (async () => {
      try {
        await migrateLegacyUploadDraft()
        if (!live) return
        await refreshSavedDraft(true)
      } catch {
        if (live) toast('Could not load the saved invoice review', 'error')
      } finally {
        if (live) setDraftLoaded(true)
      }
    })()
    const onDraftChanged = () => {
      void refreshSavedDraft(true).catch(() => {})
    }
    window.addEventListener(UPLOAD_DRAFT_EVENT, onDraftChanged)
    return () => {
      live = false
      window.removeEventListener(UPLOAD_DRAFT_EVENT, onDraftChanged)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // A draft saved on another till arrives through sync; pick it up here so the
  // resume prompt can appear on this device too.
  useEffect(() => {
    if (!draftLoaded) return
    void refreshSavedDraft(true).catch(() => {})
  }, [sync.lastSyncAt, draftLoaded]) // eslint-disable-line react-hooks/exhaustive-deps

  const updateInvoiceForm = async (form: InvoiceReviewForm) => {
    const current = reviewRef.current
    if (!current || current.kind === 'stock') return
    const next: UploadReview = { ...current, form }
    replaceReview(next)
    await saveReviewDraft(next)
  }
  const updateStockForm = async (form: StockReviewForm) => {
    const current = reviewRef.current
    if (!current || current.kind !== 'stock') return
    const next: UploadReview = { ...current, form }
    replaceReview(next)
    await saveReviewDraft(next)
  }
  const resume = () => {
    if (!savedDraft) return
    replaceReview(savedDraft)
    setDraftPrompt(false)
  }
  const startFresh = () => {
    void clearDraft().then(() => setDraftPrompt(false)).catch(() => toast('Could not clear the saved upload', 'error'))
  }
  const chooseFile = (input: { current: HTMLInputElement | null }) => {
    if (!draftLoaded) return toast('Checking for saved uploads — try again in a moment')
    if (savedDraft) {
      setDraftPrompt(true)
      return
    }
    input.current?.click()
  }
  const pick = () => chooseFile(invoiceInput)
  const pickOrder = () => chooseFile(orderInput)
  const pickStockReport = () => chooseFile(stockInput)
  const onFile = async (f: File, kind: 'invoice' | 'order' | 'stock') => {
    const isPdf = /\.pdf$/i.test(f.name) || f.type === 'application/pdf'
    const isXls = /\.(xls|xlsx)$/i.test(f.name) || f.type.includes('spreadsheet') || f.type.includes('excel')
    if (kind !== 'stock' && !isPdf) return toast('Choose a PDF document', 'error')
    if (kind === 'stock' && !isXls) return toast('Choose a stock report Excel (XLS/XLSX) file', 'error')
    if (f.size > 10 * 1024 * 1024) return toast('File is too big (max 10 MB)', 'error')
    setBusy(true)
    try {
      if (kind !== 'stock') {
        const { readInvoicePdf, readOrderPdf } = await import('../../lib/pdf')
        const inv = kind === 'order' ? await readOrderPdf(f) : await readInvoicePdf(f)
        if (!inv.lines.length) {
          throw new Error(kind === 'order'
            ? 'No item names and quantities found. The order PDF needs selectable text and a table with Description and Qty columns.'
            : 'No item lines found. Is it a scanned photo? Only PDFs with selectable text can be read.')
        }
        const data = await new Promise<string>((res, rej) => {
          const r = new FileReader()
          r.onload = () => res(r.result as string)
          r.onerror = () => rej(r.error)
          r.readAsDataURL(f)
        })
        const next: UploadReview = { kind, file: { name: f.name, data }, inv }
        replaceReview(next)
        await saveReviewDraft(next, true)
      } else {
        const buffer = await new Promise<ArrayBuffer>((res, rej) => {
          const r = new FileReader()
          r.onload = () => res(r.result as ArrayBuffer)
          r.onerror = () => rej(r.error)
          r.readAsArrayBuffer(f)
        })
        const data = String.fromCharCode(...new Uint8Array(buffer))
        const stock = parseStockReportXls(data)
        if (!stock.length) throw new Error('No usable rows found. The Excel sheet needs a "Product Name" column at minimum.')
        const next: UploadReview = { kind: 'stock', file: { name: f.name, data }, stock }
        replaceReview(next)
        await saveReviewDraft(next, true)
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  const changed = (kind: 'invoice' | 'order' | 'stock') => (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    if (f) void onFile(f, kind)
    e.target.value = ''
  }
  const closeReview = () => {
    replaceReview(null)
    setDraftPrompt(!!savedDraft)
  }
  const finishReview = async () => {
    try {
      await clearDraft()
      replaceReview(null)
      onDone?.()
    } catch {
      toast('Received successfully, but the saved upload draft could not be cleared', 'error')
      replaceReview(null)
      onDone?.()
    }
  }
  const hasReview = review !== null
  const hasDraft = savedDraft !== null
  useEffect(() => {
    if (!busy && !hasReview && !hasDraft) return
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy, hasReview, hasDraft])
  const element = (
    <>
      <input ref={invoiceInput} type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={changed('invoice')} />
      <input ref={orderInput} type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={changed('order')} />
      <input ref={stockInput} type="file" accept=".xls,.xlsx,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" style={{ display: 'none' }} onChange={changed('stock')} />
      {review && review.kind !== 'stock' && (
        <InvoiceReview
          inv={review.inv}
          file={review.file}
          orderDocument={review.kind === 'order'}
          initialForm={review.form}
          onDraftChange={updateInvoiceForm}
          onClose={closeReview}
          onDone={() => void finishReview()}
        />
      )}
      {review?.kind === 'stock' && (
        <StockReportReview
          stock={review.stock}
          file={review.file}
          initialForm={review.form}
          onDraftChange={updateStockForm}
          onClose={closeReview}
          onDone={() => void finishReview()}
        />
      )}
      {draftPrompt && savedDraft && !review && (
        <Dialog title="Unfinished stock receive" onClose={() => setDraftPrompt(false)} width={460} footer={<Btn onClick={() => setDraftPrompt(false)}>Later</Btn>}>
          <div className="ma-form" style={{ gridTemplateColumns: '1fr' }}>
            <span className="ma-label">
              <b>{savedDraft.file.name}</b> has not been received yet. Your review was saved on this chemist. Resume it or discard it and start fresh.
            </span>
            <span style={{ display: 'flex', gap: 8 }}>
              <Btn onClick={resume}>Resume upload</Btn>
              <Btn onClick={startFresh}>Start fresh</Btn>
            </span>
          </div>
        </Dialog>
      )}
    </>
  )
  return { pick, pickOrder, pickStockReport, busy, element, hasDraft: !!savedDraft && !review, resume, startFresh }
}

function InvoiceReview({ inv, file, orderDocument, initialForm, onDraftChange, onClose, onDone }: { inv: ParsedInvoice; file: { name: string; data: string }; orderDocument: boolean; initialForm?: InvoiceReviewForm; onDraftChange: (form: InvoiceReviewForm) => Promise<void>; onClose: () => void; onDone: () => void }) {
  const toast = useToast()
  const { user, branchId } = useSession()
  const hqPrices = useHqPriceDefaults()
  // undefined until loaded, so lines are matched against the real list.
  const loaded = useLiveQuery(() => db.products.toArray(), [])
  const medDocs = useLiveQuery(() => db.docs.where('slug').equals('medicine').toArray(), [])
  const products = loaded ?? []
  const byId = useMemo(() => new Map(products.map((p) => [p.id!, p])), [products])
  const suppliers = useLiveQuery(() => db.suppliers.toArray(), [], [] as Supplier[])
  const lastExpense = useLiveQuery(async () => (await db.docs.where('slug').equals('pur-grn-direct-invoice').toArray()).sort((a, b) => b.createdAt - a.createdAt)[0]?.values.expense ?? '', [], '')
  const savedMarkup = useLiveQuery(() => getKv<string>(MARKUP_KEY, ''), [], '')
  const [vendor, setVendor] = useState(initialForm?.vendor ?? inv.supplier ?? '')
  const [invoiceNo, setInvoiceNo] = useState(initialForm?.invoiceNo ?? inv.docNo ?? '')
  const [expense, setExpense] = useState<string | undefined>(initialForm?.expense)
  const [markup, setMarkup] = useState<string | undefined>(initialForm?.markup)
  const [q, setQ] = useState(initialForm?.q ?? '')
  const [saving, setSaving] = useState(false)
  const [lines, setLines] = useState<ImportLine[] | null>(initialForm?.lines ?? null)
  const savedDraftHasCatalog = !!initialForm?.lines?.every((line) => line.catalogSearched === true)
  const [catalogStatus, setCatalogStatus] = useState<'loading' | 'ready' | 'failed'>(savedDraftHasCatalog ? 'ready' : 'loading')
  const [catalogByKey, setCatalogByKey] = useState<Map<number, BranchMedicineMatch[]>>(new Map())
  const view = useReviewView('invoice-review')
  const markupV = markup ?? savedMarkup
  const expenseV = expense ?? lastExpense

  useEffect(() => {
    if (savedDraftHasCatalog) return
    let live = true
    setCatalogStatus('loading')
    void api<BranchMedicineMatchResponse>('/admin/match-medicines', {
      method: 'POST',
      body: JSON.stringify({ items: inv.lines.map((line, key) => ({ key, code: line.code ?? '', name: line.name })) }),
      timeoutMs: 30_000,
    }).then((response) => {
      if (!live) return
      setCatalogByKey(new Map(response.results.map((row) => [row.key, row.candidates ?? []])))
      setCatalogStatus('ready')
    }).catch(() => {
      if (!live) return
      // Keep invoice receiving available offline or for staff without cross-branch rights.
      setCatalogByKey(new Map())
      setCatalogStatus('failed')
    })
    return () => { live = false }
  }, [savedDraftHasCatalog, inv])

  /** Pack size / sell-by remembered for a medicine from an earlier invoice (Medicine form record). */
  const remembered = (p: Product | undefined) => {
    if (!p) return undefined
    const d = (medDocs ?? []).find((x) => (x.values.docNo ?? '').trim().toUpperCase() === p.sku.trim().toUpperCase()) ?? (medDocs ?? []).find((x) => (x.values.name ?? '').trim().toUpperCase() === p.name.trim().toUpperCase())
    const per = Math.round(Number(d?.values.packSize) || 0)
    return per >= 1 && d?.values.sellBy ? { perPack: per, sellBy: Math.max(1, Math.round(Number(d.values.sellBy) || 1)) } : undefined
  }
  const packFor = (p: Product | undefined, name: string) => {
    const r = remembered(p)
    if (r) return { perPack: String(r.perPack), sellBy: r.sellBy, from: 'medicine' as const }
    const n = packSizeFrom(name)
    return { perPack: String(n), sellBy: 1, from: n > 1 ? ('invoice' as const) : ('none' as const) }
  }

  /** Old per-pack medicine: convert by default only when its price still looks like a pack price. */
  const looksPerPack = (p: Product | undefined, perPack: number, packCostKes: number) => !!p && perPack > 1 && p.price >= 0.6 * Math.round(packCostKes * 100)

  // Wait for the cross-chemist catalogue lookup before presenting invoice rows.
  useEffect(() => {
    if (lines !== null || !loaded || !medDocs || catalogStatus === 'loading') return
    setLines(inv.lines.map((l, i) => {
      const candidates = catalogByKey.get(i) ?? []
      const localExact = matchProduct(products, l.code, l.name)
      const localCandidate = candidates.find((candidate) => candidate.auto && candidate.branchId === branchId)
      const p = localExact ?? (localCandidate
        ? products.find((product) => product.id === localCandidate.id) ?? localProductForMatch(localCandidate, products)
        : undefined)
      // Use this chemist's existing medicine first; otherwise HQ is the preferred
      // starting price, with another chemist as a fallback when HQ has no match.
      const branchCandidates = candidates.filter((candidate) => candidate.branchId !== branchId)
      const source = p ? undefined : branchCandidates.find((candidate) => candidate.auto && candidate.isHq)
        ?? branchCandidates.find((candidate) => candidate.auto)
      const hq = matchHqPrice(hqPrices, l.code, l.name)
      const medicineDoc = medicineDocFor(p, medDocs)
      const invoicePack = packSizeFrom(l.name)
      const sourcePack = Math.max(1, Math.round(source?.packSize ?? 1))
      const perPack = p ? packFor(p, l.name).perPack : String(invoicePack > 1 ? invoicePack : sourcePack)
      const perPackNumber = Number(perPack) || 1
      const sourceSellBy = Math.max(1, Math.round(source?.sellBy ?? 1))
      const sellBy = p
        ? packFor(p, l.name).sellBy
        : source && perPackNumber % sourceSellBy === 0 ? sourceSellBy : 1
      const pk = p
        ? packFor(p, l.name)
        : source && (invoicePack > 1 || source.packSize)
          ? { perPack, sellBy, from: 'branch' as const }
          : { perPack, sellBy: 1, from: invoicePack > 1 ? ('invoice' as const) : ('none' as const) }
      const conv = pk.from !== 'medicine' && looksPerPack(p, Number(pk.perPack), l.unitPrice)
      const perUnitFactor = conv && p && Number(pk.perPack) > 1 && Number(pk.perPack) % pk.sellBy === 0 ? Number(pk.perPack) / pk.sellBy : 1
      const retail = p?.price
        ? Math.round(p.price / perUnitFactor)
        : source ? branchUnitPrice(source.price, source.sellBy, pk.sellBy) ?? hq?.price : hq?.price
      const best = p?.minPrice
        ? Math.round(p.minPrice / perUnitFactor)
        : source ? branchUnitPrice(source.minPrice, source.sellBy, pk.sellBy) ?? hq?.minPrice : hq?.minPrice
      const localWhole = moneyFieldCents(medicineDoc?.values.whole)
      const whole = localWhole
        ? Math.round(localWhole / perUnitFactor)
        : source ? branchUnitPrice(source.wholeCents, source.sellBy, pk.sellBy) ?? hq?.whole : hq?.whole
      return {
        key: i,
        include: true,
        code: l.code ?? '',
        name: l.name.toUpperCase(),
        qty: String(l.qty),
        cost: orderDocument ? '' : l.unitPrice.toFixed(2),
        productId: p?.id,
        catalogMatches: candidates,
        catalogMatch: source,
        catalogSearched: catalogStatus === 'ready',
        price: retail ? (retail / 100).toFixed(2) : '',
        whole: whole ? (whole / 100).toFixed(2) : '',
        best: best ? (best / 100).toFixed(2) : '',
        vat: p?.taxable ?? source?.taxable ?? false,
        ...pk,
        convert: conv,
      }
    }))
  }, [lines, loaded, medDocs, catalogStatus, catalogByKey, inv, products, branchId, hqPrices])

  // Older saved drafts predate cross-chemist matching. Add matches to those
  // drafts without replacing any values the buyer already edited.
  useEffect(() => {
    if (!initialForm?.lines || !lines || !loaded || !medDocs || catalogStatus === 'loading') return
    let changed = false
    const updated: ImportLine[] = lines.map((line): ImportLine => {
      if (line.catalogSearched || (catalogStatus === 'failed' && Array.isArray(line.catalogMatches))) return line
      changed = true
      const candidates = catalogByKey.get(line.key) ?? []
      const current = line.productId !== undefined ? byId.get(line.productId) : undefined
      const own = candidates.find((candidate) => candidate.auto && candidate.branchId === branchId)
      const local = current ?? (own ? products.find((product) => product.id === own.id) ?? localProductForMatch(own, products) : undefined)
        ?? matchProduct(products, line.code, line.name)
      const source = local ? undefined : candidates.filter((candidate) => candidate.branchId !== branchId).find((candidate) => candidate.auto && candidate.isHq)
        ?? candidates.filter((candidate) => candidate.branchId !== branchId).find((candidate) => candidate.auto)
      if (local) {
        const doc = medicineDocFor(local, medDocs)
        const pk = packFor(local, line.name)
        return {
          ...line,
          catalogMatches: candidates,
          catalogSearched: catalogStatus === 'ready',
          productId: local.id,
          ...(!line.priceTouched && !line.price && local.price ? { price: (local.price / 100).toFixed(2) } : {}),
          ...(!line.wholeTouched && !line.whole && doc?.values.whole ? { whole: doc.values.whole } : {}),
          ...(!line.bestTouched && !line.best && local.minPrice ? { best: (local.minPrice / 100).toFixed(2) } : {}),
          perPack: line.from === 'none' ? pk.perPack : line.perPack,
          sellBy: line.from === 'none' ? pk.sellBy : line.sellBy,
          from: line.from === 'none' ? pk.from : line.from,
        }
      }
      if (!source) return { ...line, catalogMatches: candidates, catalogSearched: catalogStatus === 'ready' }
      const invoicePack = packSizeFrom(line.name)
      const perPack = invoicePack > 1 ? invoicePack : Math.max(1, source.packSize ?? 1)
      const sellBy = source.sellBy && perPack % source.sellBy === 0 ? source.sellBy : 1
      const retail = branchUnitPrice(source.price, source.sellBy, sellBy)
      const whole = branchUnitPrice(source.wholeCents, source.sellBy, sellBy)
      const best = branchUnitPrice(source.minPrice, source.sellBy, sellBy)
      return {
        ...line,
        catalogMatches: candidates,
        catalogMatch: source,
        catalogSearched: catalogStatus === 'ready',
        ...(!line.priceTouched && !line.price && retail ? { price: (retail / 100).toFixed(2) } : {}),
        ...(!line.wholeTouched && !line.whole && whole ? { whole: (whole / 100).toFixed(2) } : {}),
        ...(!line.bestTouched && !line.best && best ? { best: (best / 100).toFixed(2) } : {}),
        perPack: line.from === 'none' ? String(perPack) : line.perPack,
        sellBy: line.from === 'none' ? sellBy : line.sellBy,
        from: line.from === 'none' ? (source.packSize || invoicePack > 1 ? 'branch' as const : 'none' as const) : line.from,
      }
    })
    if (changed) setLines(updated)
  }, [initialForm?.lines, lines, loaded, medDocs, catalogStatus, catalogByKey, byId, products, branchId])
  useEffect(() => {
    if (!lines) return
    const timer = window.setTimeout(() => {
      void onDraftChange({ vendor, invoiceNo, expense, markup, q, lines }).catch(() => toast('Could not save the upload draft', 'error'))
    }, 250)
    return () => window.clearTimeout(timer)
  }, [vendor, invoiceNo, expense, markup, q, lines]) // eslint-disable-line react-hooks/exhaustive-deps
  const list = lines ?? []
  const set = (key: number, patch: Partial<ImportLine>) => setLines((ls) => (ls ?? []).map((l) => (l.key === key ? { ...l, ...patch } : l)))
  const selectMedicineMatch = (key: number, value: string) => {
    const line = list.find((item) => item.key === key)
    if (!line) return
    if (value.startsWith('local:')) {
      const p = byId.get(Number(value.slice(6)))
      if (!p) return
      const pk = packFor(p, line.name)
      const doc = medicineDocFor(p, medDocs)
      set(key, {
        productId: p.id,
        catalogMatch: undefined,
        forceNew: false,
        perPack: pk.perPack,
        sellBy: pk.sellBy,
        from: pk.from,
        price: line.priceTouched ? line.price : p.price ? (p.price / 100).toFixed(2) : '',
        whole: line.wholeTouched ? line.whole : doc?.values.whole ?? '',
        best: line.bestTouched ? line.best : p.minPrice ? (p.minPrice / 100).toFixed(2) : '',
        vat: p.taxable,
        convert: false,
      })
      return
    }
    if (value === 'new') {
      const invoicePack = packSizeFrom(line.name)
      const hq = matchHqPrice(hqPrices, line.code, line.name)
      set(key, {
        productId: undefined,
        catalogMatch: undefined,
        forceNew: true,
        perPack: String(invoicePack),
        sellBy: 1,
        from: invoicePack > 1 ? 'invoice' : 'none',
        price: line.priceTouched ? line.price : hq?.price ? (hq.price / 100).toFixed(2) : '',
        whole: line.wholeTouched ? line.whole : hq?.whole ? (hq.whole / 100).toFixed(2) : '',
        best: line.bestTouched ? line.best : hq?.minPrice ? (hq.minPrice / 100).toFixed(2) : '',
        vat: false,
        convert: false,
      })
      return
    }
    const source = line.catalogMatches?.find((match) => branchMatchKey(match) === value)
    if (!source) return
    const local = (source.branchId === branchId ? products.find((p) => p.id === source.id) : undefined)
      ?? localProductForMatch(source, products)
    if (local) {
      const pk = packFor(local, line.name)
      const doc = medicineDocFor(local, medDocs)
      set(key, {
        productId: local.id,
        catalogMatch: undefined,
        forceNew: false,
        perPack: pk.perPack,
        sellBy: pk.sellBy,
        from: pk.from,
        price: line.priceTouched ? line.price : local.price ? (local.price / 100).toFixed(2) : '',
        whole: line.wholeTouched ? line.whole : doc?.values.whole ?? '',
        best: line.bestTouched ? line.best : local.minPrice ? (local.minPrice / 100).toFixed(2) : '',
        vat: local.taxable,
        convert: false,
      })
      return
    }
    const invoicePack = packSizeFrom(line.name)
    const perPack = invoicePack > 1 ? invoicePack : Math.max(1, source.packSize ?? 1)
    const sellBy = source.sellBy && perPack % source.sellBy === 0 ? source.sellBy : 1
    const hq = matchHqPrice(hqPrices, line.code, line.name)
    const price = branchUnitPrice(source.price, source.sellBy, sellBy) ?? hq?.price
    const whole = branchUnitPrice(source.wholeCents, source.sellBy, sellBy) ?? hq?.whole
    const best = branchUnitPrice(source.minPrice, source.sellBy, sellBy) ?? hq?.minPrice
    set(key, {
      productId: undefined,
      catalogMatch: source,
      forceNew: false,
      perPack: String(perPack),
      sellBy,
      from: source.packSize || invoicePack > 1 ? 'branch' : 'none',
      price: line.priceTouched ? line.price : price ? (price / 100).toFixed(2) : '',
      whole: line.wholeTouched ? line.whole : whole ? (whole / 100).toFixed(2) : '',
      best: line.bestTouched ? line.best : best ? (best / 100).toFixed(2) : '',
      vat: source.taxable,
      convert: false,
    })
  }
  /** Stock units, the cost of one unit (cents) and any problem with the pack figures. */
  const unitsOf = (l: ImportLine) => lineUnits(Number(l.qty) || 0, Number(l.perPack), l.sellBy, toCents(l.cost || '0'))
  /** Units in one pack when the medicine's old per-pack stock and prices are converted, else 1. */
  const factorOf = (l: ImportLine) => {
    const per = Number(l.perPack)
    return l.convert && l.productId !== undefined && per > 1 && per % l.sellBy === 0 ? per / l.sellBy : 1
  }
  /** Selling price of one unit (KES): prefilled from the matched medicine, editable, or from markup for a new one. */
  const priceOf = (l: ImportLine) => {
    if (l.price.trim()) return Number(l.price)
    const p = l.productId !== undefined ? byId.get(l.productId) : undefined
    if (p?.price) return Math.round(p.price / factorOf(l)) / 100
    if (l.priceTouched) return markupV.trim() ? priceFromMarkup(unitsOf(l).unitCost / 100, Number(markupV) || 0) : 0
    if (l.catalogMatch) {
      const matched = branchUnitPrice(l.catalogMatch.price, l.catalogMatch.sellBy, l.sellBy)
      if (matched) return matched / 100
    }
    const hq = matchHqPrice(hqPrices, l.code, l.name)
    if (!l.priceTouched && hq?.price) return hq.price / 100
    return markupV.trim() ? priceFromMarkup(unitsOf(l).unitCost / 100, Number(markupV) || 0) : 0
  }
  /** The medicine's current Best Price per unit (cents), after any conversion. */
  const currentBest = (l: ImportLine) => {
    const p = l.productId !== undefined ? byId.get(l.productId) : undefined
    if (p?.minPrice) return Math.round(p.minPrice / factorOf(l))
    if (l.bestTouched && !l.best.trim()) return undefined
    if (l.catalogMatch) {
      const matched = branchUnitPrice(l.catalogMatch.minPrice, l.catalogMatch.sellBy, l.sellBy)
      if (matched) return matched
    }
    return matchHqPrice(hqPrices, l.code, l.name)?.minPrice
  }

  useEffect(() => {
    if (!hqPrices.length) return
    setLines((current) => current?.map((l) => {
      const hq = matchHqPrice(hqPrices, l.code, l.name)
      if (!hq) return l
      const p = l.productId !== undefined ? byId.get(l.productId) : undefined
      const medicineDoc = medicineDocFor(p, medDocs)
      const hasLocalWhole = moneyFieldCents(medicineDoc?.values.whole) !== undefined
      if (l.catalogMatch) {
        const matchedRetail = branchUnitPrice(l.catalogMatch.price, l.catalogMatch.sellBy, l.sellBy)
        const matchedWhole = branchUnitPrice(l.catalogMatch.wholeCents, l.catalogMatch.sellBy, l.sellBy)
        const matchedBest = branchUnitPrice(l.catalogMatch.minPrice, l.catalogMatch.sellBy, l.sellBy)
        return {
          ...l,
          ...(!l.priceTouched && !l.price && !matchedRetail && hq.price > 0 ? { price: (hq.price / 100).toFixed(2) } : {}),
          ...(!l.wholeTouched && !l.whole && !matchedWhole && hq.whole ? { whole: (hq.whole / 100).toFixed(2) } : {}),
          ...(!l.bestTouched && !l.best && !matchedBest && hq.minPrice ? { best: (hq.minPrice / 100).toFixed(2) } : {}),
        }
      }
      return {
        ...l,
        ...(!l.priceTouched && !p?.price && hq.price > 0 ? { price: (hq.price / 100).toFixed(2) } : {}),
        ...(!l.wholeTouched && !hasLocalWhole && hq.whole ? { whole: (hq.whole / 100).toFixed(2) } : {}),
        ...(!l.bestTouched && !p?.minPrice && hq.minPrice ? { best: (hq.minPrice / 100).toFixed(2) } : {}),
      }
    }) ?? null)
  }, [hqPrices, byId, medDocs])
  const chosen = list.filter((l) => l.include)
  const linesSum = chosen.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.cost) || 0), 0)
  const newCount = chosen.filter((l) => l.productId === undefined && !l.catalogMatch).length
  const matchedCount = chosen.length - newCount
  const adds = inv.subtotal !== undefined && Math.abs(inv.linesTotal - inv.subtotal) < 0.05
  const shown = list.filter((l) => !q.trim() || `${l.code} ${l.name}`.toUpperCase().includes(q.trim().toUpperCase()))
  const AMOUNT = /^\d+(\.\d{0,2})?$/

  const receive = async () => {
    if (saving || !user) return
    if (!chosen.length) return toast('Tick at least one line to receive', 'error')
    for (const l of chosen) {
      const u = unitsOf(l)
      if (u.error) return toast(`${l.name}: ${u.error}`, 'error')
      if (orderDocument && (!AMOUNT.test(l.cost.trim()) || toCents(l.cost) <= 0)) return toast(`${l.name}: enter its Pack Cost from the supplier invoice before receiving`, 'error')
      if (l.price.trim() && (!AMOUNT.test(l.price.trim()) || toCents(l.price) <= 0)) return toast(`${l.name}: Selling Price must be an amount above 0`, 'error')
      if (l.productId === undefined && priceOf(l) <= 0) return toast(`${l.name} is new: type its selling price (per ${l.sellBy === 1 ? 'piece' : `${l.sellBy} pcs`}), or a Markup % for all new medicines`, 'error')
      // Best Price: an amount (not %), above 0, and not above the selling price.
      const sell = Math.round(priceOf(l) * 100)
      const t = l.best.trim()
      if (t && (!AMOUNT.test(t) || toCents(t) <= 0)) return toast(`${l.name}: Best Price must be an amount in KES above 0, e.g. 120.00 (not a %)`, 'error')
      const floor = t ? toCents(t) : currentBest(l)
      if (floor && sell > 0 && floor > sell) return toast(`${l.name}: Best Price ${(floor / 100).toFixed(2)} is above the selling price ${(sell / 100).toFixed(2)} — the best price is the lowest it may be sold for`, 'error')
    }
    const loss = chosen
      .map((l) => ({ l, u: unitsOf(l), sell: Math.round(priceOf(l) * 100), best: l.best.trim() ? toCents(l.best) : currentBest(l) }))
      .filter(({ u, sell, best }) => u.unitCost > 0 && Math.min(sell, best ?? sell) < u.unitCost)
      .map(({ l, u, sell, best }) => `${l.name}: ${best !== undefined && best < sell ? `Best Price ${(best / 100).toFixed(2)}` : `sells at ${(sell / 100).toFixed(2)}`}, one costs ${(u.unitCost / 100).toFixed(2)}`)
    if (loss.length && !confirm(`These would sell below their cost:\n\n${loss.slice(0, 12).join('\n')}\n\nReceive anyway?`)) return
    const dup = (await db.docs.where('slug').equals('pur-grn-direct-invoice').toArray()).find(
      (d) => invoiceNo.trim() && d.values.invoice === invoiceNo.trim() && (d.values.vendorName ?? '').toUpperCase() === vendor.trim().toUpperCase(),
    )
    const over = chosen
      .map((l) => ({ p: l.productId !== undefined ? byId.get(l.productId) : undefined, qty: unitsOf(l).units, f: factorOf(l) }))
      .filter(({ p, qty, f }) => p?.maxStock !== undefined && p.stock * f + qty > p.maxStock)
      .map(({ p, qty, f }) => `${p!.name}: ${p!.stock * f + qty} (max ${p!.maxStock})`)
    if (over.length && !confirm(`This takes these medicines above their maximum level:\n\n${over.slice(0, 12).join('\n')}\n\nReceive anyway?`)) return
    if (dup && !confirm(`${vendor} invoice ${invoiceNo} was already received as ${dup.values.docNo}. Receive it again (stock will be added twice)?`)) return
    setSaving(true)
    try {
      if (markupV.trim()) await setKv(MARKUP_KEY, markupV.trim())
      const r = await receiveInvoice({
        lines: chosen.map((l) => {
          const u = unitsOf(l)
          const isNew = l.productId === undefined
          return {
            code: l.code || undefined,
            name: l.name,
            qty: u.units,
            costCents: u.unitCost,
            priceCents: isNew ? toCents(String(priceOf(l))) : l.price.trim() && l.priceTouched ? toCents(l.price) : undefined,
            wholeCents: l.whole.trim() && AMOUNT.test(l.whole.trim()) && toCents(l.whole) > 0 && (isNew || l.wholeTouched) ? toCents(l.whole) : undefined,
            bestCents: l.best.trim() && (isNew || l.bestTouched) ? toCents(l.best) : undefined,
            priceTouched: l.priceTouched,
            wholeTouched: l.wholeTouched,
            bestTouched: l.bestTouched,
            productId: l.productId,
            template: isNew ? l.catalogMatch : undefined,
            uom: l.catalogMatch?.uom,
            forceNew: l.forceNew,
            vat: l.vat,
            packs: Number(l.qty) || 0,
            perPack: Number(l.perPack),
            sellBy: l.sellBy,
            packCostCents: toCents(l.cost || '0'),
            convertFactor: factorOf(l) > 1 ? factorOf(l) : undefined,
          }
        }),
        vendor,
        invoiceNo,
        invoiceDate: invoiceDate(inv.date),
        // The whole invoice: its printed total (with VAT). Part of it: the cost of what was received.
        totalCents: Math.round((chosen.length === list.length && !orderDocument && inv.total !== undefined ? inv.total : linesSum) * 100),
        expense: expenseV,
        receivedBy: user.name,
        userId: user.id,
        attachment: file,
      })
      await logActivity('stock', `${orderDocument ? 'Supplier order' : 'Supplier invoice'} received (${r.docNo})`, { detail: `${vendor} ${invoiceNo}: ${r.updated} medicine(s) topped up, ${r.added} new`, userId: user.id, userName: user.name })
      toast(`${r.docNo}: ${r.updated + r.added} medicine(s) received — ${r.updated} topped up, ${r.added} new`)
      onDone()
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setSaving(false)
    }
  }

  const th: React.CSSProperties = { position: 'sticky', top: 0, zIndex: 1, background: '#e9e9e9', fontSize: 11, textAlign: 'left', padding: '4px 4px', borderBottom: '1px solid #bbb', whiteSpace: 'nowrap' }
  const td: React.CSSProperties = { fontSize: 11, padding: '2px 4px', borderBottom: '1px solid #eee', whiteSpace: 'nowrap' }
  const small = (w: number, right = true): React.CSSProperties => ({ width: w, height: 19, fontSize: 11, textAlign: right ? 'right' : 'left', padding: '0 3px' })
  const bad = (on: boolean): React.CSSProperties => (on ? { borderColor: '#e57373', background: '#fff1f1' } : {})
  const requestClose = async () => {
    if (saving) return toast('Please wait until receiving finishes', 'error')
    if (!confirm('Are you sure you want to close this page? Your upload will be saved so you can resume it later.')) return
    if (lines) await onDraftChange({ vendor, invoiceNo, expense, markup, q, lines })
    onClose()
  }
  return (
    <Dialog title={`Upload ${orderDocument ? 'Order Document' : 'Supplier Invoice'} — ${file.name}`} onClose={() => void requestClose()} width={1320} sizable="invoice-review" fullScreenByDefault>
      <div style={{ display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap' }}>
        <Btn onClick={() => void requestClose()} title="Close this review and resume it later">
          ◀ Back
        </Btn>
        <label className="ma-label">
          Vendor Name{' '}
          <input className="ma-input" style={{ width: 230 }} value={vendor} list="ma-imp-vendors" onChange={(e) => setVendor(e.target.value.toUpperCase())} placeholder="Supplier on the invoice" aria-label="Vendor Name" />
        </label>
        <label className="ma-label">
          {orderDocument ? 'Order/Reference' : 'Invoice/Receipt'} <Input value={invoiceNo} onChange={setInvoiceNo} width={100} placeholder={orderDocument ? 'Order no.' : 'Invoice / PI no.'} />
        </label>
        <label className="ma-label">
          Expense A/c <Input value={expenseV} onChange={setExpense} width={170} placeholder="e.g. PURCHASES MEDICINE" />
        </label>
        <label className="ma-label" title="Selling price of NEW medicines = cost of 1 + this %, rounded up to the shilling">
          Markup % for new <Input value={markupV} onChange={setMarkup} width={50} placeholder="e.g. 33" />
        </label>
        <datalist id="ma-imp-vendors">
          {suppliers.map((s) => (
            <option key={s.id} value={s.name.toUpperCase()} />
          ))}
        </datalist>
      </div>
      <div style={{ display: 'flex', gap: 18, alignItems: 'center', margin: '8px 0', fontSize: 11, flexWrap: 'wrap' }}>
        <span>
          <b>{list.length}</b> lines read from {inv.pages} page(s){inv.date ? ` · dated ${inv.date}` : ''}
        </span>
        <span style={{ color: catalogStatus === 'failed' ? '#a65a00' : catalogStatus === 'ready' ? '#2e7d32' : '#555' }}>
          {catalogStatus === 'loading' ? 'Searching medicines across chemists…' : catalogStatus === 'failed' ? 'Cross-chemist lookup unavailable; local matching is still available.' : 'Cross-chemist medicine matches loaded.'}
        </span>
        {orderDocument ? (
          <span style={{ color: '#8a5a00', fontWeight: 'bold' }}>Order documents may not include costs. Enter Pack Cost for every line you receive.</span>
        ) : (
          <>
            <span style={{ color: adds ? '#2e7d32' : '#c00', fontWeight: 'bold' }}>
              {inv.subtotal === undefined ? `Lines total ${amt(Math.round(inv.linesTotal * 100))} (no subtotal printed to check against)` : adds ? `✓ Lines add up to the invoice subtotal ${amt(Math.round(inv.subtotal * 100))}` : `⚠ Lines total ${amt(Math.round(inv.linesTotal * 100))} but the invoice subtotal is ${amt(Math.round(inv.subtotal * 100))} — check for missed lines`}
            </span>
            {inv.vat !== undefined && <span>VAT {amt(Math.round(inv.vat * 100))}</span>}
            {inv.total !== undefined && <span>Invoice total {amt(Math.round(inv.total * 100))}</span>}
          </>
        )}
        <span style={{ marginLeft: 'auto' }}>
          Receiving <b>{chosen.length}</b>: {matchedCount} matched across chemists, <b style={{ color: newCount ? '#e65100' : undefined }}>{newCount} unmatched</b> · cost {amt(Math.round(linesSum * 100))}
        </span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4, flexWrap: 'wrap' }}>
        <Input value={q} onChange={setQ} width={260} placeholder="Find a line by code or name" />
        <Check checked={list.length > 0 && list.every((l) => l.include)} onChange={(v) => setLines((ls) => (ls ?? []).map((l) => ({ ...l, include: v })))} dark>
          All
        </Check>
        <ViewControls view={view} />
        <span className="ma-label ma-note" style={{ fontSize: 10 }}>
          {orderDocument ? <>Qty comes from the order. Enter the matching supplier invoice&apos;s <b>Pack Cost</b> for every line, then check <b>Pcs/Pack</b> and <b>Sell By</b>.</> : <>Qty and Pack Cost are as on the invoice (packs / boxes). Check <b>Pcs/Pack</b> (read from the description where it says e.g. 100S, 10X10) and choose <b>Sell By</b>: each, a pair, or the whole pack. Stock goes up by <b>Units</b>; <b>Cost of 1</b> = Pack Cost ÷ units in a pack. Selling</>}
          Price and <b>Best Price</b> (the lowest it may be sold for, KES) are per unit.
        </span>
      </div>
      <div className="ma-fill">
      <div style={{ flex: 1, minWidth: 0, overflow: 'auto', border: '1px solid #c3c3c3', background: '#fff' }}>
        <table style={{ borderCollapse: 'collapse', width: '100%', zoom: view.zoom }}>
          <thead>
            <tr>
              <th style={th} />
              <th style={th}>Item Code</th>
              <th style={th}>Description (on invoice)</th>
              <th style={th} title="Select the existing medicine, including a match found at another chemist">Matched medicine / chemist</th>
              <th style={th} title="Packs / boxes on the invoice">Qty</th>
              <th style={th} title="Pieces in one pack">Pcs/Pack</th>
              <th style={th} title="How it is sold: one piece, a pair, … or the whole pack">Sell By</th>
              <th style={th} title="Units put in stock = Qty × Pcs/Pack ÷ Sell By">Units</th>
              <th style={th} title="Price of one pack on the invoice">Pack Cost</th>
              <th style={th}>Amount</th>
              <th style={th} title="Cost of one selling unit = Pack Cost ÷ units in a pack">Cost of 1</th>
              <th style={th} title="Prefilled from this medicine's saved selling price; edit it here if it should change">Selling Price</th>
              <th style={th} title="Lowest price one unit may be sold for (KES)">Best Price</th>
              <th style={th}>VAT</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((l) => {
              const p = l.productId !== undefined ? byId.get(l.productId) : undefined
              const u = unitsOf(l)
              const per = Number(l.perPack)
              const unitCostKes = u.unitCost / 100
              const sell = priceOf(l)
              const cb = currentBest(l)
              const bestN = l.best.trim() ? Number(l.best) : cb !== undefined ? cb / 100 : undefined
              const f = factorOf(l)
              const dim = l.include ? undefined : '#999'
              const candidateOptions = (l.catalogMatches ?? []).filter((candidate) =>
                candidate.branchId !== branchId || products.some((product) => product.id === candidate.id) || !!localProductForMatch(candidate, products),
              )
              const matchValue = p ? `local:${p.id}` : l.catalogMatch ? branchMatchKey(l.catalogMatch) : 'new'
              return (
                <tr key={l.key} style={{ background: l.include ? undefined : '#f3f3f3', color: dim }}>
                  <td style={td}>
                    <input type="checkbox" checked={l.include} onChange={(e) => set(l.key, { include: e.target.checked })} aria-label={`Receive ${l.name}`} />
                  </td>
                  <td style={td}>{l.code}</td>
                  <td style={{ ...td, whiteSpace: 'normal', maxWidth: 220 }}>{l.name}</td>
                  <td style={{ ...td, whiteSpace: 'normal', minWidth: 210 }}>
                    <select
                      className="ma-input"
                      style={{ width: 205, height: 22, fontSize: 10 }}
                      value={matchValue}
                      onChange={(e) => selectMedicineMatch(l.key, e.target.value)}
                      aria-label={`Match medicine ${l.name}`}
                      title={l.catalogMatch ? `${l.catalogMatch.matchReason} at ${l.catalogMatch.branchName}; prices will be saved for this chemist` : p ? 'Using this chemist’s saved medicine and prices' : 'Choose a known medicine or leave as a new medicine'}
                    >
                      <option value="new">No match — new medicine</option>
                      {p && <option value={`local:${p.id}`}>{p.name} — this chemist</option>}
                      {candidateOptions.map((candidate) => (
                        <option key={branchMatchKey(candidate)} value={branchMatchKey(candidate)}>
                          {candidate.name} — {candidate.branchCode}{candidate.isHq ? ' (HQ)' : ''}{candidate.price > 0 ? ` · KES ${(candidate.price / 100).toFixed(2)}` : ''}
                        </option>
                      ))}
                    </select>
                    {l.catalogMatch && <div style={{ color: '#555', fontSize: 9 }}>{l.catalogMatch.branchCode}: {l.catalogMatch.matchReason}; saved locally on receive</div>}
                  </td>
                  <td style={td}>
                    <input className="ma-input" style={small(40)} value={l.qty} onChange={(e) => set(l.key, { qty: e.target.value })} aria-label={`Qty ${l.name}`} />
                  </td>
                  <td style={td}>
                    <input
                      className="ma-input"
                      style={{ ...small(44), ...(l.from === 'invoice' ? { background: '#fff8d6' } : {}), ...bad(!!u.error && /Pcs/.test(u.error)) }}
                      value={l.perPack}
                      onChange={(e) => {
                        const v = e.target.value.replace(/[^\d]/g, '')
                        const n = Number(v) || 0
                        set(l.key, { perPack: v, from: 'typed', sellBy: n >= 1 && n % l.sellBy === 0 && l.sellBy <= n ? l.sellBy : 1 })
                      }}
                      aria-label={`Pcs per pack ${l.name}`}
                      title={l.from === 'invoice' ? 'Read from the description — check it' : l.from === 'medicine' ? 'As this medicine came last time' : 'Pieces in one pack (1 if it is sold as it comes)'}
                    />
                  </td>
                  <td style={td}>
                    <select className="ma-input" style={{ width: 96, height: 19, fontSize: 11 }} value={l.sellBy} disabled={!(per > 1)} onChange={(e) => {
                      const sellBy = Number(e.target.value)
                      const source = l.catalogMatch
                      const retail = source ? branchUnitPrice(source.price, source.sellBy, sellBy) : undefined
                      const whole = source ? branchUnitPrice(source.wholeCents, source.sellBy, sellBy) : undefined
                      const bestPrice = source ? branchUnitPrice(source.minPrice, source.sellBy, sellBy) : undefined
                      set(l.key, {
                        sellBy,
                        ...(retail && !l.priceTouched ? { price: (retail / 100).toFixed(2) } : {}),
                        ...(whole && !l.wholeTouched ? { whole: (whole / 100).toFixed(2) } : {}),
                        ...(bestPrice && !l.bestTouched ? { best: (bestPrice / 100).toFixed(2) } : {}),
                      })
                    }} aria-label={`Sell by ${l.name}`}>
                      {sellByChoices(per > 1 ? per : 1).map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td style={{ ...td, textAlign: 'right', fontWeight: 'bold', color: u.error ? '#c00' : dim }} title={u.error ?? `${l.qty} × ${per} pcs ÷ ${l.sellBy}`}>
                    {u.error ? '✖' : u.units}
                  </td>
                  <td style={td}>
                    <input className="ma-input" style={{ ...small(58), ...bad(orderDocument && l.include && !l.cost.trim()) }} value={l.cost} placeholder={orderDocument ? 'enter cost' : ''} onChange={(e) => set(l.key, { cost: e.target.value })} aria-label={`Cost ${l.name}`} />
                  </td>
                  <td style={{ ...td, textAlign: 'right' }}>{((Number(l.qty) || 0) * (Number(l.cost) || 0)).toFixed(2)}</td>
                  <td style={{ ...td, textAlign: 'right', fontWeight: 'bold' }} title={`Cost of one ${l.sellBy === 1 ? 'piece' : `unit of ${l.sellBy} pcs`}`}>
                    {u.error ? '—' : unitCostKes.toFixed(2)}
                  </td>
                  <td style={td}>
                    <input
                      className="ma-input"
                      style={{ ...small(62), ...(sell > 0 && u.unitCost > 0 && sell * 100 < u.unitCost ? { color: '#c00' } : {}) }}
                      value={l.price}
                      placeholder={sell ? sell.toFixed(2) : 'price'}
                      onChange={(e) => set(l.key, { price: e.target.value, priceTouched: true })}
                      aria-label={`Selling price ${l.name}`}
                      title={p ? `Saved selling price ${(p.price / 100).toFixed(2)}${f > 1 ? ` per pack = ${(Math.round(p.price / f) / 100).toFixed(2)} per unit` : ' per unit'} — edit this value if it should change` : 'Selling price of one unit (blank = cost of 1 + markup)'}
                    />
                  </td>
                  <td style={td}>
                    <input
                      className="ma-input"
                      style={{ ...small(62), background: '#fff8d6', ...bad(bestN !== undefined && sell > 0 && bestN > sell) }}
                      value={l.best}
                      placeholder={cb !== undefined ? (cb / 100).toFixed(2) : 'lowest'}
                      onChange={(e) => set(l.key, { best: e.target.value, bestTouched: true })}
                      aria-label={`Best Price ${l.name}`}
                      title="Lowest price one unit may be sold for (KES, not %)"
                    />
                  </td>
                  <td style={td}>
                    <input type="checkbox" checked={l.vat} disabled={!!p} onChange={(e) => set(l.key, { vat: e.target.checked })} title={p ? 'As set on the medicine' : 'Tick if VAT is charged when this medicine is sold'} aria-label={`VAT ${l.name}`} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <datalist id="ma-imp-products">
          <option value="NEW MEDICINE" />
          {products.map((p) => (
            <option key={p.id} value={p.name.toUpperCase()} />
          ))}
        </datalist>
      </div>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
        <Btn onClick={() => void requestClose()}>◀ Back</Btn>
        <Btn onClick={() => void receive()} disabled={saving || !loaded || !medDocs || catalogStatus === 'loading' || !chosen.length}>
          {saving ? 'Receiving…' : !loaded || !medDocs || catalogStatus === 'loading' ? 'Matching medicines…' : `Receive ${chosen.length} line(s) into stock`}
        </Btn>
        <span className="ma-label ma-note" style={{ fontSize: 10 }}>
          Files one Pur/GRN (Direct Invoice) with this PDF attached; stock goes up by each line&apos;s Units and the cost price becomes its Cost of 1.
        </span>
      </div>
    </Dialog>
  )
}

// ---------------------------------------------------------------- review view

/** Table text size, remembered per review. */
function useReviewView(key: string) {
  const read = <T,>(k: string, fallback: T): T => {
    try {
      const v = localStorage.getItem(`ma-view:${key}:${k}`)
      return v === null ? fallback : (JSON.parse(v) as T)
    } catch {
      return fallback
    }
  }
  const [zoom, setZoomState] = useState(() => read('zoom', 1))
  const save = (k: string, v: unknown) => {
    try {
      localStorage.setItem(`ma-view:${key}:${k}`, JSON.stringify(v))
    } catch {
      /* not remembered */
    }
  }
  return {
    zoom,
    setZoom: (v: number) => {
      const z = Math.min(1.6, Math.max(0.6, Math.round(v * 10) / 10))
      setZoomState(z)
      save('zoom', z)
    },
  }
}

function ViewControls({ view }: { view: ReturnType<typeof useReviewView> }) {
  return (
    <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', marginLeft: 'auto' }}>
      <span className="ma-label">Text size</span>
      <Btn onClick={() => view.setZoom(view.zoom - 0.1)} title="Smaller — see more lines at once" disabled={view.zoom <= 0.6}>
        A−
      </Btn>
      <span style={{ minWidth: 34, textAlign: 'center' }}>{Math.round(view.zoom * 100)}%</span>
      <Btn onClick={() => view.setZoom(view.zoom + 0.1)} title="Bigger" disabled={view.zoom >= 1.6}>
        A+
      </Btn>
    </span>
  )
}

/** Review and receive a stock report Excel imported from another chemist. */
function StockReportReview({ stock, file, initialForm, onDraftChange, onClose, onDone }: { stock: StockReportLine[]; file: { name: string; data: string }; initialForm?: StockReviewForm; onDraftChange: (form: StockReviewForm) => Promise<void>; onClose: () => void; onDone: () => void }) {
  const view = useReviewView('stock-report-review')
  const toast = useToast()
  const { user } = useSession()
  const hqPrices = useHqPriceDefaults()
  const loaded = useLiveQuery(() => db.products.toArray(), [])
  const medDocs = useLiveQuery(() => db.docs.where('slug').equals('medicine').toArray(), [])
  const suppliers = useLiveQuery(() => db.suppliers.toArray(), [], [] as Supplier[])
  const lastExpense = useLiveQuery(async () => (await db.docs.where('slug').equals('pur-grn-direct-invoice').toArray()).sort((a, b) => b.createdAt - a.createdAt)[0]?.values.expense ?? '', [], '')
  const products = loaded ?? []
  const byId = useMemo(() => new Map(products.map((p) => [p.id!, p])), [products])
  const [vendor, setVendor] = useState(initialForm?.vendor ?? '')
  const [invoiceNo, setInvoiceNo] = useState(initialForm?.invoiceNo ?? '')
  const [expense, setExpense] = useState<string | undefined>(initialForm?.expense)
  const [q, setQ] = useState(initialForm?.q ?? '')
  const [saving, setSaving] = useState(false)
  const [lines, setLines] = useState<StockReportLine[] | null>(initialForm?.lines ?? null)
  const expenseV = expense ?? lastExpense

  if (lines === null && loaded && medDocs) {
    setLines(
      stock.map((l) => {
        const p = matchProduct(products, l.code, l.name)
        const hq = matchHqPrice(hqPrices, l.code, l.name)
        const doc = medicineDocFor(p, medDocs)
        // Imported report prices belong to the sending chemist. Use the
        // receiving branch's values, then HQ defaults for missing local prices.
        const retail = p?.price || hq?.price
        const whole = moneyFieldCents(doc?.values.whole) ?? hq?.whole
        const best = p?.minPrice || hq?.minPrice
        return {
          ...l,
          productId: p?.id,
          retail: retail ? (retail / 100).toFixed(2) : '',
          whole: whole ? (whole / 100).toFixed(2) : '',
          best: best ? (best / 100).toFixed(2) : '',
        }
      }),
    )
  }
  const list = lines ?? []
  const set = (key: number, patch: Partial<StockReportLine>) => setLines((ls) => (ls ?? []).map((l) => (l.key === key ? { ...l, ...patch } : l)))
  useEffect(() => {
    if (!hqPrices.length) return
    setLines((current) => current?.map((l) => {
      const hq = matchHqPrice(hqPrices, l.code, l.name)
      if (!hq) return l
      const p = l.productId !== undefined ? byId.get(l.productId) : undefined
      const doc = medicineDocFor(p, medDocs)
      return {
        ...l,
        ...(!l.retailTouched && !p?.price && hq.price ? { retail: (hq.price / 100).toFixed(2) } : {}),
        ...(!l.wholeTouched && !moneyFieldCents(doc?.values.whole) && hq.whole ? { whole: (hq.whole / 100).toFixed(2) } : {}),
        ...(!l.bestTouched && !p?.minPrice && hq.minPrice ? { best: (hq.minPrice / 100).toFixed(2) } : {}),
      }
    }) ?? null)
  }, [hqPrices, byId, medDocs])
  useEffect(() => {
    if (!lines) return
    const timer = window.setTimeout(() => {
      void onDraftChange({ vendor, invoiceNo, expense, q, lines }).catch(() => toast('Could not save the upload draft', 'error'))
    }, 250)
    return () => window.clearTimeout(timer)
  }, [vendor, invoiceNo, expense, q, lines]) // eslint-disable-line react-hooks/exhaustive-deps
  const chosen = list.filter((l) => l.include)
  const AMOUNT = /^\d+(\.\d{0,2})?$/

  const receive = async () => {
    if (saving || !user) return
    if (!chosen.length) return toast('Tick at least one line to receive', 'error')
    for (const l of chosen) {
      const received = Number(l.received || l.closing || '0')
      if (!(received > 0)) return toast(`${l.name}: enter Received or Closing Stock above 0`, 'error')
      if (l.retail.trim() && (!AMOUNT.test(l.retail.trim()) || toCents(l.retail) <= 0)) return toast(`${l.name}: Retail Price must be an amount above 0`, 'error')
      if (l.whole.trim() && (!AMOUNT.test(l.whole.trim()) || toCents(l.whole) <= 0)) return toast(`${l.name}: Whole Price must be an amount above 0`, 'error')
      if (l.best.trim() && (!AMOUNT.test(l.best.trim()) || toCents(l.best) <= 0)) return toast(`${l.name}: Best Price must be an amount above 0`, 'error')
      if (l.productId === undefined && toCents(l.retail || '0') <= 0) return toast(`${l.name} is new: type its Retail Price`, 'error')
    }
    const dup = (await db.docs.where('slug').equals('pur-grn-direct-invoice').toArray()).find(
      (d) => invoiceNo.trim() && d.values.invoice === invoiceNo.trim() && (d.values.vendorName ?? '').toUpperCase() === vendor.trim().toUpperCase(),
    )
    if (dup && !confirm(`${vendor} invoice ${invoiceNo} was already received as ${dup.values.docNo}. Receive it again (stock will be added twice)?`)) return
    setSaving(true)
    try {
      const r = await receiveStockReport({
        lines: chosen.map((l) => {
          const qty = Number(l.received || l.closing || '0')
          const cost = toCents(l.retail || '0') // no cost column on stock report: treat retail as cost basis when no cost is known
          return {
            code: l.code || undefined,
            name: l.name,
            uom: l.uom,
            qty,
            costCents: cost,
            priceCents: l.productId === undefined ? toCents(l.retail) : l.retail.trim() ? toCents(l.retail) : undefined,
            wholeCents: l.whole.trim() ? toCents(l.whole) : undefined,
            bestCents: l.best.trim() ? toCents(l.best) : undefined,
            productId: l.productId,
            taxable: false,
          }
        }),
        vendor: vendor || 'OTHER CHEMIST',
        invoiceNo,
        totalCents: chosen.reduce((s, l) => s + Number(l.received || l.closing || '0') * toCents(l.retail || '0'), 0),
        expense: expenseV,
        receivedBy: user.name,
        userId: user.id,
      })
      await logActivity('stock', `Stock report received (${r.docNo})`, { detail: `${vendor} ${invoiceNo}: ${r.updated} topped up, ${r.added} new`, userId: user.id, userName: user.name })
      toast(`${r.docNo}: ${r.updated + r.added} medicine(s) received — ${r.updated} topped up, ${r.added} new`)
      onDone()
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error')
    } finally {
      setSaving(false)
    }
  }

  const th: React.CSSProperties = { position: 'sticky', top: 0, zIndex: 1, background: '#e9e9e9', fontSize: 11, textAlign: 'left', padding: '4px 4px', borderBottom: '1px solid #bbb', whiteSpace: 'nowrap' }
  const td: React.CSSProperties = { fontSize: 11, padding: '2px 4px', borderBottom: '1px solid #eee', whiteSpace: 'nowrap' }
  const small = (w: number, right = true): React.CSSProperties => ({ width: w, height: 19, fontSize: 11, textAlign: right ? 'right' : 'left', padding: '0 3px' })
  const shown = list.filter((l) => !q.trim() || `${l.code} ${l.name}`.toUpperCase().includes(q.trim().toUpperCase()))
  const requestClose = async () => {
    if (saving) return toast('Please wait until receiving finishes', 'error')
    if (!confirm('Are you sure you want to close this page? Your upload will be saved so you can resume it later.')) return
    if (lines) await onDraftChange({ vendor, invoiceNo, expense, q, lines })
    onClose()
  }
  return (
    <Dialog title={`Upload Stock Report — ${file.name}`} onClose={() => void requestClose()} width={1400} sizable="stock-report-review">
      <div style={{ display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap' }}>
        <Btn onClick={() => void requestClose()} title="Close this review and resume it later">
          ◀ Back
        </Btn>
        <label className="ma-label">
          Vendor / Other Chemist{' '}
          <input className="ma-input" style={{ width: 230 }} value={vendor} list="ma-sr-vendors" onChange={(e) => setVendor(e.target.value.toUpperCase())} placeholder="Supplier / chemist name" aria-label="Vendor Name" />
        </label>
        <label className="ma-label">
          Doc / Ref No <Input value={invoiceNo} onChange={setInvoiceNo} width={120} placeholder="Reference no." />
        </label>
        <label className="ma-label">
          Expense A/c <Input value={expenseV} onChange={setExpense} width={170} placeholder="e.g. PURCHASES MEDICINE" />
        </label>
        <datalist id="ma-sr-vendors">
          {suppliers.map((s) => (
            <option key={s.id} value={s.name.toUpperCase()} />
          ))}
        </datalist>
      </div>
      <div style={{ display: 'flex', gap: 18, alignItems: 'center', margin: '8px 0', fontSize: 11, flexWrap: 'wrap' }}>
        <span>
          <b>{list.length}</b> lines read from {file.name}
        </span>
        <span style={{ marginLeft: 'auto' }}>
          Receiving <b>{chosen.length}</b> line(s)
        </span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4, flexWrap: 'wrap' }}>
        <Input value={q} onChange={setQ} width={260} placeholder="Find a line by code or name" />
        <Check checked={list.length > 0 && list.every((l) => l.include)} onChange={(v) => setLines((ls) => (ls ?? []).map((l) => ({ ...l, include: v })))} dark>
          All
        </Check>
        <ViewControls view={view} />
        <span className="ma-label ma-note" style={{ fontSize: 10 }}>
          Qty received is added to stock. For new medicines the Retail Price is required. Whole Price and Best Price are stored on the medicine form. UOM is saved with the medicine.
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 160, overflow: 'auto', border: '1px solid #c3c3c3', background: '#fff' }}>
        <table style={{ borderCollapse: 'collapse', width: '100%', zoom: view.zoom }}>
          <thead>
            <tr>
              <th style={th} />
              <th style={th}>Item Code</th>
              <th style={th}>Product Name</th>
              <th style={th}>UOM</th>
              <th style={th}>Opening</th>
              <th style={th}>Received</th>
              <th style={th}>Issued</th>
              <th style={th}>Closing</th>
              <th style={th}>Retail Price</th>
              <th style={th}>Whole Price</th>
              <th style={th}>Best Price</th>
              <th style={th}>Match Medicine</th>
              <th style={th}>In Stock</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((l) => {
              const p = l.productId !== undefined ? byId.get(l.productId) : undefined
              const dim = l.include ? undefined : '#999'
              return (
                <tr key={l.key} style={{ background: l.include ? undefined : '#f3f3f3', color: dim }}>
                  <td style={td}>
                    <input type="checkbox" checked={l.include} onChange={(e) => set(l.key, { include: e.target.checked })} aria-label={`Receive ${l.name}`} />
                  </td>
                  <td style={td}>{l.code}</td>
                  <td style={{ ...td, whiteSpace: 'normal', maxWidth: 200 }}>{l.name}</td>
                  <td style={td}>
                    <input className="ma-input" style={small(50, false)} value={l.uom} onChange={(e) => set(l.key, { uom: e.target.value.toUpperCase() })} placeholder="ML, MG, TABS" aria-label={`UOM ${l.name}`} />
                  </td>
                  <td style={td}>{l.opening}</td>
                  <td style={td}>
                    <input className="ma-input" style={small(50)} value={l.received} onChange={(e) => set(l.key, { received: e.target.value })} placeholder="Qty received" aria-label={`Received ${l.name}`} />
                  </td>
                  <td style={td}>{l.issued}</td>
                  <td style={td}>{l.closing}</td>
                  <td style={td}>
                    <input
                      className="ma-input"
                      style={{ ...small(62), ...(l.retail.trim() && !AMOUNT.test(l.retail.trim()) ? { color: '#c00' } : {}) }}
                      value={l.retail}
                      onChange={(e) => set(l.key, { retail: e.target.value, retailTouched: true })}
                      placeholder="0.00"
                      aria-label={`Retail Price ${l.name}`} />
                  </td>
                  <td style={td}>
                    <input
                      className="ma-input"
                      style={{ ...small(62), ...(l.whole.trim() && !AMOUNT.test(l.whole.trim()) ? { color: '#c00' } : {}) }}
                      value={l.whole}
                      onChange={(e) => set(l.key, { whole: e.target.value, wholeTouched: true })}
                      placeholder="0.00"
                      aria-label={`Whole Price ${l.name}`} />
                  </td>
                  <td style={td}>
                    <input
                      className="ma-input"
                      style={{ ...small(62), ...(l.best.trim() && !AMOUNT.test(l.best.trim()) ? { color: '#c00' } : {}) }}
                      value={l.best}
                      onChange={(e) => set(l.key, { best: e.target.value, bestTouched: true })}
                      placeholder="lowest"
                      aria-label={`Best Price ${l.name}`} />
                  </td>
                  <td style={td}>
                    <input
                      className="ma-input"
                      style={{ ...small(170, false), color: p ? '#1b5e20' : '#e65100', fontWeight: 'bold' }}
                      list="ma-sr-products"
                      value={p ? p.name : 'NEW MEDICINE'}
                      onFocus={(e) => e.target.select()}
                      onChange={(e) => {
                        const v = e.target.value.trim().toUpperCase()
                        const m = products.find((x) => x.name.toUpperCase() === v)
                        if (m) set(l.key, { productId: m.id })
                        else if (!v || v === 'NEW MEDICINE') set(l.key, { productId: undefined })
                      }}
                      aria-label={`Medicine match ${l.name}`} />
                  </td>
                  <td style={td}>{p ? String(p.stock) : '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <datalist id="ma-sr-products">
          <option value="NEW MEDICINE" />
          {products.map((p) => (
            <option key={p.id} value={p.name.toUpperCase()} />
          ))}
        </datalist>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
        <Btn onClick={() => void requestClose()}>◀ Back</Btn>
        <Btn onClick={() => void receive()} disabled={saving || !loaded || !chosen.length}>
          {saving ? 'Receiving…' : !loaded ? 'Matching…' : `Receive ${chosen.length} line(s) into stock`}
        </Btn>
        <span className="ma-label ma-note" style={{ fontSize: 10 }}>
          Files one Pur/GRN (Direct Invoice); stock goes up by each line's Received qty and prices are saved on the medicine.
        </span>
      </div>
    </Dialog>
  )
}
