import { enrichPackagePricingMetadata } from './coursePriceList.js'

export function parseMetadata(value) {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function normalizePackage(row = {}) {
  const metadata = row._metadata || parseMetadata(row.value)
  const type = metadata.tipo || row.tipo || 'mensile'
  return enrichPackagePricingMetadata({
    id: row.id,
    nome: row.nome || row.label || 'Pacchetto',
    tipo: type,
    durata_mesi: type === 'gettone' ? 1 : Math.max(1, Number(metadata.durata_mesi ?? row.durata_mesi ?? 1)),
    prezzo: Math.max(0, Number(metadata.prezzo ?? row.prezzo ?? 0)),
    descrizione: metadata.descrizione ?? row.descrizione ?? '',
    pricing_key: metadata.pricing_key ?? row.pricing_key ?? null,
    pricing_key_explicit: Object.prototype.hasOwnProperty.call(metadata, 'pricing_key'),
    pricing_group: metadata.pricing_group ?? row.pricing_group ?? null,
    pricing_period: metadata.pricing_period ?? row.pricing_period ?? null,
    // Le formule del listino automatico non devono mai essere legate manualmente ai corsi:
    // vengono rilevate da Nova in base alla combinazione di corsi dell'allievo.
    course_ids: metadata.pricing_key
      ? []
      : (Array.isArray(metadata.course_ids) ? metadata.course_ids.map(String).filter(Boolean) : []),
    attivo: row.attivo !== undefined ? row.attivo !== false : row.is_active !== false,
    ordine: Number(row.ordine ?? row.sort_order ?? 0),
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  })
}

function normalizePackageName(value) {
  return String(value || '').trim().toLowerCase()
}

function packageForPayment(packages = [], { packageId = null, packageName = '' } = {}) {
  const id = String(packageId || '').trim()
  const name = normalizePackageName(packageName)
  if (id) {
    const byId = (packages || []).find((item) => String(item.id || '') === id)
    if (byId) return byId
  }
  if (name) return (packages || []).find((item) => normalizePackageName(item.nome) === name) || null
  return null
}

function packageCourseIds(packages = [], paymentMeta = {}) {
  const item = packageForPayment(packages, paymentMeta)
  return Array.isArray(item?.course_ids) ? [...new Set(item.course_ids.map(String).filter(Boolean))] : []
}

export function paymentAllocation(row, ledger, packages) {
  const metadataCourseIds = packageCourseIds(packages, {
    packageId: ledger.packageId,
    packageName: ledger.packageName,
  })
  // Le quote integrative hanno sempre il proprio corso: non devono
  // redistribuire l'incasso di un trimestrale Bachata + Salsa su Lady Style.
  const extraIds = new Set((ledger.supplementalBreakdown || []).map((item) => String(item.courseId)).filter(Boolean))
  const primaryCount = Number(String(ledger.packageName || '').match(/\b(\d+)\s+corsi?\b/i)?.[1] || 0)
  const bachataSalsa = /bachata\s*\+\s*salsa/i.test(String(ledger.packageName || ''))
  const explicitPrimary = bachataSalsa
    ? row.corsi.filter((course) => /\b(bachata|salsa)\b/i.test(String(course.nome || ''))).map((course) => String(course.id))
    : []
  const inferredPrimary = row.corsi.filter((course) => !extraIds.has(String(course.id))).map((course) => String(course.id))
  const teacherAllocationCourseIds = metadataCourseIds.length
    ? metadataCourseIds
    : explicitPrimary.length >= 2 ? explicitPrimary
      : primaryCount && primaryCount === inferredPrimary.length && extraIds.size
        ? inferredPrimary
        : []
  const teacherTokenBreakdown = (ledger.tokenBreakdown || []).map((item) => ({
    ...item,
    course_ids: packageCourseIds(packages, { packageId: item.packageId, packageName: item.packageName }),
  }))
  return { teacherAllocationCourseIds, teacherTokenBreakdown }
}
