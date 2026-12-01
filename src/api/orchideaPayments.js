import { paymentTable } from './secureOrchideaPayments'
import dayjs from 'dayjs'
import { orchideaSupabase } from './orchideaSupabase'
import { supabase } from './supabase'
import { paymentMatchesAccountingMonth, summarizeMonthlyTuitionPayments } from '../lib/paymentLedger'
import { enrollmentIsActiveForMonth, resolveEnrollmentPricing } from '../lib/packagePricing'
import { fetchPackagesCatalog } from './packagesCatalog'
import { resolveCoursePricing } from '../lib/coursePriceList'
import { COURSE_MEMBERSHIP_FEE, fetchMembershipFeeRecord, fetchMembershipFeeRecords, resolveMembershipFeeState } from './membershipFees'
import { fetchOrchideaCourseCatalog, fetchOrchideaStudents } from './orchideaEntities'

// Lettura dello storico tramite endpoint protetto Nova: la tabella audit
// non e' accessibile direttamente dal client o dagli account corsisti.
export async function fetchStudentPaymentHistory(tesseramentoId) {
  if (!tesseramentoId) return []
  const { data: authData, error: authError } = await supabase.auth.getSession()
  const token = authData?.session?.access_token
  if (authError || !token) throw new Error('Accedi a Nova per consultare lo storico.')
  const query = new URLSearchParams({ history: '1', studentId: String(tesseramentoId) })
  const response = await fetch(`/api/orchidea-payments-read?${query.toString()}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || 'Storico pagamenti non disponibile.')
  return Array.isArray(data.history) ? data.history : []
}

/** Registra una quota separata per singolo corso, 1..12 mesi, senza toccare
 * il record quota_mensile (e quindi senza annullare trimestrali già incassati). */
export async function registerSupplementalCoursePayment({
  studentId, courseId, month, months = 1, amount, paid, method = 'Contanti',
  formula = 'singolo', note = '',
}) {
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
  const token = sessionData?.session?.access_token
  if (sessionError || !token) throw new Error('Sessione Nova scaduta: accedi nuovamente.')
  const response = await fetch('/api/orchidea-payments-read', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      operation: 'supplemental-course-payment',
      studentId, courseId, month, months, amount, paid, method, formula, note,
    }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data.ok !== true) {
    throw new Error(data.error || 'Non riesco a registrare la quota integrativa.')
  }
  invalidatePaymentsReadCache()
  return data.result
}

export function euro(value) {
  return new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' }).format(Number(value || 0))
}

const PAYMENT_MONTH_CACHE_TTL = 60_000
const paymentMonthCache = new Map()
const paymentMonthInFlight = new Map()

export function invalidatePaymentsReadCache() {
  paymentMonthCache.clear()
  paymentMonthInFlight.clear()
}

function filterPaymentRows(rows, { search = '', courseId = 'all', status = 'all' } = {}) {
  let filtered = Array.isArray(rows) ? rows : []
  const term = String(search || '').trim().toLowerCase()
  if (term) {
    filtered = filtered.filter((row) => [row.nomeCompleto, row.email, row.cf, row.numero_tessera, row.telefono]
      .some((value) => String(value || '').toLowerCase().includes(term)))
  }
  if (courseId !== 'all') {
    filtered = filtered.filter((row) => row.corsi.some((course) => String(course.id) === String(courseId)))
  }
  if (status !== 'all') filtered = filtered.filter((row) => row.stato_pagamento === status)
  return filtered
}


async function fetchPaymentReadSnapshotViaServer({ month = '', studentId = '' } = {}) {
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
  if (sessionError || !sessionData?.session?.access_token) {
    throw new Error('Sessione Nova non disponibile per verificare i pagamenti.')
  }

  const params = new URLSearchParams()
  if (month) params.set('month', month)
  if (studentId) params.set('studentId', String(studentId))
  const response = await fetch(`/api/orchidea-payments-read${params.size ? `?${params.toString()}` : ''}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${sessionData.session.access_token}`,
      Accept: 'application/json',
    },
  })

  let body = {}
  try {
    body = await response.json()
  } catch {
    body = {}
  }

  if (!response.ok) throw new Error(body.error || `Errore lettura pagamenti (${response.status})`)
  return {
    payments: Array.isArray(body.payments) ? body.payments : [],
    pricingHistory: Array.isArray(body.pricingHistory) ? body.pricingHistory : [],
  }
}

function uuidOrNull(value) {
  const raw = String(value || '').trim()
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw) ? raw : null
}

function createPaymentGroupId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = [...bytes].map((item) => item.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  // Ultimo fallback: produce comunque una stringa UUID valida per PostgreSQL.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16)
    return (char === 'x' ? value : ((value & 0x3) | 0x8)).toString(16)
  })
}

function stripNovaMetadata(payload) {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !key.startsWith('nova_')))
}

function isNovaMetadataSchemaError(error) {
  const message = String(error?.message || error?.details || '')
  return /nova_(package|payment|coverage|cash)/i.test(message)
}

async function paymentWriteWithLegacyFallback(write, payload) {
  let result = await write(payload)
  if (result?.error && isNovaMetadataSchemaError(result.error)) {
    result = await write(stripNovaMetadata(payload))
  }
  return result
}

function safeCourses(value) {
  if (!value) return []
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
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

function normalizePaymentRow(row = {}) {
  const courses = safeCourses(row.corsi || row.courses || row.corsi_collegati)
  const total = Number(row.quota_mese ?? row.totale_mese ?? row.amount_due ?? 0)
  const paid = Number(row.pagato ?? row.paid_amount ?? row.totale_pagato ?? 0)
  const status = row.stato_pagamento || row.status || row.stato || (paid >= total && total > 0 ? 'pagato' : paid > 0 ? 'parziale' : 'da_pagare')
  const residue = Number(row.residuo ?? Math.max(total - paid, 0))

  return {
    id: row.tesseramento_id || row.id,
    tesseramento_id: row.tesseramento_id || row.id,
    nome: row.nome || '',
    cognome: row.cognome || '',
    nomeCompleto: row.nome_completo || `${row.nome || ''} ${row.cognome || ''}`.trim() || 'Senza nome',
    email: row.email || '',
    cf: row.cf || row.codice_fiscale || '',
    telefono: row.telefono || '',
    numero_tessera: row.numero_tessera || row.codice_tessera || '',
    formula: row.nova_package_type === 'gettone' ? 'A gettone' : (row.nova_package_type || row.formula || (courses.length > 1 ? 'Multicorso' : 'Mensile')),
    tipo_pacchetto: row.nova_package_name || row.tipo_pacchetto || (courses.length > 1 ? 'Pacchetto multicorso' : 'Corso singolo'),
    copertura_dal: row.nova_coverage_from || row.copertura_dal || dayjs(`${row.mese || dayjs().format('YYYY-MM')}-01`).format('YYYY-MM-DD'),
    copertura_al: row.nova_coverage_to || row.copertura_al || dayjs(`${row.mese || dayjs().format('YYYY-MM')}-01`).endOf('month').format('YYYY-MM-DD'),
    mese: row.mese || dayjs().format('YYYY-MM'),
    quota_mese: total,
    pagato: paid,
    residuo: Math.max(residue, 0),
    stato_pagamento: status,
    pagamento_id: row.pagamento_id || null,
    metodo_pagamento: row.metodo_pagamento || '',
    nota_pagamento: row.nota_pagamento || '',
    data_pagamento: row.data_pagamento || null,
    payment_source: row.payment_source || 'none',
    payment_records_count: Number(row.payment_records_count || 0),
    payment_ignored_excess: Number(row.payment_ignored_excess || 0),
    package_coverage_complete: row.package_coverage_complete === true,
    nova_package_id: row.nova_package_id || null,
    nova_package_name: row.nova_package_name || '',
    nova_package_type: row.nova_package_type || '',
    nova_package_total: Number(row.nova_package_total || 0),
    nova_package_duration_months: Number(row.nova_package_duration_months || 0),
    nova_payment_group_id: row.nova_payment_group_id || null,
    nova_cash_amount: Number(row.nova_cash_amount || 0),
    token_payments_count: Number(row.token_payments_count || 0),
    token_paid: Number(row.token_paid || 0),
    monthly_tuition_paid: Number(row.monthly_tuition_paid || 0),
    supplemental_paid: Number(row.supplemental_paid || 0),
    supplemental_due: Number(row.supplemental_due || 0),
    supplemental_remaining: Number(row.supplemental_remaining || 0),
    supplemental_breakdown: Array.isArray(row.supplemental_breakdown) ? row.supplemental_breakdown : [],
    token_breakdown: Array.isArray(row.token_breakdown) ? row.token_breakdown : [],
    teacher_allocation_course_ids: Array.isArray(row.teacher_allocation_course_ids) ? row.teacher_allocation_course_ids.map(String).filter(Boolean) : [],
    teacher_allocation_package_name: row.teacher_allocation_package_name || '',
    recommended_package_id: row.recommended_package_id || null,
    recommended_package_name: row.recommended_package_name || '',
    pricing_group: row.pricing_group || null,
    pricing_group_label: row.pricing_group_label || '',
    pricing_components: Array.isArray(row.pricing_components) ? row.pricing_components : [],
    membership_fee_charged: Number(row.membership_fee_charged || 0),
    membership_fee_paid: Number(row.membership_fee_paid || 0),
    membership_fee_remaining: Number(row.membership_fee_remaining || 0),
    membership_fee_status: row.membership_fee_status || 'unpaid',
    membership_fee_label: row.membership_fee_label || '',
    tuition_monthly_list_price: Number(row.tuition_monthly_list_price || 0),
    selected_package_total: Number(row.selected_package_total || 0),
    corsi: courses,
  }
}

function normalizeDirectRows({ enrollments = [], students = [], courses = [], payments = [], pricingHistory = [], packages = [], membershipFees = [], selectedMonth }) {
  const monthStart = dayjs(`${selectedMonth}-01`)
  const monthEnd = monthStart.endOf('month')
  const studentsById = new Map(students.map((item) => [String(item.id), item]))
  const coursesById = new Map(courses.map((item) => [String(item.id), item]))
  const membershipFeeByStudent = new Map((membershipFees || []).map((item) => [String(item.tesseramento_id), item]))
  const groups = new Map()

  enrollments
    .filter((row) => enrollmentIsActiveForMonth(row, selectedMonth))
    .forEach((row) => {
      const studentId = String(row.tesseramento_id || row.allievo_id || row.student_id || '')
      const courseId = String(row.corso_id || row.course_id || '')
      if (!studentId) return
      const student = studentsById.get(studentId)
      if (!student) return
      const course = coursesById.get(courseId) || {}
      const pricedRow = resolveEnrollmentPricing(row, pricingHistory, selectedMonth, course)

      if (!groups.has(studentId)) {
        groups.set(studentId, {
          tesseramento_id: student.id,
          nome: student.nome || '',
          cognome: student.cognome || '',
          nome_completo: `${student.nome || ''} ${student.cognome || ''}`.trim() || 'Senza nome',
          email: student.email || '',
          cf: student.cf || student.codice_fiscale || '',
          telefono: student.telefono || student.cellulare || '',
          numero_tessera: student.numero_tessera || student.codice_tessera || '',
          mese: selectedMonth,
          copertura_dal: monthStart.format('YYYY-MM-DD'),
          copertura_al: monthEnd.format('YYYY-MM-DD'),
          quota_mese: 0,
          corsi: [],
        })
      }

      const target = groups.get(studentId)
      const tariffa = Number(pricedRow.quota_allievo_mensile ?? pricedRow.tariffa_mensile ?? course.prezzo_mensile ?? course.prezzo ?? 0)
      target.quota_mese += Number.isFinite(tariffa) ? tariffa : 0
      target.corsi.push({
        id: course.id || courseId,
        nome: course.nome || course.name || course.titolo || 'Corso',
        disciplina: course.disciplina || course.tipo || '',
        livello: course.livello || '',
        prezzo_mensile: tariffa,
        quota_insegnante_mensile: pricedRow.quota_insegnante_mensile ?? null,
        percentuale_insegnante: pricedRow.percentuale_insegnante ?? null,
        giorno_settimana: course.giorno_settimana || course.giorno || '',
        ora_inizio: course.ora_inizio || '',
        ora_fine: course.ora_fine || '',
      })
    })

  const paymentsByStudent = new Map()
  payments.forEach((payment) => {
    const studentId = String(payment.tesseramento_id || payment.allievo_id || payment.student_id || '')
    if (!studentId) return
    if (!paymentsByStudent.has(studentId)) paymentsByStudent.set(studentId, [])
    paymentsByStudent.get(studentId).push(payment)
  })

  return [...groups.values()].map((row) => {
    const relatedPayments = paymentsByStudent.get(String(row.tesseramento_id)) || []
    const automaticPricing = resolveCoursePricing(row.corsi, packages, 'mensile')
    const monthlyListPrice = Number(automaticPricing?.prezzo ?? row.quota_mese ?? 0)
    const ledger = summarizeMonthlyTuitionPayments({ payments: relatedPayments, selectedMonth, totalDue: monthlyListPrice })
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

    // Se il corsista ha scelto un pacchetto multi-mese, la card deve mostrare il
    // prezzo reale del pacchetto scelto (es. trimestrale 3 corsi = 245 €), non il
    // semplice equivalente mensile (85 €). L'importo allocato al singolo mese resta
    // invece separato nel campo "Parziale" per mantenere corretta la contabilità.
    const isGiftCoverage = Boolean(ledger.packageCoverageComplete && ledger.packageType === 'omaggio')
    const hasPackageCoverage = Boolean(
      ledger.packageCoverageComplete
      && ledger.packageType !== 'gettone'
      && !isGiftCoverage
      && Number(ledger.packageTotal || 0) > 0,
    )
    const selectedPackageTotal = isGiftCoverage ? 0 : hasPackageCoverage ? Number(ledger.packageTotal || 0) : monthlyListPrice

    // La tessera assicurativa corsista da 25 € è una tantum. Quando viene marcata
    // come pagata dalla segreteria, viene conteggiata solo nel mese memorizzato come
    // primo mese di pagamento e non si ripete nei mesi successivi.
    const membershipRecord = membershipFeeByStudent.get(String(row.tesseramento_id))
    const membershipState = resolveMembershipFeeState(
      studentsById.get(String(row.tesseramento_id)) || {},
      membershipRecord || null,
    )
    const membershipFeeCharged = Number(membershipState.paid_amount || 0) >= COURSE_MEMBERSHIP_FEE
      && String(membershipRecord?.charged_month || '') === String(selectedMonth)
      ? COURSE_MEMBERSHIP_FEE
      : 0

    // Con integrazioni su un trimestrale/annuale, la quota visualizzata è
    // il totale del mese (es. 45 + 40), non 135 + 40: i 135 restano nel
    // campo "totale pacchetto" come corrispettivo dei tre mesi.
    const monthlyMainPortion = hasPackageCoverage && Number(ledger.packageDurationMonths || 0) > 1
      && Number(ledger.supplementalDue || 0) > 0
      ? Number(ledger.monthlyPaid || 0)
      : selectedPackageTotal
    const displayQuota = monthlyMainPortion + Number(ledger.supplementalDue || 0) + membershipFeeCharged
    const displayPaid = Number(ledger.paid || 0) + membershipFeeCharged
    const displayStatus = isGiftCoverage && Number(ledger.supplementalRemaining || 0) <= 0
      ? 'omaggio'
      : membershipFeeCharged > 0 && ledger.status === 'da_pagare'
        ? 'parziale'
        : ledger.status

    return normalizePaymentRow({
      ...row,
      formula: ledger.packageType && ledger.packageType !== 'gettone' ? ledger.packageType : (automaticPricing ? 'Mensile' : row.formula),
      tipo_pacchetto: ledger.packageName || automaticPricing?.nome || automaticPricing?.pricing_group_label || row.tipo_pacchetto,
      recommended_package_id: automaticPricing?.id || null,
      recommended_package_name: automaticPricing?.nome || '',
      pricing_group: automaticPricing?.pricing_group || null,
      pricing_group_label: automaticPricing?.pricing_group_label || '',
      pricing_components: automaticPricing?.components || [],
      quota_mese: displayQuota,
      pagato: displayPaid,
      residuo: ledger.residue,
      stato_pagamento: displayStatus,
      membership_fee_charged: membershipFeeCharged,
      membership_fee_paid: membershipState.paid_amount,
      membership_fee_remaining: membershipState.remaining,
      membership_fee_status: membershipState.status,
      membership_fee_label: membershipState.label,
      tuition_monthly_list_price: monthlyListPrice,
      selected_package_total: selectedPackageTotal,
      pagamento_id: ledger.authoritative?.id || null,
      metodo_pagamento: ledger.method,
      nota_pagamento: ledger.note,
      data_pagamento: ledger.paidAt,
      payment_source: ledger.source,
      payment_records_count: ledger.relevantCount,
      payment_ignored_excess: ledger.ignoredExcess,
      package_coverage_complete: ledger.packageCoverageComplete,
      nova_package_id: ledger.packageId,
      nova_package_name: ledger.packageName,
      nova_package_type: ledger.packageType,
      nova_package_total: ledger.packageTotal,
      nova_package_duration_months: ledger.packageDurationMonths,
      nova_payment_group_id: ledger.paymentGroupId,
      nova_cash_amount: ledger.cashAmount,
      nova_coverage_from: ledger.coverageFrom,
      nova_coverage_to: ledger.coverageTo,
      token_payments_count: ledger.tokenPaymentsCount,
      token_paid: ledger.tokenPaid,
      monthly_tuition_paid: ledger.monthlyPaid,
      supplemental_paid: ledger.supplementalPaid || 0,
      supplemental_due: ledger.supplementalDue || 0,
      supplemental_remaining: ledger.supplementalRemaining || 0,
      supplemental_breakdown: ledger.supplementalBreakdown || [],
      token_breakdown: teacherTokenBreakdown,
      teacher_allocation_course_ids: teacherAllocationCourseIds,
      teacher_allocation_package_name: ledger.packageName || automaticPricing?.nome || '',
    })
  }).sort((a, b) => a.nomeCompleto.localeCompare(b.nomeCompleto))
}

async function fetchAllieviPaymentsMonthSnapshot(selectedMonth) {
  const cached = paymentMonthCache.get(selectedMonth)
  if (cached && Date.now() < cached.expiresAt) return cached.rows
  if (paymentMonthInFlight.has(selectedMonth)) return paymentMonthInFlight.get(selectedMonth)

  const promise = (async () => {
    const monthStart = `${selectedMonth}-01`
    const monthEnd = dayjs(monthStart).endOf('month').format('YYYY-MM-DD')
    const [enrollmentsRes, students, courses, paymentsRes, pricingHistoryRes, packages, membershipFees] = await Promise.all([
      orchideaSupabase
        .from('iscrizioni_corsi')
        .select('id,stato,tesseramento_id,corso_id,tariffa_mensile,quota_allievo_mensile,quota_insegnante_mensile,percentuale_insegnante,tipo_pagamento,data_iscrizione,data_inizio,data_fine,rinnovo_attivo,pacchetto_id,pacchetto_nome,pacchetto_totale_mensile,quota_pacchetto_percentuale,created_at')
        .limit(10000),
      fetchOrchideaStudents({ onlyCorsisti: false }),
      fetchOrchideaCourseCatalog(),
      paymentTable()
        .select('*')
        .or(`periodo.eq.${selectedMonth},and(mese.gte.${monthStart},mese.lte.${monthEnd}),and(scadenza.gte.${monthStart},scadenza.lte.${monthEnd})`)
        .limit(5000),
      orchideaSupabase
        .from('nova_package_pricing_history')
        .select('*')
        .lte('effective_from', monthEnd)
        .limit(10000),
      fetchPackagesCatalog({ includeInactive: false }).catch(() => []),
      fetchMembershipFeeRecords().catch(() => []),
    ])

    if (enrollmentsRes.error) throw new Error(enrollmentsRes.error.message || 'Errore caricamento iscrizioni corsi')

    let paymentRows = paymentsRes.error ? [] : (paymentsRes.data || [])
    let pricingHistoryRows = pricingHistoryRes.error ? [] : (pricingHistoryRes.data || [])

    const shouldVerifyPaymentsOnServer = Boolean(
      paymentsRes.error
      || pricingHistoryRes.error
      || ((enrollmentsRes.data || []).length > 0 && paymentRows.length === 0),
    )

    if (shouldVerifyPaymentsOnServer) {
      try {
        const snapshot = await fetchPaymentReadSnapshotViaServer({ month: selectedMonth })
        const serverPaymentsForMonth = snapshot.payments.filter((row) => paymentMatchesAccountingMonth(row, selectedMonth))
        if (serverPaymentsForMonth.length > paymentRows.length || paymentsRes.error) paymentRows = serverPaymentsForMonth
        if (snapshot.pricingHistory.length > pricingHistoryRows.length || pricingHistoryRes.error) pricingHistoryRows = snapshot.pricingHistory
      } catch (serverError) {
        if (paymentsRes.error) {
          throw new Error(`Non riesco a leggere i pagamenti Orchidea: ${paymentsRes.error.message || serverError.message}`)
        }
        console.warn('Verifica server pagamenti non disponibile:', serverError?.message || serverError)
      }
    }

    const rows = normalizeDirectRows({
      enrollments: enrollmentsRes.data || [],
      students,
      courses,
      payments: paymentRows,
      pricingHistory: pricingHistoryRows,
      packages,
      membershipFees,
      selectedMonth,
    })

    paymentMonthCache.set(selectedMonth, { rows, expiresAt: Date.now() + PAYMENT_MONTH_CACHE_TTL })
    return rows
  })()

  paymentMonthInFlight.set(selectedMonth, promise)
  try {
    return await promise
  } finally {
    paymentMonthInFlight.delete(selectedMonth)
  }
}

async function fetchAllieviPaymentsMonthDirect({ month, search = '', courseId = 'all', status = 'all' }) {
  const selectedMonth = month || dayjs().format('YYYY-MM')
  const rows = await fetchAllieviPaymentsMonthSnapshot(selectedMonth)
  return filterPaymentRows(rows, { search, courseId, status })
}

export async function fetchAllieviPaymentsMonth({ month, search = '', courseId = 'all', status = 'all' }) {
  const selectedMonth = month || dayjs().format('YYYY-MM')
  return fetchAllieviPaymentsMonthDirect({ month: selectedMonth, search, courseId, status })
}

export async function fetchStudentPaymentMonth({ tesseramentoId, month, student = null }) {
  if (!tesseramentoId) return null
  const selectedMonth = month || dayjs().format('YYYY-MM')
  const cached = paymentMonthCache.get(selectedMonth)
  if (cached && Date.now() < cached.expiresAt) {
    const found = cached.rows.find((row) => String(row.tesseramento_id) === String(tesseramentoId))
    if (found) return found
  }

  const monthStart = `${selectedMonth}-01`
  const monthEnd = dayjs(monthStart).endOf('month').format('YYYY-MM-DD')
  const [enrollmentsRes, courses, paymentsRes, pricingHistoryRes, packages, membershipRecord, students] = await Promise.all([
    orchideaSupabase
      .from('iscrizioni_corsi')
      .select('id,stato,tesseramento_id,corso_id,tariffa_mensile,quota_allievo_mensile,quota_insegnante_mensile,percentuale_insegnante,tipo_pagamento,data_iscrizione,data_inizio,data_fine,rinnovo_attivo,pacchetto_id,pacchetto_nome,pacchetto_totale_mensile,quota_pacchetto_percentuale,created_at')
      .eq('tesseramento_id', tesseramentoId)
      .limit(1000),
    fetchOrchideaCourseCatalog(),
    paymentTable()
      .select('*')
      .eq('tesseramento_id', tesseramentoId)
      .or(`periodo.eq.${selectedMonth},and(mese.gte.${monthStart},mese.lte.${monthEnd}),and(scadenza.gte.${monthStart},scadenza.lte.${monthEnd})`)
      .limit(500),
    orchideaSupabase
      .from('nova_package_pricing_history')
      .select('*')
      .eq('tesseramento_id', tesseramentoId)
      .lte('effective_from', monthEnd)
      .limit(1000),
    fetchPackagesCatalog({ includeInactive: false }).catch(() => []),
    fetchMembershipFeeRecord(tesseramentoId).catch(() => null),
    student ? Promise.resolve([student]) : fetchOrchideaStudents({ onlyCorsisti: false }),
  ])

  if (enrollmentsRes.error) throw new Error(enrollmentsRes.error.message || 'Errore caricamento corsi del corsista')

  let paymentRows = paymentsRes.error ? [] : (paymentsRes.data || [])
  let pricingHistoryRows = pricingHistoryRes.error ? [] : (pricingHistoryRes.data || [])
  if (paymentsRes.error || pricingHistoryRes.error) {
    try {
      const snapshot = await fetchPaymentReadSnapshotViaServer({ month: selectedMonth, studentId: tesseramentoId })
      if (paymentsRes.error) paymentRows = snapshot.payments.filter((row) => String(row.tesseramento_id) === String(tesseramentoId))
      if (pricingHistoryRes.error) pricingHistoryRows = snapshot.pricingHistory.filter((row) => String(row.tesseramento_id) === String(tesseramentoId))
    } catch (serverError) {
      if (paymentsRes.error) throw new Error(serverError.message || 'Errore lettura pagamenti corsista')
    }
  }

  const studentRows = student
    ? [student]
    : students.filter((item) => String(item.id) === String(tesseramentoId))

  const rows = normalizeDirectRows({
    enrollments: enrollmentsRes.data || [],
    students: studentRows,
    courses,
    payments: paymentRows,
    pricingHistory: pricingHistoryRows,
    packages,
    membershipFees: membershipRecord ? [membershipRecord] : [],
    selectedMonth,
  })

  const found = rows.find((row) => String(row.tesseramento_id) === String(tesseramentoId))
  if (found) return found

  const selectedStudent = studentRows.find((item) => String(item.id) === String(tesseramentoId)) || student || {}
  const membershipState = resolveMembershipFeeState(selectedStudent, membershipRecord)
  return normalizePaymentRow({
    tesseramento_id: tesseramentoId,
    nome: selectedStudent.nome || '',
    cognome: selectedStudent.cognome || '',
    nome_completo: selectedStudent.nomeCompleto || `${selectedStudent.nome || ''} ${selectedStudent.cognome || ''}`.trim(),
    email: selectedStudent.email || '',
    cf: selectedStudent.cf || '',
    telefono: selectedStudent.telefono || '',
    numero_tessera: selectedStudent.numero_tessera || '',
    mese: selectedMonth,
    quota_mese: 0,
    pagato: 0,
    residuo: 0,
    stato_pagamento: 'da_pagare',
    membership_fee_paid: membershipState.paid_amount,
    membership_fee_remaining: membershipState.remaining,
    membership_fee_status: membershipState.status,
    membership_fee_label: membershipState.label,
    corsi: [],
  })
}

async function setAllievoMonthlyPaymentDirect({ tesseramentoId, month, amount, status, note = '', method = 'Contanti' }) {
  const selectedMonth = month || dayjs().format('YYYY-MM')
  const monthStart = `${selectedMonth}-01`
  const monthEnd = dayjs(monthStart).endOf('month').format('YYYY-MM-DD')
  const cleanStatus = status || 'pagato'
  const normalizedAmount = Math.round(Math.max(0, Number(amount || 0)) * 100) / 100
  const importo = cleanStatus === 'pagato' ? normalizedAmount : 0
  const now = new Date().toISOString()

  const payload = {
    tesseramento_id: tesseramentoId,
    importo,
    periodo: selectedMonth,
    mese: monthStart,
    scadenza: monthEnd,
    stato: cleanStatus,
    metodo: method || null,
    descrizione: `Quota mensile ${selectedMonth}`,
    note: note || null,
    tipo: 'quota_mensile',
    pagato_il: cleanStatus === 'pagato' ? dayjs().format('YYYY-MM-DD') : null,
    data_pagamento: cleanStatus === 'pagato' ? dayjs().format('YYYY-MM-DD') : null,
    updated_at: now,
    nova_package_id: null,
    nova_package_name: null,
    nova_package_type: null,
    nova_package_total: null,
    nova_package_duration_months: null,
    nova_payment_group_id: null,
    nova_coverage_from: null,
    nova_coverage_to: null,
    nova_coverage_complete: false,
    nova_cash_amount: cleanStatus === 'pagato' ? normalizedAmount : 0,
  }

  // Un solo record Nova autorevole per allievo e mese. I vecchi record per-corso
  // restano nello storico ma non vengono più sommati al saldo mensile.
  const existing = await paymentTable()
    .select('id, updated_at, created_at')
    .eq('tesseramento_id', tesseramentoId)
    .eq('periodo', selectedMonth)
    .eq('tipo', 'quota_mensile')
    .order('updated_at', { ascending: false, nullsFirst: false })
    .limit(1)

  if (!existing.error && existing.data?.[0]?.id) {
    const { data, error } = await paymentWriteWithLegacyFallback(
      (writePayload) => paymentTable()
        .update(writePayload)
        .eq('id', existing.data[0].id)
        .select()
        .single(),
      payload,
    )
    if (error) throw new Error(error.message || 'Errore aggiornamento pagamento')
    invalidatePaymentsReadCache()
    return data
  }

  if (existing.error) {
    throw new Error(existing.error.message || 'Errore verifica pagamento mensile')
  }

  const payloadWithCreatedAt = { ...payload, created_at: now }
  const { data, error } = await paymentWriteWithLegacyFallback(
    (writePayload) => paymentTable().insert([writePayload]).select().single(),
    payloadWithCreatedAt,
  )

  if (error) throw new Error(error.message || 'Errore creazione pagamento. Verifica la tabella pagamenti di Orchidea Allievi.')
  invalidatePaymentsReadCache()
  return data
}


function moneyRound(value) {
  return Math.round(Number(value || 0) * 100) / 100
}

async function fetchStudentMonthlyDue(tesseramentoId, selectedMonth) {
  const [enrollmentsRes, courses, pricingHistoryRes, packages] = await Promise.all([
    orchideaSupabase.from('iscrizioni_corsi').select('*').eq('tesseramento_id', tesseramentoId).limit(1000),
    fetchOrchideaCourseCatalog(),
    orchideaSupabase.from('nova_package_pricing_history').select('*').eq('tesseramento_id', tesseramentoId).limit(5000),
    fetchPackagesCatalog({ includeInactive: false }).catch(() => []),
  ])
  if (enrollmentsRes.error) throw new Error(enrollmentsRes.error.message || 'Errore lettura corsi del corsista')
  const coursesById = new Map((courses || []).map((item) => [String(item.id), item]))
  const history = pricingHistoryRes.error ? [] : (pricingHistoryRes.data || [])
  const activeEnrollments = (enrollmentsRes.data || []).filter((row) => enrollmentIsActiveForMonth(row, selectedMonth))
  const activeCourses = activeEnrollments.map((row) => coursesById.get(String(row.corso_id || row.course_id || '')) || {}).filter(Boolean)
  const automaticPricing = resolveCoursePricing(activeCourses, packages, 'mensile')
  if (automaticPricing) return moneyRound(automaticPricing.prezzo)

  return moneyRound(activeEnrollments.reduce((sum, row) => {
    const course = coursesById.get(String(row.corso_id || row.course_id || '')) || {}
    const priced = resolveEnrollmentPricing(row, history, selectedMonth, course)
    const amount = Number(priced.quota_allievo_mensile ?? priced.tariffa_mensile ?? course.prezzo_mensile ?? course.prezzo ?? 0)
    return sum + (Number.isFinite(amount) ? Math.max(0, amount) : 0)
  }, 0))
}

function allocatePackageAmount(totalAmount, dues) {
  const cleanTotal = moneyRound(Math.max(0, Number(totalAmount || 0)))
  const totalDue = dues.reduce((sum, item) => sum + Math.max(0, Number(item || 0)), 0)
  if (!dues.length) return []
  if (totalDue <= 0) {
    const base = moneyRound(cleanTotal / dues.length)
    const values = dues.map(() => base)
    values[values.length - 1] = moneyRound(cleanTotal - values.slice(0, -1).reduce((a, b) => a + b, 0))
    return values
  }
  const values = dues.map((due) => moneyRound(cleanTotal * Math.max(0, Number(due || 0)) / totalDue))
  values[values.length - 1] = moneyRound(cleanTotal - values.slice(0, -1).reduce((a, b) => a + b, 0))
  return values
}

const PAYMENT_ROLLBACK_FIELDS = [
  'tesseramento_id', 'importo', 'periodo', 'mese', 'scadenza', 'stato', 'metodo',
  'descrizione', 'note', 'tipo', 'pagato_il', 'data_pagamento', 'updated_at', 'created_at',
  'nova_package_id', 'nova_package_name', 'nova_package_type', 'nova_package_total',
  'nova_package_duration_months', 'nova_payment_group_id', 'nova_coverage_from',
  'nova_coverage_to', 'nova_coverage_complete', 'nova_cash_amount',
]

function paymentRollbackPayload(row = {}) {
  return Object.fromEntries(
    PAYMENT_ROLLBACK_FIELDS
      .filter((key) => Object.prototype.hasOwnProperty.call(row, key))
      .map((key) => [key, row[key]]),
  )
}

async function rollbackPackagePaymentWrites({ createdIds = [], previousRows = [] }) {
  const failures = []

  for (const id of createdIds) {
    const { error } = await paymentTable().delete().eq('id', id)
    if (error) failures.push(error)
  }

  for (const row of previousRows) {
    if (!row?.id) continue
    const payload = paymentRollbackPayload(row)
    const result = await paymentWriteWithLegacyFallback(
      (writePayload) => paymentTable().update(writePayload).eq('id', row.id),
      payload,
    )
    if (result?.error) failures.push(result.error)
  }

  if (failures.length) console.error('Rollback pagamenti incompleto:', failures)
  return failures.length === 0
}

export async function rollbackAllievoPackagePaymentResult(result) {
  if (!result?.rollback) return true
  return rollbackPackagePaymentWrites({
    createdIds: result.rollback.createdIds || [],
    previousRows: result.rollback.previousRows || [],
  })
}


function packageComponentsNote(packageItem = {}) {
  const components = Array.isArray(packageItem.components) ? packageItem.components : []
  if (!components.length) return ''
  return `Dettaglio quota: ${components.map((item) => `${item.nome} ${euro(item.prezzo)}`).join(' + ')}`
}

function noteWithPackageBreakdown(note, packageItem) {
  const base = String(note || '').trim()
  const detail = packageComponentsNote(packageItem)
  if (!detail || base.includes('Dettaglio quota:')) return base
  return [base, detail].filter(Boolean).join(' · ')
}

export async function setAllievoPackagePayment({
  tesseramentoId,
  startMonth,
  packageItem,
  amount,
  method = 'Contanti',
  note = '',
}) {
  if (!tesseramentoId) throw new Error('Corsista non selezionato')
  if (!packageItem?.id && !packageItem?.special) throw new Error('Seleziona un pacchetto')
  const selectedStart = startMonth || dayjs().format('YYYY-MM')
  const savedNote = noteWithPackageBreakdown(note, packageItem)

  // Il gettone è una singola lezione: viene sempre INSERITO come movimento autonomo
  // e non aggiorna mai il record quota_mensile. In questo modo non può chiudere il mese.
  if (packageItem?.tipo === 'gettone') {
    const monthStart = `${selectedStart}-01`
    const monthEnd = dayjs(monthStart).endOf('month').format('YYYY-MM-DD')
    const now = new Date().toISOString()
    const cashAmount = moneyRound(amount)
    const groupId = createPaymentGroupId()
    const payload = {
      tesseramento_id: tesseramentoId,
      importo: cashAmount,
      periodo: selectedStart,
      mese: monthStart,
      scadenza: monthEnd,
      stato: 'pagato',
      metodo: method || null,
      descrizione: `${packageItem.nome || 'A gettone'} · lezione singola`,
      note: savedNote || null,
      tipo: 'gettone_corso',
      pagato_il: dayjs().format('YYYY-MM-DD'),
      data_pagamento: dayjs().format('YYYY-MM-DD'),
      updated_at: now,
      created_at: now,
      nova_package_id: uuidOrNull(packageItem.id),
      nova_package_name: packageItem.nome || 'A gettone',
      nova_package_type: 'gettone',
      nova_package_total: cashAmount,
      nova_package_duration_months: 1,
      nova_payment_group_id: groupId,
      nova_coverage_from: null,
      nova_coverage_to: null,
      nova_coverage_complete: false,
      nova_cash_amount: cashAmount,
    }

    const { data, error } = await paymentWriteWithLegacyFallback(
      (writePayload) => paymentTable().insert([writePayload]).select().single(),
      payload,
    )
    if (error) throw new Error(error.message || 'Errore registrazione gettone')
    invalidatePaymentsReadCache()
    return { kind: 'gettone', rows: [data], months: [selectedStart], groupId, coverageFrom: null, coverageTo: null, cashAmount }
  }
  const duration = Math.max(1, Number(packageItem.durata_mesi || 1))
  const months = Array.from({ length: duration }, (_, index) => dayjs(`${selectedStart}-01`).add(index, 'month').format('YYYY-MM'))
  const dues = []
  for (const itemMonth of months) dues.push(await fetchStudentMonthlyDue(tesseramentoId, itemMonth))
  const allocations = allocatePackageAmount(amount, dues)
  const groupId = createPaymentGroupId()
  const coverageFrom = `${months[0]}-01`
  const coverageTo = dayjs(`${months[months.length - 1]}-01`).endOf('month').format('YYYY-MM-DD')
  const now = new Date().toISOString()
  const cashAmount = moneyRound(amount)

  // Snapshot prima di toccare il ledger. Se una delle mensilità fallisce,
  // ripristiniamo le righe precedenti e cancelliamo quelle appena create.
  // Così un trimestrale non può restare registrato solo per 1-2 mesi.
  const snapshotRes = await paymentTable()
    .select('*')
    .eq('tesseramento_id', tesseramentoId)
    .in('periodo', months)
    .eq('tipo', 'quota_mensile')
    .order('updated_at', { ascending: false, nullsFirst: false })

  if (snapshotRes.error) throw new Error(snapshotRes.error.message || 'Errore verifica pagamenti esistenti')

  const previousByMonth = new Map()
  for (const row of snapshotRes.data || []) {
    const key = String(row.periodo || '')
    if (key && !previousByMonth.has(key)) previousByMonth.set(key, row)
  }

  const saved = []
  const createdIds = []
  const touchedPrevious = []

  try {
    for (let index = 0; index < months.length; index += 1) {
      const itemMonth = months[index]
      const monthStart = `${itemMonth}-01`
      const monthEnd = dayjs(monthStart).endOf('month').format('YYYY-MM-DD')
      const payload = {
        tesseramento_id: tesseramentoId,
        importo: allocations[index] || 0,
        periodo: itemMonth,
        mese: monthStart,
        scadenza: monthEnd,
        stato: 'pagato',
        metodo: packageItem?.tipo === 'omaggio' ? 'Omaggio' : (method || null),
        descrizione: packageItem?.tipo === 'omaggio'
          ? `${packageItem.nome || 'Omaggio'} · copertura gratuita ${selectedStart} / ${months[months.length - 1]}`
          : `${packageItem.nome} · copertura ${selectedStart} / ${months[months.length - 1]}`,
        note: savedNote || null,
        tipo: 'quota_mensile',
        pagato_il: dayjs().format('YYYY-MM-DD'),
        data_pagamento: dayjs().format('YYYY-MM-DD'),
        updated_at: now,
        nova_package_id: uuidOrNull(packageItem.id),
        nova_package_name: packageItem.nome,
        nova_package_type: packageItem.tipo || 'altro',
        nova_package_total: cashAmount,
        nova_package_duration_months: duration,
        nova_payment_group_id: groupId,
        nova_coverage_from: coverageFrom,
        nova_coverage_to: coverageTo,
        nova_coverage_complete: true,
        nova_cash_amount: index === 0 ? cashAmount : 0,
      }

      const previous = previousByMonth.get(itemMonth)
      if (previous?.id) {
        const { data, error } = await paymentWriteWithLegacyFallback(
          (writePayload) => paymentTable().update(writePayload).eq('id', previous.id).select().single(),
          payload,
        )
        if (error) throw new Error(error.message || `Errore aggiornamento pagamento ${itemMonth}`)
        touchedPrevious.push(previous)
        saved.push(data)
      } else {
        const payloadWithCreatedAt = { ...payload, created_at: now }
        const { data, error } = await paymentWriteWithLegacyFallback(
          (writePayload) => paymentTable().insert([writePayload]).select().single(),
          payloadWithCreatedAt,
        )
        if (error) throw new Error(error.message || `Errore creazione pagamento ${itemMonth}`)
        if (data?.id) createdIds.push(data.id)
        saved.push(data)
      }
    }
  } catch (error) {
    const rollbackOk = await rollbackPackagePaymentWrites({ createdIds, previousRows: touchedPrevious })
    const safeError = new Error(
      rollbackOk
        ? 'Il pagamento non è stato registrato perché si è verificato un problema. Le modifiche parziali sono state annullate: puoi riprovare senza creare duplicati.'
        : 'Il pagamento non è stato completato e Nova non è riuscita a verificare il ripristino automatico. Non ripetere l’incasso: controlla la scheda Pagamenti o contatta l’amministratore.',
    )
    safeError.cause = error
    safeError.rollbackFailed = !rollbackOk
    throw safeError
  }

  invalidatePaymentsReadCache()
  return {
    kind: packageItem?.tipo === 'omaggio' ? 'omaggio' : 'package',
    rows: saved,
    months,
    groupId,
    coverageFrom,
    coverageTo,
    cashAmount,
    rollback: {
      createdIds: [...createdIds],
      previousRows: [...touchedPrevious],
    },
  }
}

export async function setAllievoMonthlyPayment({ tesseramentoId, month, amount, status, note = '', method = 'Contanti' }) {
  if (!tesseramentoId) throw new Error('Allievo non selezionato')
  const selectedMonth = month || dayjs().format('YYYY-MM')
  return setAllievoMonthlyPaymentDirect({ tesseramentoId, month: selectedMonth, amount, status, note, method })
}
