import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeMonthlyTuitionPayments } from '../src/lib/paymentLedger.js'
import { buildTeacherMonthlyPayouts } from '../src/lib/teacherPayouts.js'
import { groupUnpaidStudentsByCourse } from '../src/lib/unpaidStudentsPdf.js'

const main = {
  id: 'principal', tesseramento_id: 'francesca', periodo: '2026-10',
  tipo: 'quota_mensile', stato: 'pagato', importo: 45,
  descrizione: 'Trimestrale · 2 corsi Bachata + Salsa',
  nova_package_type: 'trimestrale', nova_package_name: 'Trimestrale · 2 corsi Bachata + Salsa',
  nova_package_total: 135, nova_package_duration_months: 3,
  nova_coverage_complete: true, updated_at: '2026-10-01T10:00:00Z',
}

const extra = (status) => ({
  id: 'lady-october', tesseramento_id: 'francesca', periodo: '2026-10',
  corso_id: 'lady', tipo: 'quota_aggiuntiva', stato: status, importo: 40,
  descrizione: 'Mensile singolo · Lady Style',
  nova_package_type: 'singolo', nova_package_name: 'Mensile singolo · Lady Style',
  updated_at: '2026-12-01T10:00:00Z',
})

test('Trimestrale 135 non viene sovrascritto dalla quota Lady Style da pagare', () => {
  const snapshot = summarizeMonthlyTuitionPayments({
    payments: [main, extra('da_pagare')], selectedMonth: '2026-10', totalDue: 85,
  })
  assert.equal(snapshot.authoritative.id, 'principal')
  assert.equal(snapshot.packageTotal, 135)
  assert.equal(snapshot.monthlyPaid, 45)
  assert.equal(snapshot.supplementalDue, 40)
  assert.equal(snapshot.supplementalPaid, 0)
  assert.equal(snapshot.paid, 45)
  assert.equal(snapshot.residue, 40)
  assert.equal(snapshot.status, 'parziale')
})

test('Se incassa 40 Lady Style, il mese e coperto e la rata principale resta 45', () => {
  const snapshot = summarizeMonthlyTuitionPayments({
    payments: [main, extra('pagato')], selectedMonth: '2026-10', totalDue: 85,
  })
  assert.equal(snapshot.authoritative.id, 'principal')
  assert.equal(snapshot.monthlyPaid, 45)
  assert.equal(snapshot.supplementalPaid, 40)
  assert.equal(snapshot.paid, 85)
  assert.equal(snapshot.residue, 0)
  assert.equal(snapshot.status, 'pagato')
})

test('Due quote integrative in mesi diversi non vengono sommate tra loro', () => {
  const november = { ...extra('pagato'), id: 'lady-nov', periodo: '2026-11' }
  const oct = summarizeMonthlyTuitionPayments({
    payments: [main, extra('pagato'), november], selectedMonth: '2026-10', totalDue: 85,
  })
  assert.equal(oct.supplementalPaid, 40)
  assert.equal(oct.supplementalBreakdown.length, 1)
})

test('Compenso Lady Style 40% solo sulla propria integrazione, Bachata/Salsa solo sul trimestrale', () => {
  const courses = [
    { id: 'bachata', nome: 'Bachata Base', teachers: [{ id: 'manuel', course_percentage_compensation: 20 }] },
    { id: 'salsa', nome: 'Salsa Base', teachers: [{ id: 'manuel', course_percentage_compensation: 20 }] },
    { id: 'lady', nome: 'Lady Style', teachers: [{ id: 'laura', course_percentage_compensation: 40 }] },
  ]
  const rows = [{
    tesseramento_id: 'francesca', nomeCompleto: 'Francesca',
    corsi: courses.map(c => ({ id: c.id, nome: c.nome, prezzo_mensile: c.id === 'lady' ? 40 : 22.5 })),
    monthly_tuition_paid: 45, supplemental_paid: 40,
    supplemental_breakdown: [{ id: 'lady-october', courseId: 'lady', paid: 40, amount: 40, name: 'Mensile Lady Style' }],
    teacher_allocation_course_ids: ['bachata', 'salsa'],
  }]
  const payouts = buildTeacherMonthlyPayouts({
    teachers: [
      { id: 'manuel', full_name: 'Manuel', percentuale_compenso: 20 },
      { id: 'laura', full_name: 'Laura', percentuale_compenso: 20 },
    ],
    courses, paymentRows: rows, month: '2026-10',
  })
  assert.equal(payouts.find(p => p.teacher_id === 'manuel').total, 9)
  assert.equal(payouts.find(p => p.teacher_id === 'laura').total, 16)
  assert.equal(payouts.reduce((sum,p)=>sum+p.attributed_tuition,0), 85)
})

test('Il PDF non paganti segnala l'integrazione insoluta solo al corso Lady Style', () => {
  const groups = groupUnpaidStudentsByCourse([{
    tesseramento_id: 'francesca', nome: 'francesca', cognome: 'calabrese',
    package_coverage_complete: true, residuo: 40, supplemental_remaining: 40,
    membership_fee_remaining: 0,
    corsi: [
      { id: 'bachata', nome: 'Bachata Base' },
      { id: 'salsa', nome: 'Salsa Base' },
      { id: 'lady', nome: 'Lady Style' },
    ],
    supplemental_breakdown: [{ courseId: 'lady', paid: 0, amount: 40 }],
  }])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].name, 'Lady Style')
  assert.equal(groups[0].rows.length, 1)
})
