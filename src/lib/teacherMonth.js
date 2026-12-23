import { summarizeMonthlyTuitionPayments } from './paymentLedger.js'
import { enrollmentIsActiveForMonth, resolveEnrollmentPricing } from './packagePricing.js'
import { resolveCoursePricing } from './coursePriceList.js'
import { normalizePackage, paymentAllocation } from './paymentAllocation.js'
import { buildTeacherMonthlyPayouts } from './teacherPayouts.js'
import { buildNovaTeacherPayoutSync } from './teacherCompensationSync.js'

function group(rows, field) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[field]
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return groups
}

// Un calcolo per mese, su tutti gli insegnanti. Le ricerche della UI non
// cambiano il gruppo di persone pubblicato. Nessun dato allievo nella risposta.
export function calculateTeacherMonth({ month, teachers, courses, links, payments,
  enrollments, history, catalog, tokenRules, allocations, exclusions = [] }) {
  const packages = catalog.map(normalizePackage)
  const byCourse = group(links.filter(l => l.attivo !== false), 'corso_id')
  const assigned = courses.map(c => ({
    ...c, teachers: (byCourse.get(c.id) || []).map(l => ({
      id: l.insegnante_id, course_percentage_compensation: l.percentuale_compenso,
    })),
  }))
  const courseMap = new Map(assigned.map(c => [c.id, c]))
  const active = group(enrollments.filter(e => enrollmentIsActiveForMonth(e, month)), 'tesseramento_id')
  const approved = group(allocations.filter(a => a.mese === month), 'payment_id')
  const excluded = new Set(exclusions.filter(a => a.mese === month).map(a => a.payment_id))
  const excludedRows = []
  const paymentRows = []
  let unmatched = 0
  let retained = 0
  const pending = []
  for (const [student, records] of group(payments, 'tesseramento_id')) {
    if (!student) continue
    const list = (active.get(student) || []).map(e => {
      const course = courseMap.get(e.corso_id)
      if (!course) throw new Error('Corso non disponibile per il calcolo.')
      const pricing = resolveEnrollmentPricing(e, history, month, course)
      // Le vecchie righe segnaposto hanno quota zero: per la ripartizione
      // restano validi i pesi di listino dei singoli corsi.
      const weight = Number(pricing.quota_allievo_mensile) || Number(course.prezzo_mensile) || 0
      return { ...course, prezzo_mensile: weight }
    })
    const automatic = resolveCoursePricing(list, packages, 'mensile')
    const due = automatic?.prezzo ?? list.reduce((sum,c) => sum + c.prezzo_mensile, 0)
    const ledger = summarizeMonthlyTuitionPayments({ payments: records, selectedMonth: month, totalDue: due })
    const override = approved.get(ledger.authoritative?.id)
    const allocation = paymentAllocation({ corsi: list }, ledger, packages)
    let monthly = ledger.monthlyPaid
    // Sposta solo la quota principale approvata. Non riattivare iscrizioni,
    // non spostare gettoni o integrazioni, non riconoscere mai la quota due volte.
    if (override && monthly > 0 && ledger.packageType !== 'omaggio') {
      const paidCourses = override.map(({ corso_id }) => {
        const c = courseMap.get(corso_id)
        if (!c) throw new Error('Corso approvato non disponibile.')
        return { ...c, prezzo_mensile: 1 }
      })
      paymentRows.push({ tesseramento_id: student, nomeCompleto: student, pagamento_id: ledger.authoritative.id,
        corsi: paidCourses, monthly_tuition_paid: ledger.rawMonthlyPaid })
      monthly = 0
      retained++
    }
    if (!list.length) {
      if (monthly > 0 && ledger.authoritative) {
        const item = { payment_id: ledger.authoritative.id, tesseramento_id: student, mese: month,
          importo: Math.round(monthly * 100) / 100, pacchetto: ledger.packageName || 'Quota pagata',
          corsi_richiesti: Number(String(ledger.packageName || '').match(/\b(\d+)\s+corsi?\b/i)?.[1] || 1) }
        if (excluded.has(ledger.authoritative.id)) excludedRows.push(item)
        else pending.push(item)
      }
      if ((monthly > 0 || ledger.tokenPaid > 0 || ledger.supplementalPaid > 0) && !excluded.has(ledger.authoritative?.id)) unmatched++
      continue
    }
    paymentRows.push({ tesseramento_id: student, nomeCompleto: student, pagamento_id: ledger.authoritative?.id,
      corsi: list, monthly_tuition_paid: monthly, token_paid: ledger.tokenPaid,
      token_breakdown: allocation.teacherTokenBreakdown, supplemental_breakdown: ledger.supplementalBreakdown,
      teacher_allocation_course_ids: allocation.teacherAllocationCourseIds, teacher_allocation_package_name: ledger.packageName })
  }
  const payouts = buildTeacherMonthlyPayouts({ month, teachers, courses: assigned, paymentRows, tokenRules })
  const summaries = buildNovaTeacherPayoutSync(payouts).map((summary, i) => ({
    ...summary, students_count: payouts[i].students_count, attributed_tuition: payouts[i].attributed_tuition,
    warnings: payouts[i].warnings,
  }))
  return { summaries, unmatched, retained, pending, excluded: excludedRows }
}
